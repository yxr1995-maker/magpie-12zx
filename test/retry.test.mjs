import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { create12zxPlugin, ZX } from '../src/12zx.mjs';
import { createInferenceFetch, retryOptions, retryDelay } from '../src/retry.mjs';

const endpoint = 'https://example.test/v1/responses';
const fastOptions = { baseURL: 'https://example.test/v1', initialDelayMs: 0, maxDelayMs: 0, heartbeatMs: 5 };
const quotaError = { error: { message: '当前线路类型的普通并发保留额度已用尽，请稍后重试', type: 'rate_limit_error' } };
const rateLimited = () => Response.json(quotaError, { status: 429 });
const successfulStream = 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';

function createRetryFetch(options, transport = globalThis.fetch) {
  return createInferenceFetch(transport, { ...options, enabled: () => true });
}

function streamingRequest(signal) {
  return { method: 'POST', body: JSON.stringify({ model: 'gpt-6.3-astra', stream: true }), signal };
}

test('backs off and observes both Retry-After forms and millisecond headers', () => {
  const options = retryOptions();
  assert.equal(retryDelay(new Headers(), 1, options), 10000);
  assert.equal(retryDelay(new Headers(), 2, options), 20000);
  assert.equal(retryDelay(new Headers(), 9999, options), 30000);
  assert.equal(retryDelay(new Headers({ 'retry-after': '60' }), 1, options), 60000);
  assert.equal(retryDelay(new Headers({ 'retry-after-ms': '45000' }), 1, options), 45000);
  const now = Date.parse('2026-12-30T00:00:00Z');
  assert.equal(retryDelay(new Headers({ 'retry-after': 'Wed, 30 Dec 2026 00:01:00 GMT' }), 1, options, now), 60000);
  assert.throws(() => retryOptions({ maxRetries: -1 }));
  assert.throws(() => retryOptions({ initialDelayMs: 200, maxDelayMs: 100 }));
});

test('retries the exact 12Z quota wording exactly 9999 times after the first attempt', async () => {
  let attempts = 0;
  const retryFetch = createRetryFetch(fastOptions, async () => { attempts++; return rateLimited(); });
  const result = await retryFetch(endpoint, { method: 'POST', body: '{"stream":false}' });
  assert.equal(result.status, 429);
  assert.deepEqual(await result.json(), quotaError);
  assert.equal(attempts, 10000);
});

test('streams keep-alives followed by unchanged upstream SSE after recovery', async () => {
  let attempts = 0;
  const retryFetch = createRetryFetch({ ...fastOptions, initialDelayMs: 15, maxDelayMs: 15 }, async () => {
    attempts++;
    if (attempts <= 3) return rateLimited();
    return new Response(successfulStream, { headers: { 'content-type': 'text/event-stream' } });
  });
  const result = await retryFetch(endpoint, streamingRequest());
  assert.equal(result.headers.get('content-type'), 'text/event-stream');
  const output = await result.text();
  assert.ok(output.startsWith(': magpie-12zx retry pending\n\n'));
  assert.ok(output.endsWith(successfulStream));
  assert.ok(output.split(': magpie-12zx retry pending').length > 3);
  assert.equal(attempts, 4);
});

test('exhausted streaming retries produce protocol-specific error events', async () => {
  for (const path of ['responses', 'chat/completions']) {
    let attempts = 0;
    const retryFetch = createRetryFetch({ ...fastOptions, maxRetries: 2 }, async () => { attempts++; return rateLimited(); });
    const result = await retryFetch('https://example.test/v1/' + path, streamingRequest());
    const output = await result.text();
    assert.equal(attempts, 3);
    assert.ok(output.includes(quotaError.error.message));
    if (path === 'responses') assert.match(output, /event: response.failed\ndata: /);
    else assert.ok(output.endsWith('data: [DONE]\n\n'));
  }
});

test('authentication and other HTTP errors preserve their statuses on the first attempt', async () => {
  for (const status of [400, 401, 402, 403, 500, 503]) {
    let attempts = 0;
    const retryFetch = createRetryFetch(fastOptions, async () => { attempts++; return Response.json({ error: { message: 'failure' } }, { status }); });
    const result = await retryFetch(endpoint, streamingRequest());
    assert.equal(result.status, status);
    assert.equal(attempts, 1);
    await result.body.cancel();
  }
});

test('cancelled consumers and aborted requests end retries promptly', async () => {
  for (const cancellation of ['consumer', 'signal']) {
    let attempts = 0;
    const controller = new AbortController();
    const retryFetch = createRetryFetch({ ...fastOptions, initialDelayMs: 100, maxDelayMs: 100 }, async () => { attempts++; return rateLimited(); });
    const response = await retryFetch(endpoint, streamingRequest(controller.signal));
    const reader = response.body.getReader();
    await reader.read();
    if (cancellation === 'consumer') await reader.cancel();
    else {
      controller.abort();
      await assert.rejects(reader.read());
    }
    await sleep(130);
    assert.equal(attempts, 1);
  }
});

test('cancellation reaches a real upstream connection while its headers are pending', async () => {
  let attempts = 0;
  let upstreamClosed;
  const closed = new Promise(resolve => { upstreamClosed = resolve; });
  let upstreamWaiting;
  const waiting = new Promise(resolve => { upstreamWaiting = resolve; });
  const server = http.createServer((request, response) => {
    attempts++;
    request.resume();
    if (attempts === 1) {
      response.writeHead(429, { 'content-type': 'application/json' });
      response.end(JSON.stringify(quotaError));
    } else {
      response.on('close', upstreamClosed);
      upstreamWaiting();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const baseURL = 'http://127.0.0.1:' + server.address().port + '/v1';
    const retryFetch = createRetryFetch({ ...fastOptions, baseURL });
    const result = await retryFetch(baseURL + '/responses', streamingRequest());
    const reader = result.body.getReader();
    await reader.read();
    await waiting;
    await reader.cancel();
    await Promise.race([closed, sleep(2000).then(() => { throw new Error('Upstream connection stayed open.'); })]);
    assert.equal(attempts, 2);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('retains body bytes, auth, custom headers, query and method on every HTTP retry', async () => {
  const requestBody = '{ "model": "gpt-6.3-astra", "stream": false, "number": 9007199254740993 }';
  let attempts = 0;
  const retryFetch = createRetryFetch(fastOptions, async (url, init) => {
    attempts++;
    assert.equal(url, endpoint + '?test=1');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.get('authorization'), 'Bearer local-test');
    assert.equal(init.headers.get('x-session-id'), 'local-session');
    assert.equal(new TextDecoder().decode(init.body), requestBody);
    return attempts === 1 ? rateLimited() : Response.json({ ok: true });
  });
  const result = await retryFetch(endpoint + '?test=1', {
    method: 'POST', body: requestBody, headers: { authorization: 'Bearer local-test', 'x-session-id': 'local-session' },
  });
  assert.deepEqual(await result.json(), { ok: true });
  assert.equal(attempts, 2);
});

test('a failure after rate limiting reaches the streamed client', async () => {
  let attempts = 0;
  const retryFetch = createRetryFetch(fastOptions, async () => {
    attempts++;
    return attempts === 1 ? rateLimited() : Response.json({ error: { message: 'Key rejected' } }, { status: 401 });
  });
  const output = await (await retryFetch(endpoint, streamingRequest())).text();
  assert.match(output, /event: response.failed/);
  assert.match(output, /Key rejected/);
  assert.equal(attempts, 2);
});

test('loader retry is opt-in and follows the live Magpie switch after loading', async () => {
  let enabled;
  let attempts = 0;
  const hooks = create12zxPlugin({
    options: { retry429: fastOptions },
    magpieOption: (provider, key) => key === 'auto_retry_429' ? enabled : undefined,
    fetchImpl: async () => { attempts++; return attempts < 3 ? rateLimited() : Response.json({ ok: true }); },
  });
  assert.equal(hooks.auth.options.find(option => option.key === 'auto_retry_429').default, false);
  const loader = await hooks.auth.loader(async () => ({ type: 'api', key: 'sk-local-test' }));
  const first = await loader.fetch(ZX.apiBase + '/responses', { method: 'POST', body: '{"stream":false}' });
  assert.equal(first.status, 429);
  assert.equal(attempts, 1);
  await first.body.cancel();
  enabled = true;
  assert.deepEqual(await (await loader.fetch(ZX.apiBase + '/responses', { method: 'POST', body: '{"stream":false}' })).json(), { ok: true });
  assert.equal(attempts, 3);
  hooks.dispose();
});

test('API-key options enable retries on hosts without native switches', async () => {
  let attempts = 0;
  const hooks = create12zxPlugin({
    options: { autoRetry429: true, retry429: { ...fastOptions, maxRetries: 1 } },
    fetchImpl: async () => { attempts++; return rateLimited(); },
  });
  const loader = await hooks.auth.loader(async () => ({ type: 'api', key: 'sk-local-test' }));
  const response = await loader.fetch(ZX.apiBase + '/responses', { method: 'POST', body: '{"stream":false}' });
  assert.equal(response.status, 429);
  assert.equal(attempts, 2);
  await response.body.cancel();
  hooks.dispose();
});

test('unrelated endpoints and disabled retries pass their original arguments through', async () => {
  const cases = [
    ['https://example.test/v1/models', 'GET', true],
    ['https://example.test/api/token', 'POST', true],
    ['https://example.test/api/user/exchange', 'POST', true],
    ['https://other.test/v1/responses', 'POST', true],
    [endpoint, 'POST', false],
  ];
  for (const [url, method, enabled] of cases) {
    const init = { method };
    let attempts = 0;
    const retryFetch = createInferenceFetch(async (input, requestInit) => {
      attempts++;
      assert.equal(input, url);
      assert.equal(requestInit, init);
      return rateLimited();
    }, { ...fastOptions, enabled: () => enabled });
    const result = await retryFetch(url, init);
    assert.equal(result.status, 429);
    assert.equal(attempts, 1);
    await result.body.cancel();
  }
});

test('an unrelated Request keeps its readable body', async () => {
  const request = new Request('https://example.test/api/token', { method: 'POST', body: 'original-body' });
  const retryFetch = createRetryFetch(fastOptions, async resource => {
    assert.equal(resource, request);
    assert.equal(await resource.text(), 'original-body');
    return Response.json({ ok: true });
  });
  assert.equal((await retryFetch(request)).status, 200);
});

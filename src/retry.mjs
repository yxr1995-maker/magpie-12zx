import { setTimeout as sleep } from 'node:timers/promises';

const MAX_TIMER_MS = 2147483647;
const encoder = new TextEncoder();

function integerOption(value, fallback, name, minimum = 0) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < minimum || result > MAX_TIMER_MS) {
    throw new TypeError(name + ' must be an integer from ' + minimum + ' to ' + MAX_TIMER_MS + '.');
  }
  return result;
}

export function retryOptions(options = {}) {
  const initialDelayMs = integerOption(options.initialDelayMs, 10000, 'initialDelayMs');
  return {
    maxRetries: integerOption(options.maxRetries, 9999, 'maxRetries'),
    initialDelayMs,
    maxDelayMs: integerOption(options.maxDelayMs, 30000, 'maxDelayMs', initialDelayMs),
    heartbeatMs: integerOption(options.heartbeatMs, 5000, 'heartbeatMs', 1),
  };
}

export function retryDelay(headers, retry, options, now = Date.now()) {
  let delay = Math.min(options.initialDelayMs * 2 ** Math.min(retry - 1, 31), options.maxDelayMs);
  const milliseconds = Number(headers.get('retry-after-ms'));
  if (Number.isFinite(milliseconds) && milliseconds > 0) delay = Math.max(delay, milliseconds);
  const value = headers.get('retry-after');
  if (value) {
    const seconds = Number(value);
    const serverDelay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
    if (Number.isFinite(serverDelay)) delay = Math.max(delay, serverDelay);
  }
  return delay;
}

async function waitForRetry(milliseconds, signal) {
  let remaining = milliseconds;
  while (remaining > 0) {
    const duration = Math.min(remaining, MAX_TIMER_MS);
    await sleep(duration, undefined, { signal });
    remaining -= duration;
  }
  signal.throwIfAborted();
}

async function finishRetries(first, send, options, signal) {
  let response = first;
  let retries = 0;
  while (response.status === 429 && retries < options.maxRetries) {
    signal.throwIfAborted();
    const delay = retryDelay(response.headers, retries + 1, options);
    await response.body?.cancel();
    await waitForRetry(delay, signal);
    retries++;
    response = await send();
  }
  return { response, retries };
}

function failureEvent(protocol, error) {
  if (protocol === 'chat') {
    return 'data: ' + JSON.stringify({ error }) + '\n\ndata: [DONE]\n\n';
  }
  const event = {
    type: 'response.failed',
    sequence_number: 0,
    response: {
      id: 'resp_12zx_retry',
      object: 'response',
      status: 'failed',
      error,
    },
  };
  return 'event: response.failed\ndata: ' + JSON.stringify(event) + '\n\n';
}

async function upstreamError(response, retries) {
  let body;
  try { body = await response.json(); } catch {}
  return {
    code: String(body?.error?.code || (response.status === 429 ? 'rate_limit_exceeded' : 'upstream_error')),
    message: String(body?.error?.message || '12Z returned HTTP ' + response.status + ' after ' + retries + ' retries.'),
    type: String(body?.error?.type || 'upstream_error'),
  };
}

function retryStream(first, send, options, signal, cancellation, protocol) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  writer.closed.catch(() => cancellation.abort());
  const comment = encoder.encode(': magpie-12zx retry pending\n\n');
  const abortWriter = () => { void writer.abort(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', abortWriter, { once: true });
  if (signal.aborted) abortWriter();

  async function pump() {
    const heartbeat = setInterval(() => {
      if (writer.desiredSize > 0) writer.write(comment).catch(() => cancellation.abort());
    }, options.heartbeatMs);
    try {
      await writer.write(comment);
      const { response, retries } = await finishRetries(first, send, options, signal);
      clearInterval(heartbeat);
      if (!response.ok) {
        await writer.write(encoder.encode(failureEvent(protocol, await upstreamError(response, retries))));
      } else if (!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
        await response.body?.cancel();
        await writer.write(encoder.encode(failureEvent(protocol, {
          code: 'invalid_stream',
          type: 'upstream_error',
          message: '12Z returned a non-SSE body for a streaming request.',
        })));
      } else if (response.body) {
        for await (const chunk of response.body) {
          signal.throwIfAborted();
          await writer.write(chunk);
        }
      }
      await writer.close();
    } catch (error) {
      if (!signal.aborted) {
        try {
          await writer.write(encoder.encode(failureEvent(protocol, {
            code: 'upstream_connection_error',
            type: 'upstream_error',
            message: 'The connection to 12Z ended while retrying or streaming.',
          })));
          await writer.close();
        } catch { /* The consumer may have cancelled the stream. */ }
      } else {
        await writer.abort(error).catch(() => {});
      }
    } finally {
      clearInterval(heartbeat);
      signal.removeEventListener('abort', abortWriter);
      cancellation.abort();
    }
  }
  void pump();
  return new Response(readable, {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' },
  });
}

export function createInferenceFetch(transport, { baseURL, enabled = () => true, ...suppliedOptions }) {
  const options = retryOptions(suppliedOptions);
  const base = new URL(baseURL);
  const inferencePaths = new Set([
    base.pathname.replace(/\/+$/, '') + '/responses',
    base.pathname.replace(/\/+$/, '') + '/chat/completions',
  ]);
  return async function fetchWithRetry(resource, init) {
    if (!enabled()) return transport(resource, init);
    const target = new URL(resource instanceof Request ? resource.url : resource);
    const method = String(init?.method ?? (resource instanceof Request ? resource.method : 'GET')).toUpperCase();
    if (method !== 'POST' || target.origin !== base.origin || !inferencePaths.has(target.pathname))
      return transport(resource, init);
    const request = new Request(resource, init);
    const cancellation = new AbortController();
    const signal = AbortSignal.any([request.signal, cancellation.signal]);
    signal.throwIfAborted();
    const body = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined;
    const send = () => transport(request.url, {
      method: request.method, headers: request.headers, body, signal, redirect: request.redirect,
    });
    const first = await send();
    if (first.status !== 429 || options.maxRetries === 0) return first;
    let streamed = false;
    try { streamed = JSON.parse(new TextDecoder().decode(body)).stream === true; } catch {}
    const protocol = target.pathname.endsWith('/chat/completions') ? 'chat' : 'responses';
    if (streamed) return retryStream(first, send, options, signal, cancellation, protocol);
    return (await finishRetries(first, send, options, signal)).response;
  };
}

// Shared helpers for the gongyi (公益站) Magpie plugin. No dependencies.

export const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const num = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim()) { const n = Number(v); return Number.isFinite(n) ? n : null; }
  return null;
};
export const amount = (v) => { const n = num(v); return n !== null && n >= 0 ? n : undefined; };
export const pick = (data, ...names) => {
  for (const name of names) if (data?.[name] !== undefined) return data[name];
  return undefined;
};
export const pickAmount = (data, ...names) => amount(pick(data, ...names));
export const pickBool = (data, ...names) => {
  const v = pick(data, ...names);
  return typeof v === "boolean" ? v : undefined;
};
// Beijing calendar day (UTC+8), both sites reset on Beijing time.
export const dayOf = (ms = Date.now()) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);

// Connection failures (fetch throws: DNS/proxy/reset/timeout) are
// retried for idempotent methods only — a POST that died mid-flight
// may already have been processed server-side (token create,
// exchange), so replaying it could duplicate the action. Pass
// `retries` explicitly to override. HTTP error responses are never
// retried here; callers handle status codes themselves.
const IDEMPOTENT = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Pull the underlying reason out of a fetch failure: undici wraps
// the socket error in `error.cause` (ECONNRESET, ETIMEDOUT,
// UND_ERR_CONNECT_TIMEOUT, ...); AbortSignal.timeout surfaces as a
// TimeoutError DOMException.
export function connectionError(error, attempts) {
  const cause = error?.cause ?? error;
  const code = String(cause?.code ?? error?.code ?? error?.name ?? "UNKNOWN");
  const message = String(cause?.message ?? error?.message ?? error ?? "connection failed").slice(0, 200);
  return { code, message, attempts };
}

export function connectionErrorText(error) {
  if (!error) return "";
  return `${error.code}，已尝试 ${error.attempts} 次`;
}

export async function requestJSON(fetchImpl, url, {
  method = "GET", headers = {}, body, timeoutMs = 30000,
  retries, retryDelaysMs = [1000, 3000], sleepImpl = sleep,
} = {}) {
  const h = new Headers({ accept: "application/json", ...headers });
  if (body !== undefined) h.set("content-type", "application/json");
  const maxRetries = retries ?? (IDEMPOTENT.has(String(method).toUpperCase()) ? 2 : 0);
  let lastError;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    let response;
    try {
      response = await fetchImpl(url, {
        method, headers: h, redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      lastError = error;
      if (attempt <= maxRetries)
        await sleepImpl(retryDelaysMs[Math.min(attempt - 1, retryDelaysMs.length - 1)] ?? 0);
      continue;
    }
    let payload;
    try { payload = await response.json(); } catch { /* never expose upstream bodies */ }
    return { status: response.status, ok: response.ok, payload: object(payload) ? payload : undefined, attempts: attempt };
  }
  const error = connectionError(lastError, maxRetries + 1);
  return { status: 0, ok: false, payload: undefined, attempts: error.attempts, error };
}

// Model rows in the shape Magpie/OpenCode config expects.
export function modelRows(list, { url, npm }) {
  return Object.fromEntries(list.filter((m) => typeof m?.id === "string" && m.id).map((m) => [m.id, {
    id: m.id,
    name: m.name || m.id,
    api: { id: m.id, url, npm },
    limit: { context: 0, output: 0 },
    tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
  }]));
}

export async function fetchModels(fetchImpl, baseURL, apiKey) {
  const res = await requestJSON(fetchImpl, `${baseURL}/models`, {
    headers: { authorization: `Bearer ${apiKey}` }, timeoutMs: 30000,
  });
  const list = Array.isArray(res.payload?.data) ? res.payload.data : Array.isArray(res.payload) ? res.payload : null;
  return { ...res, list };
}

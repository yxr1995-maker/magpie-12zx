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

export async function requestJSON(fetchImpl, url, { method = "GET", headers = {}, body, timeoutMs = 20000 } = {}) {
  const h = new Headers({ accept: "application/json", ...headers });
  if (body !== undefined) h.set("content-type", "application/json");
  let response;
  try {
    response = await fetchImpl(url, {
      method, headers: h, redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    return { status: 0, ok: false, payload: undefined };
  }
  let payload;
  try { payload = await response.json(); } catch { /* never expose upstream bodies */ }
  return { status: response.status, ok: response.ok, payload: object(payload) ? payload : undefined };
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
    headers: { authorization: `Bearer ${apiKey}` }, timeoutMs: 15000,
  });
  const list = Array.isArray(res.payload?.data) ? res.payload.data : Array.isArray(res.payload) ? res.payload : null;
  return { ...res, list };
}

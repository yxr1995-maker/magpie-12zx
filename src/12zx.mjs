// 12ZX (www.12zx.net 主站 + api.12zx.net AI 分站) provider + check-in.
//
// Credential model: main field auto-detected (three kinds) plus an
// optional main-site Cookie field for check-in/exchange:
//   1. sk- token            -> inference directly.
//   2. main-site Cookie     -> check-in/exchange only. Verified live:
//      api.12zx.net has its own session; the main-site Cookie CANNOT pull
//      inference tokens from the api panel.
//   3. api panel token/PAT  -> pulls an existing sk- token from the
//      api.12zx.net panel for inference.
// Legacy dual-field stored auth (key + metadata.cookie) keeps working.
// The Cookie is only sent to www.12zx.net; the panel token only to
// api.12zx.net panel paths. The login form has a visual captcha, so
// there is no password login here.
//
// Check-in does, in order:
//   1. GET /api/auth/user            (also completes the "首次登录" daily task)
//   2. daily-task status             (UNVERIFIED path, see TASK_PATHS)
//   3. POST /api/users/me/checkin    (daily sign-in, +46 算力 at time of writing)
//   4. AI 分站文本生成 daily task    (one minimal /v1/responses call, only if
//                                     the task status says it is not done yet;
//                                     skipped when status is unreadable, so a
//                                     paid call is never made blindly)
//   5. exchange all 算力 -> AI 分站代币 (/api/user/exchange, 1 算力 = 10,
//      idempotent requestId persisted locally; an ambiguous result is
//      confirmed on the next run with the same requestId, never re-debited)
//   6. 公益余额续期 24 小时 (api panel, panel token Bearer; real path
//      POST /api/user/self/public-quota/renew from the frontend bundle,
//      normally gated by a Turnstile token header the plugin cannot
//      provide). Balance batches expire after 24h. Best-effort: never
//      affects the outcome.
// Post/reply daily tasks are NOT automated (community spam risk); the
// check-in message reports how many remain.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { object, num, dayOf, requestJSON, modelRows, fetchModels, connectionErrorText } from "./util.mjs";
import { createInferenceFetch } from "./retry.mjs";

export const QUOTA_PER_USD = 500000; // new-api convention; verified on 12ZX 2026-12-22 (summary balance 581392780 = $1162.79)
// Summary balance/expiring values are raw quota units on 12ZX, not
// dollars. A value above this threshold can only be quota units (a
// six-figure dollar public-quota balance is not plausible); smaller
// values are taken as dollars so other payload shapes are not hurt.
const QUOTA_UNITS_THRESHOLD = 100_000;
const maybeQuotaUnitsToUsd = (n) => n > QUOTA_UNITS_THRESHOLD ? n / QUOTA_PER_USD : n;
export const DEFAULT_OPTIONS = {
  "自动更新余额": true,
  "自动更新APIkey": false,
  "自动续期余额": false,
  "自动重试429": false,
};
// Only an explicit off counts as off. Hosts have returned switch values
// as strings, numbers, wrapped objects, or undefined before the saved
// value loads; anything unrecognized falls back to the default (on).
export function normalizeSwitch(value) {
  if (value && typeof value === "object")
    return normalizeSwitch(value.value ?? value.enabled ?? value.checked ?? value.on);
  if (value === false || value === 0) return false;
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (["false", "off", "0", "no", "关闭"].includes(v)) return false;
    if (["true", "on", "1", "yes", "开启"].includes(v)) return true;
  }
  return undefined;
}
export function pluginOptions(options = {}) {
  const pick = (fallback, ...names) => {
    for (const name of names) {
      const v = normalizeSwitch(options?.[name]);
      if (v !== undefined) return v;
    }
    return fallback;
  };
  return {
    autoUpdateBalance: pick(true, "自动更新余额", "autoUpdateBalance"),
    autoUpdateApiKey: pick(false, "自动更新APIkey", "自动更新APIKey", "autoUpdateApiKey", "autoUpdateAPIKey"),
    autoRenewBalance: pick(false, "自动续期余额", "autoRenewBalance"),
    autoRetry429: pick(false, "自动重试429", "autoRetry429"),
  };
}

export const ZX = {
  id: "12zx",
  name: "12ZX 公益站",
  mainOrigin: "https://www.12zx.net",
  apiBase: "https://api.12zx.net/v1",
  npm: "@ai-sdk/openai", // Responses protocol
  bootstrapModels: ["gpt-6.3-astra"],
  offerId: "public-ai",
  // UNVERIFIED: growth/daily-task status endpoint, inferred from the site's
  // 个人成长中心 page. Only 404 falls through to the next candidate.
  taskPaths: [
    "/api/users/me/growth/tasks",
    "/api/users/me/daily-tasks",
    "/api/user/growth/tasks",
    "/api/growth/tasks",
  ],
  apiOrigin: "https://api.12zx.net",
  // Verified live 2026-12-22 in the user's logged-in panel:
  // GET /api/token?p=0 -> { success: true, data: [ { id, user_id, key,
  // status, name, expired_time, remain_quota, unlimited_quota, ... } ] }
  // where `key` is the BARE secret without the sk- prefix, status 1 =
  // enabled, expired_time is a seconds timestamp (-1 = never). Other
  // candidate paths (/api/v1/keys, /api/tokens, /api/keys, ...) 404.
  // GET /api/user/self -> { data: { id, ... } } for the New-Api-User
  // header some new-api panels require alongside the Bearer token.
  tokenPaths: [
    "/api/token?p=0",
    "/api/token",
  ],
  // Verified from the api.12zx.net frontend bundle 2026-12-22:
  // balance renewal POST /api/user/self/public-quota/renew (body {},
  // X-Turnstile-Token header), balance summary
  // GET /api/user/self/public-quota/summary, token renewal
  // POST /api/token/{tokenId}/renew (also X-Turnstile-Token).
  renewPath: "/api/user/self/public-quota/renew",
  summaryPath: "/api/user/self/public-quota/summary",
};
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

export function authCookie(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw || raw.length > 16384 || /[\r\n]/.test(raw)) return "";
  if (/^sk-/.test(raw) || raw.startsWith("{") || raw.startsWith("[")) return "";
  const pairs = raw.split(";").map((p) => p.trim()).filter(Boolean);
  if (!pairs.length || pairs.some((p) => !/^([^=;\s]+\s*=\s*[^;]*|[^=;\s]+)$/.test(p))) return "";
  // Accept a bare session-token value pasted without its name.
  if (pairs.length === 1 && !pairs[0].includes("=")) return `__Secure-next-auth.session-token=${pairs[0]}`;
  return pairs.join("; ");
}

// Auto-detect what the user pasted into the single credential field.
// Main-site session tokens are long JWE/JWT strings (dot-separated
// base64url segments); anything else token-shaped is treated as an api
// panel token/PAT and verified against the panel at login time.
export function detectCredential(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return { kind: "empty" };
  if (/^sk-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw)) return { kind: "apikey", apiKey: raw };
  if (raw.includes("__Secure-next-auth.session-token=") || raw.includes(";")) {
    const cookie = authCookie(raw);
    if (cookie) return { kind: "cookie", cookie };
  }
  if (/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+){2,4}$/.test(raw) && raw.length >= 80) {
    const cookie = authCookie(raw); // bare value: prefix auto-added
    if (cookie) return { kind: "cookie", cookie };
  }
  if (/^[A-Za-z0-9][A-Za-z0-9._~+/=-]{11,}$/.test(raw)) return { kind: "panel", panelToken: raw };
  return { kind: "unknown" };
}

function tokenListOf(payload) {
  if (Array.isArray(payload)) return payload;
  if (!object(payload)) return null;
  for (const v of [payload.data, payload.data?.items, payload.data?.tokens, payload.data?.keys,
    payload.items, payload.tokens, payload.keys, payload.list])
    if (Array.isArray(v)) return v;
  return null;
}

const tokenEnabled = (t) => {
  if (t.enabled === false || t.disabled === true) return false;
  if (typeof t.status === "number") return t.status === 1;
  if (typeof t.status === "string" && t.status.trim() !== "" && Number.isFinite(Number(t.status)))
    return Number(t.status) === 1;
  return t.status !== "disabled" && t.status !== "inactive";
};

const tokenExpired = (t, nowMs = Date.now()) => {
  const exp = num(t.expired_time ?? t.expiredTime ?? t.expires_at);
  if (exp === null || exp <= 0) return false; // -1 / 0 = never expires
  const expMs = exp < 1e12 ? exp * 1000 : exp;
  return expMs < nowMs;
};

// Panel `key` fields are bare secrets; inference expects the sk- prefix.
const normalizeKey = (v) => {
  if (typeof v !== "string") return "";
  const raw = v.trim();
  if (/^sk-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw)) return raw;
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw)) return `sk-${raw}`;
  return "";
};

const tokenExpiryMs = (t) => {
  const exp = num(t?.expired_time ?? t?.expiredTime ?? t?.expires_at);
  if (exp === null) return null; // unknown
  if (exp <= 0) return -1; // -1 / 0 = never expires
  return exp < 1e12 ? exp * 1000 : exp;
};
const pickTokenEntry = (list) => {
  for (const t of list.filter(object)) {
    if (!tokenEnabled(t) || tokenExpired(t)) continue;
    const key = normalizeKey(t.key ?? t.token ?? t.value ?? t.apiKey);
    if (key) return { apiKey: key, keyExpiresAtMs: tokenExpiryMs(t) };
  }
  return null;
};
const pickToken = (list) => pickTokenEntry(list)?.apiKey ?? "";

// Pull an inference token from the api panel using the api panel
// token/PAT (NOT the main-site Cookie; verified live that the api
// site has its own session). Panel sk- tokens expire after a fixed
// 24h on this 公益站 (max 3 enabled; the console's 续期 24 小时
// button may require a captcha). When none is enabled+unexpired we
// first try renewing an expired token (real path
// POST /api/token/{id}/renew, Turnstile-gated in the console),
// then create a fresh one (POST /api/token, UNVERIFIED;
// expired_time omitted so the server applies its fixed 24h).
// Returns { apiKey } on success, or { apiKey: "", errorKind } where
// errorKind is "invalid" (panel rejected the credential), "no-token"
// (credential fine but no usable token and auto-create failed; the
// server message is in `detail`), or "unreachable".
export async function fetchApiTokenResult(panelToken, fetchImpl = globalThis.fetch, { refreshBeforeMs = 0, nowMs = Date.now() } = {}) {
  const clean = typeof panelToken === "string" ? panelToken.trim() : "";
  if (!clean || /^sk-/.test(clean)) return { apiKey: "", errorKind: "invalid" };
  const headers = (extra = {}) => ({
    authorization: `Bearer ${clean}`, referer: `${ZX.apiOrigin}/`,
    "user-agent": USER_AGENT, ...extra,
  });
  const listOnce = async (extra) => {
    for (const path of ZX.tokenPaths) {
      const r = await requestJSON(fetchImpl, new URL(path, ZX.apiOrigin), { headers: headers(extra) });
      if (r.status === 404 || r.status === 405) continue;
      return r;
    }
    return { status: 404, ok: false, payload: undefined };
  };
  const detailOf = (r) => {
    const msg = r.payload?.message ?? r.payload?.error?.message ?? r.payload?.error;
    return (typeof msg === "string" && msg.trim() ? msg.trim() : `HTTP ${r.status}`).slice(0, 200);
  };
  const needsCaptcha = (detail) => /人机|验证码|captcha|turnstile|hcaptcha/i.test(detail);
  // Resolve with the auth headers that worked: pick a usable token,
  // else renew an expired one, else auto-create and re-list.
  // Returns null when this attempt's auth was rejected / shape
  // unexpected, so the caller can retry with New-Api-User.
  const resolve = async (extra) => {
    const r = await listOnce(extra);
    if (!r.ok || r.payload?.success === false) return { result: null, response: r };
    const list = tokenListOf(r.payload);
    if (!list) return { result: null, response: r };
    const entry = pickTokenEntry(list);
    const nearExpiry = entry && entry.keyExpiresAtMs > 0 && entry.keyExpiresAtMs - nowMs < refreshBeforeMs;
    if (entry && !nearExpiry) return { result: entry, response: r };
    const relist = async () => {
      const again = await listOnce(extra);
      const list2 = again.ok && again.payload?.success !== false ? tokenListOf(again.payload) : null;
      return list2 ? pickTokenEntry(list2) : null;
    };
    // 1) Renew an expired token (newest first, at most 3) via the
    // real POST /api/token/{id}/renew path.
    let renewDetail = "";
    const expired = list.filter(object)
      .filter((t) => t.id !== undefined && t.id !== null && (tokenExpired(t) || (nearExpiry && normalizeKey(t.key ?? t.token ?? t.value ?? t.apiKey) === entry.apiKey))
        && normalizeKey(t.key ?? t.token ?? t.value ?? t.apiKey))
      .sort((a, b) => (num(b.expired_time) ?? 0) - (num(a.expired_time) ?? 0))
      .slice(0, 3);
    for (const t of expired) {
      const id = encodeURIComponent(String(t.id));
      // Real console path; normally requires an X-Turnstile-Token
      // header. Try without it; on rejection fall through to create.
      const ren = await requestJSON(fetchImpl, new URL(`/api/token/${id}/renew`, ZX.apiOrigin), {
        method: "POST", headers: headers(extra), body: {},
      });
      if (ren.ok && ren.payload?.success !== false) {
        const renewed = await relist();
        if (renewed)
          return { result: { ...renewed, note: "已续期已有令牌 24 小时" }, response: r };
        renewDetail = "续期接口返回成功，但列表里仍无可用令牌";
        break;
      }
      renewDetail = detailOf(ren);
      if (ren.status !== 404 && ren.status !== 405) break; // captcha / rejection
    }
    const renewNote = renewDetail
      ? needsCaptcha(renewDetail)
        ? "续期需人机验证，请到 api.12zx.net 令牌管理手动点「续期 24 小时」"
        : `续期失败（${renewDetail}）`
      : "";
    // 2) Auto-create a fresh token.
    const created = await requestJSON(fetchImpl, new URL("/api/token", ZX.apiOrigin), {
      method: "POST", headers: headers(extra),
      body: { name: "magpie-12zx", unlimited_quota: true },
    });
    if (!created.ok || created.payload?.success === false)
      return { result: entry ? { ...entry, note: [renewNote, "提前更新失败，继续使用当前 key"].filter(Boolean).join("；") }
        : { apiKey: "", errorKind: "no-token",
        detail: [renewNote, `自动新建失败：${detailOf(created)}`].filter(Boolean).join("；") }, response: r };
    const fresh = await relist();
    return {
      result: fresh
        ? { ...fresh, note: [renewNote, "已自动新建令牌（24 小时有效）"].filter(Boolean).join("；") }
        : { apiKey: "", errorKind: "no-token",
            detail: [renewNote, "新建令牌后列表里仍无可用令牌"].filter(Boolean).join("；") },
      response: r,
    };
  };

  let attempt = await resolve();
  if (attempt.result) return attempt.result;
  let r = attempt.response;

  // Bearer alone was rejected (401/403, or new-api style 200 +
  // success:false): resolve the user id via /api/user/self and retry
  // with the New-Api-User header. A PAT may not need this; a web
  // login token usually does.
  const self = await requestJSON(fetchImpl, new URL("/api/user/self", ZX.apiOrigin), { headers: headers() });
  const selfData = object(self.payload?.data) ? self.payload.data : self.payload;
  const userId = self.ok && self.payload?.success !== false
    ? String(selfData?.id ?? selfData?.user_id ?? "").trim() : "";
  if (userId) {
    attempt = await resolve({ "new-api-user": userId });
    if (attempt.result) return attempt.result;
    r = attempt.response;
  }
  if (r.status === 401 || r.status === 403 || self.status === 401 || self.status === 403
    || r.payload?.success === false || self.payload?.success === false)
    return { apiKey: "", errorKind: "invalid" };
  const conn = connectionErrorText(r.error ?? self.error);
  return { apiKey: "", errorKind: "unreachable",
    ...(conn ? { detail: conn } : {}) };
}

export async function fetchApiToken(panelToken, fetchImpl = globalThis.fetch) {
  return (await fetchApiTokenResult(panelToken, fetchImpl)).apiKey;
}

function expiryText(value) {
  const n = num(value);
  let ms = null;
  if (n !== null && n > 0) ms = n < 1e12 ? n * 1000 : n;
  else if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) ms = parsed;
  }
  if (!ms) return "";
  return new Date(ms).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
}

export function expiryPhrase(ms, nowMs = Date.now()) {
  if (ms === -1) return "永不过期";
  if (!ms || !Number.isFinite(ms)) return "到期时间未知";
  const hours = (ms - nowMs) / 3600_000;
  const when = expiryText(ms);
  if (hours < 0) return `已过期（${when}）`;
  const h = Math.round(hours * 10) / 10;
  return `${Number.isInteger(h) ? h : h.toFixed(1)} 小时后到期（${when}）`;
}
export const balanceExpiryText = (usd, ms, nowMs, expiring24hUsd) =>
  `公益余额 $${Number(usd).toFixed(2)}，${expiryPhrase(ms, nowMs)}`
  + (typeof expiring24hUsd === "number" && Number.isFinite(expiring24hUsd)
    ? `，24 小时内到期 $${expiring24hUsd.toFixed(2)}` : "");
// Magpie's main usage window renders balanceText but not display, so
// expiry and used amount must live in balanceText itself (unknown
// expiry stays explicit; unknown used amount is omitted, not invented).
export const balanceText = (usd, ms, nowMs, usedUsd) =>
  `$${Number(usd).toFixed(2)}`
  + (typeof usedUsd === "number" && Number.isFinite(usedUsd)
    ? ` · 已用 $${usedUsd.toFixed(2)}` : "")
  + ` · ${expiryPhrase(ms, nowMs)}`;
export const apiKeyExpiryText = (ms, nowMs) =>
  ms === -1 ? "API key 永不过期"
  : !ms || !Number.isFinite(ms) ? "API key 到期时间未知"
  : `API key 剩余 ${expiryPhrase(ms, nowMs)}`;

// Recursively collect {key, value} pairs (lowercased keys) from a
// payload of unknown shape, for tolerant summary parsing.
function collectFields(value, out = [], depth = 0) {
  if (depth > 6 || value === null || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const item of value) collectFields(item, out, depth + 1);
    return out;
  }
  for (const [key, v] of Object.entries(value)) {
    out.push({ key: key.toLowerCase(), value: v });
    collectFields(v, out, depth + 1);
  }
  return out;
}

const EXPIRY_KEY = /(expire|expiry|expired_time|nearest|next_.*(expire|expiry))/;
const COUNTDOWN_KEY = /(expires_in|expire_in|expiry_in|ttl|remaining_seconds|countdown)/;
function nearestExpiryMs(payload, nowMs = Date.now()) {
  const times = [];
  for (const { key, value } of collectFields(payload)) {
    if (COUNTDOWN_KEY.test(key)) {
      const n = num(value);
      if (n !== null && n > 0) times.push(nowMs + n * 1000);
      continue;
    }
    if (!EXPIRY_KEY.test(key)) continue;
    const n = num(value);
    if (n !== null && n > 0) times.push(n < 1e12 ? n * 1000 : n);
    else if (typeof value === "string" && value.trim()) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) times.push(parsed);
    }
  }
  if (!times.length) return null;
  const future = times.filter((t) => t >= nowMs - 60_000).sort((a, b) => a - b);
  return future[0] ?? Math.min(...times);
}
function nearestExpiry(payload) {
  const ms = nearestExpiryMs(payload);
  return ms ? expiryText(ms) : "";
}

export function parsePanelQuota(payload) {
  const data = object(payload?.data) ? payload.data : payload;
  if (!object(data)) return null;
  const quota = num(data.quota ?? data.remain_quota ?? data.remaining_quota ?? data.balance_quota);
  if (quota === null) return null;
  const usedQuota = num(data.used_quota ?? data.usedQuota);
  return {
    quota,
    usedQuota,
    balanceUsd: quota / QUOTA_PER_USD,
    usedUsd: usedQuota === null ? null : usedQuota / QUOTA_PER_USD,
    expiresAt: nearestExpiry(payload),
    expiresAtMs: nearestExpiryMs(payload),
    username: String(data.username ?? data.display_name ?? data.email ?? "").trim(),
  };
}

// Tolerant parse of GET /api/user/self/public-quota/summary (field
// names unverified): recursively find balance/quota and expiry
// fields. Keys mentioning quota are quota units (QUOTA_PER_USD per
// $1); keys mentioning balance/usd are dollars, unless the value is
// above QUOTA_UNITS_THRESHOLD and can only be quota units.
export function parsePublicQuotaSummary(payload) {
  if (!object(payload) && !Array.isArray(payload)) return null;
  // Verified fields (frontend bundle 2026-12-22): data.balance,
  // data.nearest_expiry_at (seconds timestamp), data.expiring_quota_24h.
  // balance/expiring are raw quota units (verified by screenshot
  // 2026-12-22: balance 581392780 displayed, real ~$1162.79), so
  // convert above the threshold; small values stay dollars.
  const data = object(payload?.data) ? payload.data : payload;
  if (object(data) && num(data.balance) !== null) {
    const exp = num(data.nearest_expiry_at);
    const expiresAtMs = exp !== null && exp > 0 ? (exp < 1e12 ? exp * 1000 : exp) : nearestExpiryMs(payload);
    const exp24 = num(data.expiring_quota_24h);
    const balanceUsd = maybeQuotaUnitsToUsd(data.balance);
    const usernameField0 = collectFields(payload)
      .find(({ key, value }) => /^(username|display_name|email)$/.test(key) && typeof value === "string" && value.trim());
    return {
      quota: balanceUsd * QUOTA_PER_USD,
      usedQuota: null,
      balanceUsd,
      usedUsd: null,
      expiring24hUsd: exp24 === null ? null : maybeQuotaUnitsToUsd(exp24),
      expiresAt: expiresAtMs ? expiryText(expiresAtMs) : "",
      expiresAtMs,
      username: usernameField0 ? usernameField0.value.trim() : "",
      source: "summary",
    };
  }
  const fields = collectFields(payload)
    .map(({ key, value }) => ({ key, value, n: num(value) }))
    .filter(({ n }) => n !== null && n >= 0);
  const toUsd = ({ key, n }) =>
    /quota/.test(key) ? n / QUOTA_PER_USD : maybeQuotaUnitsToUsd(n);
  const pickField = (patterns, exclude = /used|consum|spent|expir|total_?used/) => {
    for (const pattern of patterns) {
      const hit = fields.find(({ key }) => pattern.test(key) && !exclude.test(key));
      if (hit) return hit;
    }
    return null;
  };
  const balanceField = pickField([
    /(available|remaining|remain|current|public)[\w]*balance/,
    /^balance(_usd|_dollars?)?$/,
    /balance/,
    /(available|remaining|remain|public)[\w]*quota/,
    /^quota$/,
    /quota/,
  ]);
  if (!balanceField) return null;
  const balanceUsd = toUsd(balanceField);
  const usedField = fields.find(({ key }) => /(used|consum|spent)/.test(key) && /(quota|balance|usd)/.test(key));
  const usedUsd = usedField ? toUsd(usedField) : null;
  const usernameField = collectFields(payload)
    .find(({ key, value }) => /^(username|display_name|email)$/.test(key) && typeof value === "string" && value.trim());
  return {
    quota: balanceUsd * QUOTA_PER_USD,
    usedQuota: usedUsd === null ? null : usedUsd * QUOTA_PER_USD,
    balanceUsd,
    usedUsd,
    expiring24hUsd: null,
    expiresAt: nearestExpiry(payload),
    expiresAtMs: nearestExpiryMs(payload),
    username: usernameField ? usernameField.value.trim() : "",
    source: "summary",
  };
}

export async function fetchPanelQuota(panelToken, fetchImpl = globalThis.fetch) {
  const clean = typeof panelToken === "string" ? panelToken.trim() : "";
  if (!clean || /^sk-/.test(clean)) return { quota: null, error: "没有 api 站网页登录令牌，无法读取公益余额" };
  const headers = { authorization: `Bearer ${clean}`, referer: `${ZX.apiOrigin}/`, "user-agent": USER_AGENT };
  // Prefer the real balance summary endpoint; fall back to /self.
  const summary = await requestJSON(fetchImpl, new URL(ZX.summaryPath, ZX.apiOrigin), { headers });
  if (summary.ok && summary.payload?.success !== false) {
    const quota = parsePublicQuotaSummary(summary.payload);
    if (quota) {
      // Summary carries balance/expiry but no used amount (verified
      // branch leaves usedUsd null); /api/user/self has used_quota.
      // Best-effort supplement: /self failing must not hide balance.
      const self = await requestJSON(fetchImpl, new URL("/api/user/self", ZX.apiOrigin), { headers })
        .catch(() => null);
      if (self?.ok && self.payload?.success !== false) {
        const parsed = parsePanelQuota(self.payload);
        const data = object(self.payload?.data) ? self.payload.data : self.payload;
        const usedQuota = parsed?.usedQuota ?? num(data?.used_quota ?? data?.usedQuota);
        if (quota.usedUsd === null && usedQuota !== null) {
          quota.usedQuota = usedQuota;
          quota.usedUsd = usedQuota / QUOTA_PER_USD;
        }
        if (!quota.username && parsed?.username) quota.username = parsed.username;
      }
      return { quota };
    }
  }
  const r = await requestJSON(fetchImpl, new URL("/api/user/self", ZX.apiOrigin), { headers });
  if (!r.ok || r.payload?.success === false)
    return { quota: null, error: r.status === 401 || r.status === 403 || summary.status === 401 || summary.status === 403
      ? "api 站网页登录令牌无效或已过期，无法读取公益余额，请重新登录"
      : `读取公益余额失败（${connectionErrorText(r.error ?? summary.error)
        || `HTTP ${r.status || summary.status || "网络错误"}`}）` };
  const quota = parsePanelQuota(r.payload);
  return quota ? { quota } : { quota: null, error: "api 站余额汇总与用户信息里都没有可识别的余额字段，无法显示公益余额" };
}

// 公益余额续期 24 小时 via the real console endpoint
// POST /api/user/self/public-quota/renew. The console sends an
// X-Turnstile-Token header (human verification) the plugin cannot
// provide; try without it and report clearly when rejected.
// Best-effort; returns a message fragment, never throws.
export async function renewBalance(panelToken, fetchImpl = globalThis.fetch) {
  const clean = typeof panelToken === "string" ? panelToken.trim() : "";
  if (!clean || /^sk-/.test(clean))
    return { status: "skipped", message: "余额续期已跳过：没有 api 站网页登录令牌（补填后可自动续期 24 小时）" };
  const r = await requestJSON(fetchImpl, new URL(ZX.renewPath, ZX.apiOrigin), {
    method: "POST", body: {},
    headers: { authorization: `Bearer ${clean}`, referer: `${ZX.apiOrigin}/`, "user-agent": USER_AGENT },
  });
  if (r.ok && r.payload?.success !== false) {
    const expiresAt = nearestExpiry(r.payload);
    return { status: "ok", ...(expiresAt ? { expiresAt } : {}),
      message: `公益余额已续期 24 小时${expiresAt ? `，最近一批额度 ${expiresAt} 到期` : ""}` };
  }
  const detail = typeof r.payload?.message === "string" && r.payload.message.trim() ? r.payload.message.trim()
    : typeof r.payload?.error === "string" && r.payload.error.trim() ? r.payload.error.trim()
    : typeof r.payload?.error?.message === "string" ? r.payload.error.message
    : connectionErrorText(r.error) || `HTTP ${r.status || "网络错误"}`;
  return { status: "failed",
    message: `公益余额续期失败：续期需 Turnstile 人机验证，插件无验证调用被拒（${detail}），请到 api.12zx.net 手动点「公益余额续期 24 小时」（不影响签到兑换）` };
}

function profileOf(data) {
  if (!object(data)) return {};
  const inner = object(data.data) ? data.data : undefined;
  return (inner && object(inner.user) ? inner.user : undefined)
    ?? (object(data.user) ? data.user : undefined) ?? inner ?? data;
}

function normalizeDate(value) {
  if (typeof value === "string" && value.trim()) {
    const day = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
    if (day) return `${day[1]}-${day[2]}-${day[3]}`;
    const time = Date.parse(value);
    if (Number.isFinite(time)) return dayOf(time);
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0)
    return dayOf(value < 1e12 ? value * 1000 : value);
  return "";
}

// Classify daily tasks into auto-safe vs manual. Task payload shape is
// unverified, so matching is by name/action keywords in Chinese and English.
export function classifyTasks(payload) {
  const raw = Array.isArray(payload) ? payload
    : Array.isArray(payload?.tasks) ? payload.tasks
    : Array.isArray(payload?.data) ? payload.data
    : Array.isArray(payload?.data?.tasks) ? payload.data.tasks : null;
  if (!raw) return null;
  const tasks = raw.filter(object).map((t) => {
    const name = String(t.name ?? t.title ?? t.label ?? t.key ?? t.type ?? "");
    const done = t.done === true || t.completed === true || t.finished === true
      || (num(t.progress) !== null && num(t.target) !== null && num(t.progress) >= num(t.target) && num(t.target) > 0);
    let kind = "manual";
    if (/登录|login/i.test(name)) kind = "login";
    else if (/签到|checkin|check-in/i.test(name)) kind = "checkin";
    else if (/生成|AI|文本|调用|generation/i.test(name)) kind = "ai";
    else if (/发帖|回复|post|reply|comment/i.test(name)) kind = "community";
    return { name, kind, done };
  });
  return {
    tasks,
    aiDone: tasks.some((t) => t.kind === "ai" && t.done),
    aiPending: tasks.some((t) => t.kind === "ai" && !t.done),
    manualRemaining: tasks.filter((t) => !t.done && (t.kind === "community" || t.kind === "manual")).length,
  };
}

function offerChoice(offers, account) {
  const offer = (Array.isArray(offers) ? offers : []).find((i) => object(i) && i.id === ZX.offerId);
  if (!object(offer)) return { message: "兑换页未提供公益 AI 兑换项；未提交兑换" };
  if (offer.linked === false) return { message: "请先在 12ZX 兑换页关联公益站账号；未提交兑换" };
  if (offer.pending === true) return { message: "上一笔兑换仍在处理中；未提交新兑换" };
  if (offer.online === false || offer.enabled === false) return { message: "公益 AI 兑换暂不可用；未提交兑换" };
  const level = num(account.level) ?? 0, minLevel = num(offer.minLevel) ?? 0;
  if (level < minLevel) return { message: `当前等级 Lv.${level} 未达到兑换要求 Lv.${minLevel}；未提交兑换` };
  if (num(offer.remainingToday) === 0) return { message: "今日兑换次数已达上限；未提交兑换" };
  const stock = num(offer.remainingStock);
  if (stock !== null && stock < 1) return { message: "兑换库存不足；未提交兑换" };
  const maxPoints = Math.floor(num(offer.maxPoints) ?? 0);
  if (!Number.isFinite(maxPoints) || maxPoints < 1) return { message: "没有可用算力可兑换" };
  const rate = num(offer.rate);
  if (rate === null || rate <= 0) return { message: "兑换报价无效；未提交兑换" };
  return { request: { expectedUserId: account.userId, id: ZX.offerId, points: maxPoints, units: maxPoints * rate, requestId: randomUUID() } };
}

const matchesOrder = (order, req) => object(order) && order.requestId === req.requestId
  && order.id === req.id && Number(order.points) === Number(req.points) && Number(order.units) === Number(req.units);

function stateFile(cookie, stateDir) {
  const root = stateDir ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "magpie-gongyi");
  const name = createHash("sha256").update(`12zx\n${cookie}`).digest("hex").slice(0, 32);
  return { root, file: join(root, `${name}.json`) };
}
async function loadState(cookie, stateDir) {
  const { root, file } = stateFile(cookie, stateDir);
  await mkdir(root, { recursive: true, mode: 0o700 }).catch(() => {});
  try { const v = JSON.parse(await readFile(file, "utf8")); return object(v) ? v : {}; }
  catch { return {}; }
}
async function saveState(cookie, stateDir, state) {
  const { file } = stateFile(cookie, stateDir);
  await writeFile(file, JSON.stringify(state), { mode: 0o600 }).catch(() => {});
}

export async function zxCheckin({ cookie, apiKey, panelToken, fetchImpl = globalThis.fetch, stateDir, now = Date.now, options, onApiKey } = {}) {
  const opts = pluginOptions(options);
  const clean = authCookie(cookie);
  if (!clean) return { outcome: "ineligible", message: apiKey
    ? "当前只有 sk- 令牌，可正常推理；补填 www.12zx.net 登录 Cookie 后才能自动签到/兑换"
    : "请在登录凭证里填写 12ZX 主站登录 Cookie（或 sk- 模型令牌）" };
  // Stored sk- tokens expire after 24h; with a panel token, refresh
  // (renew expired / auto-create) even when a stored key exists.
  let tokenNote = "", keyExpiresAtMs = null;
  if (panelToken && opts.autoUpdateApiKey) {
    const pulled = await fetchApiTokenResult(panelToken, fetchImpl).catch(() => null);
    if (pulled?.apiKey) {
      if (pulled.apiKey !== apiKey) await onApiKey?.(pulled.apiKey).catch(() => {});
      apiKey = pulled.apiKey; tokenNote = pulled.note ?? "";
      keyExpiresAtMs = pulled.keyExpiresAtMs ?? null;
    }
    else if (pulled?.detail) tokenNote = pulled.detail;
  }
  const today = dayOf(now());
  const state = await loadState(clean, stateDir);
  const main = (path, method = "GET", body) => requestJSON(fetchImpl, new URL(path, ZX.mainOrigin), {
    method, body, headers: { cookie: clean, referer: `${ZX.mainOrigin}/`, "user-agent": USER_AGENT },
  });
  const unauthorized = (s) => s === 401 || s === 403;

  const initialRes = await main("/api/auth/user");
  if (!initialRes.ok) return unauthorized(initialRes.status)
    ? { outcome: "failed", message: "12ZX 登录已失效或 Cookie 无效，请重新登录 12zx.net 后更新凭证" }
    : { outcome: "failed", message: "读取 12ZX 用户信息失败，请稍后重试" };
  const initial = profileOf(initialRes.payload);
  const userId = String(initial.id ?? initial.userId ?? initial.email ?? initial.username ?? "").trim();
  if (!userId) return { outcome: "failed", message: "12ZX 用户信息缺少账号标识，无法确认签到状态" };

  const userProfile = async () => {
    for (const path of [`/api/users/${encodeURIComponent(userId)}`, `/api/users/${encodeURIComponent(userId)}/stats`]) {
      const r = await main(path);
      if (r.ok && object(r.payload)) return profileOf(r.payload);
    }
    return null;
  };

  // Daily-task status (unverified endpoint; unreadable status only skips the
  // AI-generation task, it never blocks sign-in/exchange).
  let taskInfo = null;
  for (const path of ZX.taskPaths) {
    const r = await main(path);
    if (r.ok && object(r.payload)) { taskInfo = classifyTasks(r.payload); if (taskInfo) break; }
    if (r.status !== 404) break;
  }

  let current = initial;
  let checkedToday = normalizeDate(current.last_checkin_date) === today || current.checked_in_today === true;
  if (!checkedToday) {
    const detail = await userProfile().catch(() => null);
    if (detail) {
      current = { ...current, ...detail };
      checkedToday = normalizeDate(current.last_checkin_date) === today || current.checked_in_today === true;
    }
  }

  let claimed = false, awarded = null, note = "";
  if (!checkedToday) {
    const claim = await main("/api/users/me/checkin", "POST");
    if (claim.ok && claim.payload?.success !== false) {
      claimed = true;
      const body = object(claim.payload?.data) ? claim.payload.data : claim.payload;
      awarded = num(body?.awarded_points ?? body?.reward_points ?? body?.reward ?? body?.added_points ?? body?.points_awarded);
    } else if (unauthorized(claim.status)) {
      return { outcome: "failed", message: "12ZX 登录已失效，请重新登录 12zx.net 后更新凭证" };
    } else {
      note = `签到未确认：${typeof claim.payload?.message === "string" ? claim.payload.message : `HTTP ${claim.status}`}`;
    }
  }

  // AI 分站文本生成 task: one minimal Responses call, only when the task
  // list positively says it is still pending and we have an API key.
  let aiNote = "";
  if (taskInfo?.aiPending && apiKey) {
    const gen = await requestJSON(fetchImpl, `${ZX.apiBase}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}` },
      body: { model: ZX.bootstrapModels[0], input: "hi", max_output_tokens: 16 },
    });
    aiNote = gen.ok ? "AI 生成任务已完成" : `AI 生成任务调用失败（HTTP ${gen.status}）`;
    if (gen.ok) claimed = true;
  } else if (taskInfo?.aiPending && !apiKey) {
    aiNote = "AI 生成任务未完成：没有可用的 sk- 令牌（主站 Cookie 不能抓令牌，可改填 api 站网页登录令牌）";
  }

  const after = await userProfile().catch(() => null) ?? current;
  const pointsAfter = num(after.points);

  // Exchange all 算力 into AI 分站代币, idempotently.
  let exchangeMessage = "", exchangeFailed = false;
  const pending = object(state.pending) && object(state.pending.request) ? state.pending : undefined;
  const exchangeGet = await main("/api/user/exchange?page=1");
  if (!exchangeGet.ok || !object(exchangeGet.payload)) {
    exchangeFailed = !unauthorized(exchangeGet.status);
    exchangeMessage = unauthorized(exchangeGet.status) ? "兑换信息读取失败：登录已失效" : "兑换信息读取失败";
  } else {
    const orders = Array.isArray(exchangeGet.payload.orders) ? exchangeGet.payload.orders : [];
    let req, sawExisting = false, choice;
    if (pending) {
      const existing = orders.find((o) => matchesOrder(o, pending.request));
      if (existing) {
        sawExisting = true;
        exchangeMessage = existing.status === "applied"
          ? `上次兑换已到账：${pending.request.points} 算力 → ${pending.request.units} AI 代币`
          : "上次兑换仍在处理中，稍后会继续确认";
        await saveState(clean, stateDir, { ...state, pending: null });
      }
    }
    if (!sawExisting && !pending) {
      const account = object(exchangeGet.payload.account) ? exchangeGet.payload.account : after;
      choice = offerChoice(exchangeGet.payload.offers, account);
      req = choice.request;
    } else if (!sawExisting) req = pending.request;
    if (req) {
      if (!sawExisting) await saveState(clean, stateDir, { ...state, pending: { request: req, day: today } });
      const post = await main("/api/user/exchange", "POST", req);
      if (post.status === 0 || (!post.ok && ![400, 401, 403, 409, 422].includes(post.status))) {
        exchangeFailed = post.status === 0;
        exchangeMessage = "兑换结果暂未确认，下次执行会用同一请求确认，不会重复扣减算力";
      } else if ([400, 409, 422].includes(post.status)) {
        await saveState(clean, stateDir, { ...state, pending: null });
        exchangeFailed = true;
        exchangeMessage = `兑换被拒绝：${typeof post.payload?.error === "string" ? post.payload.error : typeof post.payload?.message === "string" ? post.payload.message : `HTTP ${post.status}`}`;
      } else if (unauthorized(post.status)) {
        await saveState(clean, stateDir, { ...state, pending: null });
        exchangeFailed = true;
        exchangeMessage = "兑换请求认证失败：12ZX 登录已失效或 Cookie 无效";
      } else {
        const order = object(post.payload?.data) ? post.payload.data : post.payload;
        if (!matchesOrder(order, req) || !["applied", "pending"].includes(String(order?.status ?? ""))) {
          exchangeMessage = "兑换返回与请求不一致，结果暂未确认，不会重复扣减算力";
        } else {
          await saveState(clean, stateDir, { ...state, pending: null });
          claimed = true;
          exchangeMessage = order.status === "pending"
            ? `兑换已提交，处理中：${req.points} 算力 → ${req.units} AI 代币`
            : `已兑换 ${req.points} 算力 → ${req.units} AI 代币`;
        }
      }
    } else if (choice?.message) exchangeMessage = choice.message;
  }

  // Balance renewal last, best-effort; failure never changes the outcome.
  const renew = opts.autoRenewBalance
    ? await renewBalance(panelToken, fetchImpl).catch(() => null)
    : { status: "skipped", message: "自动续期余额已关闭，未续期（可在插件选项开启「自动续期余额」）" };

  const parts = [];
  parts.push(claimed && awarded !== null ? `签到成功，获得 ${awarded} 算力`
    : claimed ? "签到/任务已完成" : note || "今天已经签到过");
  if (aiNote) parts.push(aiNote);
  if (pointsAfter !== null) parts.push(`当前 ${pointsAfter} 算力`);
  if (exchangeMessage) parts.push(exchangeMessage);
  if (tokenNote) parts.push(tokenNote);
  if (renew?.message) parts.push(renew.message);
  if (panelToken && opts.autoUpdateBalance) {
    const panel = await fetchPanelQuota(panelToken, fetchImpl).catch(() => null);
    parts.push(panel?.quota
      ? balanceExpiryText(panel.quota.balanceUsd, panel.quota.expiresAtMs ?? null, now(), panel.quota.expiring24hUsd)
      : "公益余额到期时间未知");
  } else parts.push("公益余额到期时间未知");
  parts.push(apiKeyExpiryText(keyExpiresAtMs, now()));
  if (taskInfo?.manualRemaining > 0) parts.push(`发帖/回复类每日任务还差 ${taskInfo.manualRemaining} 项，需手动完成`);
  return {
    outcome: claimed ? "claimed" : note || exchangeFailed ? "failed" : "done",
    ...(awarded !== null && awarded > 0 ? { credit: awarded } : {}),
    message: `12ZX：${parts.join("；")}。`.slice(0, 2000),
  };
}

export const EXPIRY_THRESHOLD_MS = 3600_000; // renew when <1h left
export const EXPIRY_CHECK_INTERVAL_MS = 10 * 60_000;
export const shouldRenewBeforeExpiry = (expiresAtMs, nowMs = Date.now(), thresholdMs = EXPIRY_THRESHOLD_MS) =>
  typeof expiresAtMs === "number" && expiresAtMs > 0 && expiresAtMs - nowMs < thresholdMs;

// Background expiry watcher: checks every intervalMs,防重复 (single
// timer per instance; start() is idempotent), dispose() clears it.
export function createExpiryScheduler({ check, intervalMs = EXPIRY_CHECK_INTERVAL_MS,
  setIntervalImpl = setInterval, clearIntervalImpl = clearInterval, log = console } = {}) {
  let timer = null, running = false, lastResult = null;
  const tick = async () => {
    if (running) return lastResult;
    running = true;
    try { lastResult = await check(); }
    catch (e) { lastResult = { ok: false, message: String(e?.message ?? e) }; log?.warn?.(`[magpie-12zx] 到期检查失败：${lastResult.message}`); }
    finally { running = false; }
    if (lastResult?.message) log?.info?.(`[magpie-12zx] ${lastResult.message}`);
    return lastResult;
  };
  return {
    start() {
      if (timer) return false;
      timer = setIntervalImpl(() => { void tick(); }, intervalMs);
      timer?.unref?.();
      return true;
    },
    dispose() { if (timer) clearIntervalImpl(timer); timer = null; },
    tick,
    get running() { return timer !== null; },
    get lastResult() { return lastResult; },
  };
}

export const PLUGIN_SWITCHES = [
  { key: "auto_update_balance", label: "自动更新余额", default: true,
    description: "每次读取额度时实时刷新公益余额与到期时间；关闭后不发请求并提示已关闭。" },
  { key: "auto_update_api_key", label: "自动更新APIkey", default: false,
    description: "签到、额度读取、模型列表遇 key 过期/401 或过期前 1 小时，用网页登录令牌自动续期或新建令牌并保存替换。" },
  { key: "auto_renew_balance", label: "自动续期余额", default: false,
    description: "签到末尾及过期前 1 小时自动续期公益余额 24 小时；被 Turnstile 人机验证拒绝时提示手动点续期。" },
  { key: "auto_retry_429", label: "自动重试429", default: false,
    description: "推理请求遇到 HTTP 429 时等待重试，默认最多 9999 次；次数和间隔可在插件 Options 的 retry429 中设置。" },
];
export function create12zxPlugin({ fetchImpl = globalThis.fetch, stateDir, options, client, scheduler: schedulerOpts, now = Date.now, log = console, magpieOption } = {}) {
  // Magpie provider switches (auth.options) are read live via
  // input.magpie.option(providerId, key); fall back to plugin options.
  const switchValue = (key) => {
    try { return normalizeSwitch(magpieOption?.(ZX.id, key)); }
    catch { return undefined; }
  };
  // Re-read live on every use: at plugin creation the host may not have
  // loaded the saved switch values yet, and the user can toggle later.
  const opts = {};
  const refreshOpts = () => {
    const balance = switchValue("auto_update_balance");
    const apiKey = switchValue("auto_update_api_key");
    const renew = switchValue("auto_renew_balance");
    const retry = switchValue("auto_retry_429");
    Object.assign(opts, pluginOptions({
      ...(options ?? {}),
      ...(balance !== undefined ? { "自动更新余额": balance } : {}),
      ...(apiKey !== undefined ? { "自动更新APIkey": apiKey } : {}),
      ...(renew !== undefined ? { "自动续期余额": renew } : {}),
      ...(retry !== undefined ? { "自动重试429": retry } : {}),
    }));
    return opts;
  };
  refreshOpts();
  const inferenceFetch = createInferenceFetch(fetchImpl, {
    ...options?.retry429,
    baseURL: ZX.apiBase,
    enabled: () => refreshOpts().autoRetry429,
  });
  const saveApiKey = async (auth, apiKey) => {
    if (!auth || !apiKey || auth.key === apiKey) return false;
    const body = { ...auth, type: "api", key: apiKey, metadata: { ...(auth.metadata ?? {}) } };
    if (client?.auth?.set) await client.auth.set({ path: { id: ZX.id }, body });
    auth.key = apiKey;
    return true;
  };
  const refreshApiKey = async (auth) => {
    refreshOpts();
    const panelToken = auth?.metadata?.panelToken;
    if (!opts.autoUpdateApiKey || !panelToken) return { apiKey: auth?.key ?? "", changed: false };
    const pulled = await fetchApiTokenResult(panelToken, fetchImpl).catch(() => null);
    if (!pulled?.apiKey) return { apiKey: auth?.key ?? "", changed: false, detail: pulled?.detail ?? "", keyExpiresAtMs: null };
    const changed = pulled.apiKey !== auth.key;
    if (changed) await saveApiKey(auth, pulled.apiKey).catch(() => {});
    return { apiKey: pulled.apiKey, changed, note: pulled.note ?? "", keyExpiresAtMs: pulled.keyExpiresAtMs ?? null };
  };
  // Expiry watcher: started once auth is seen (loader/usage/checkin),
  // checks balance + key every 10 min, renews when <1h remains.
  // Global registry prevents duplicate timers across plugin reloads.
  let authGetter = null;
  const expiryCheck = async () => {
    refreshOpts();
    const auth = authGetter ? await authGetter().catch(() => null) : null;
    const panelToken = auth?.metadata?.panelToken;
    if (!panelToken) return { ok: true, message: "" };
    const notes = [];
    if (opts.autoUpdateApiKey) {
      const pulled = await fetchApiTokenResult(panelToken, fetchImpl,
        { refreshBeforeMs: EXPIRY_THRESHOLD_MS, nowMs: now() }).catch(() => null);
      if (pulled?.apiKey) {
        if (pulled.apiKey !== auth.key) { await saveApiKey(auth, pulled.apiKey).catch(() => {}); notes.push("API key 已提前更新"); }
        if (pulled.note) notes.push(pulled.note);
        notes.push(apiKeyExpiryText(pulled.keyExpiresAtMs ?? null, now()));
      } else if (pulled?.detail) notes.push(`API key 提前更新失败：${pulled.detail}`);
    }
    if (opts.autoUpdateBalance && opts.autoRenewBalance) {
      const panel = await fetchPanelQuota(panelToken, fetchImpl).catch(() => null);
      if (panel?.quota) {
        notes.push(balanceExpiryText(panel.quota.balanceUsd, panel.quota.expiresAtMs ?? null, now(), panel.quota.expiring24hUsd));
        if (shouldRenewBeforeExpiry(panel.quota.expiresAtMs, now())) {
          const renew = await renewBalance(panelToken, fetchImpl).catch(() => null);
          if (renew?.message) notes.push(renew.message);
        }
      }
    }
    return { ok: true, message: notes.filter(Boolean).join("；") };
  };
  const scheduler = createExpiryScheduler({ check: expiryCheck, log, ...(schedulerOpts ?? {}) });
  const ensureScheduler = (getAuth) => {
    if (typeof getAuth === "function") authGetter = getAuth;
    if (!opts.autoUpdateApiKey && !opts.autoRenewBalance) return;
    const registry = (globalThis[Symbol.for("magpie-12zx.expiry-scheduler")] ??= { current: null });
    if (registry.current && registry.current !== scheduler) registry.current.dispose();
    registry.current = scheduler;
    scheduler.start();
  };
  return {
    dispose() { scheduler.dispose(); },
    _expiryScheduler: scheduler,
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[ZX.id] ??= {
        name: ZX.name, npm: ZX.npm, api: ZX.apiBase,
        models: modelRows(ZX.bootstrapModels.map((id) => ({ id })), { url: ZX.apiBase, npm: ZX.npm }),
      };
    },
    auth: {
      provider: ZX.id,
      options: PLUGIN_SWITCHES,
      methods: [{
        type: "api",
        label: "网页登录令牌 / sk- 令牌 + 主站 Cookie（选填）",
        prompts: [
          { type: "password", key: "credential",
            message: "粘贴 api 站网页登录令牌（自动抓 sk- 推理）、sk- 令牌（仅推理）或主站 Cookie（只粘值也行，仅签到兑换）",
            validate: (v) => (["cookie", "apikey", "panel"].includes(detectCredential(v).kind)
              ? undefined : "识别不了：请粘贴 api 站网页登录令牌、sk- 令牌或主站 Cookie") },
          { type: "password", key: "cookie",
            message: "主站 Cookie（选填，自动签到/兑换用；登录 www.12zx.net 后复制，只粘 session-token 值也行）",
            validate: (v) => (!v?.trim() || authCookie(v)
              ? undefined : "Cookie 格式不对：请粘贴完整 Cookie 或只粘 session-token 的值") },
        ],
        async authorize(inputs) {
          // Legacy dual-field inputs stay supported.
          let apiKey = String(inputs?.apiKey ?? "").trim();
          // Optional Cookie field merges with the main field: filling
          // it never overrides a panel token / api key from credential.
          let cookie = authCookie(inputs?.cookie);
          let panelToken = String(inputs?.panelToken ?? "").trim();
          if (inputs?.credential) {
            const detected = detectCredential(inputs.credential);
            if (detected.kind === "apikey") apiKey ||= detected.apiKey;
            else if (detected.kind === "cookie") cookie ||= detected.cookie;
            else if (detected.kind === "panel") panelToken ||= detected.panelToken;
            else return { type: "failed", error: "识别不了这份凭证：请粘贴 api 站网页登录令牌、sk- 令牌或主站 Cookie" };
          }
          if (!apiKey && !cookie && !panelToken)
            return { type: "failed", error: "识别不了这份凭证：请粘贴 api 站网页登录令牌、sk- 令牌或主站 Cookie" };
          if (panelToken && !apiKey) {
            const pulled = await fetchApiTokenResult(panelToken, fetchImpl)
              .catch(() => ({ apiKey: "", errorKind: "unreachable" }));
            apiKey = pulled.apiKey;
            if (!apiKey) return { type: "failed", error: pulled.errorKind === "no-token"
              ? `网页登录令牌有效，但 api 面板上没有启用且未过期的 sk- 令牌${pulled.detail ? `：${pulled.detail}` : ""}。请到 api.12zx.net「令牌管理」手动续期或新建一个令牌，再重新登录`
              : pulled.errorKind === "invalid"
                ? "api 站网页登录令牌无效或已过期。请重新登录 api.12zx.net，在个人设置-访问凭证里复制当前网页登录令牌再填"
                : `连接 api.12zx.net 面板失败${pulled.detail ? `（${pulled.detail}）` : ""}，请检查网络/代理后重试` };
            if (!cookie) return { type: "success", key: apiKey, metadata: { panelToken } };
            const me = await requestJSON(fetchImpl, `${ZX.mainOrigin}/api/auth/user`, {
              headers: { cookie, referer: `${ZX.mainOrigin}/`, "user-agent": USER_AGENT },
            });
            if (!me.ok) return { type: "failed", error: "主站 Cookie 无效或已过期，请重新登录 www.12zx.net 后再填（或清空 Cookie 选填框只登录推理）" };
            const profile = profileOf(me.payload);
            const username = String(profile.username ?? profile.name ?? profile.email ?? "").trim() || undefined;
            return { type: "success", key: apiKey, accountId: username,
              metadata: { panelToken, cookie, ...(username ? { username } : {}) } };
          }
          if (!cookie) return { type: "success", key: apiKey, metadata: {} };
          const me = await requestJSON(fetchImpl, `${ZX.mainOrigin}/api/auth/user`, {
            headers: { cookie, referer: `${ZX.mainOrigin}/`, "user-agent": USER_AGENT },
          });
          if (!me.ok) return { type: "failed", error: "主站 Cookie 无效或已过期，请重新登录 www.12zx.net 后再填" };
          const profile = profileOf(me.payload);
          const username = String(profile.username ?? profile.name ?? profile.email ?? "").trim() || undefined;
          if (!apiKey) return { type: "failed",
            error: "主站 Cookie 有效，但它只能签到兑换、抓不了推理令牌（api 站是独立登录态）。请改填 api.12zx.net 的网页登录令牌自动抓 sk-，或直接填 sk- 令牌" };
          return { type: "success", key: apiKey, accountId: username,
            metadata: { cookie, ...(panelToken ? { panelToken } : {}), ...(username ? { username } : {}) } };
        },
      }],
      async loader(getAuth) {
        ensureScheduler(getAuth);
        const auth = await getAuth();
        if (!auth?.key && !auth?.metadata?.panelToken) return {};
        const refreshed = await refreshApiKey(auth);
        const apiKey = refreshed.apiKey || auth.key;
        return apiKey ? { baseURL: ZX.apiBase, apiKey, fetch: inferenceFetch } : {};
      },
      async usage(getAuth) {
        refreshOpts();
        ensureScheduler(getAuth);
        const auth = await getAuth();
        const cookie = authCookie(auth?.metadata?.cookie);
        const panelToken = auth?.metadata?.panelToken;
        const refreshed = await refreshApiKey(auth);
        if (!opts.autoUpdateBalance)
          return { error: "自动更新余额已关闭，未刷新额度（可在插件选项开启「自动更新余额」）", windows: [] };
        const windows = [];
        const errors = [];
        let plan = "12ZX", user = "", balanceLine = undefined;
        if (panelToken) {
          const panel = await fetchPanelQuota(panelToken, fetchImpl);
          if (panel.quota) {
            const usd = panel.quota.balanceUsd;
            user = panel.quota.username;
            // Host renders top-level `balance` as 「余额 …」 AND each
            // window as 「name …」, so a 公益余额 window repeats the
            // whole line (2026-12-24 screenshot, still duplicated
            // after v0.1.13 changed only display). Keep balance only
            // at top level; windows carry distinct aside info.
            balanceLine = balanceText(usd, panel.quota.expiresAtMs ?? null, now(), panel.quota.usedUsd);
            if (typeof panel.quota.expiring24hUsd === "number" && Number.isFinite(panel.quota.expiring24hUsd))
              windows.push({ name: "24 小时内到期", balance: panel.quota.expiring24hUsd, unit: "USD", aside: true,
                display: `$${panel.quota.expiring24hUsd.toFixed(2)}` });
          } else errors.push(panel.error);
        }
        if (cookie) {
          const r = await requestJSON(fetchImpl, `${ZX.mainOrigin}/api/auth/user`, {
            headers: { cookie, referer: `${ZX.mainOrigin}/`, "user-agent": USER_AGENT },
          });
          if (!r.ok) errors.push("12ZX 主站登录已失效，请更新 Cookie");
          else {
            const profile = profileOf(r.payload);
            const points = num(profile.points);
            const level = num(profile.level);
            if (level !== null) plan = `Lv.${level}`;
            user ||= String(profile.username ?? profile.name ?? profile.email ?? "").trim();
            if (points !== null) windows.push({ name: "算力", balance: points, aside: true });
            else if (!balanceLine && !windows.length) errors.push("主站用户信息里没有算力字段，无法显示额度");
          }
        }
        if (balanceLine || windows.length) windows.push({ name: "API key", aside: true,
          display: apiKeyExpiryText(refreshed.keyExpiresAtMs ?? null) });
        if (!panelToken && !cookie)
          errors.push("当前只有 sk- 令牌；补填 api 站网页登录令牌可看公益余额，补填主站 Cookie 可看算力并自动签到");
        if (!balanceLine && !windows.length)
          return { error: errors.filter(Boolean).join("；") || "额度读取失败，请稍后重试", windows: [],
            ...(errors.some((e) => /无效|已过期|登录已失效/.test(e)) ? { signIn: "expired" } : {}) };
        return { plan, ...(user ? { user } : {}),
          ...(balanceLine ? { balance: balanceLine } : {}),
          windows, ...(refreshed.changed ? { signIn: "renewed" } : {}) };
      },
      async checkin(getAuth) {
        refreshOpts();
        ensureScheduler(getAuth);
        const auth = await getAuth();
        return zxCheckin({ cookie: auth?.metadata?.cookie, apiKey: auth?.key, panelToken: auth?.metadata?.panelToken, fetchImpl, stateDir, options: { "自动更新余额": opts.autoUpdateBalance, "自动更新APIkey": opts.autoUpdateApiKey, "自动续期余额": opts.autoRenewBalance }, onApiKey: (key) => saveApiKey(auth, key) });
      },
    },
    provider: {
      id: ZX.id,
      async models(provider, { auth } = {}) {
        if (!auth?.key) return provider.models;
        let result = await fetchModels(fetchImpl, ZX.apiBase, auth.key);
        if ((result.status === 401 || result.status === 403) && opts.autoUpdateApiKey && auth.metadata?.panelToken) {
          const refreshed = await refreshApiKey(auth);
          if (refreshed.apiKey && refreshed.apiKey !== auth.key)
            result = await fetchModels(fetchImpl, ZX.apiBase, refreshed.apiKey);
          else if (refreshed.changed)
            result = await fetchModels(fetchImpl, ZX.apiBase, refreshed.apiKey);
        }
        const { ok, list, status } = result;
        if (status === 401 || status === 403)
          throw Object.assign(new Error("12ZX 拒绝了这份 API key，请重新登录"), { signIn: "expired" });
        if (!ok || !list?.length) return provider.models;
        return modelRows(list, { url: ZX.apiBase, npm: ZX.npm });
      },
    },
  };
}

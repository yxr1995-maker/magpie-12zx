// 12ZX (www.12zx.net 主站 + api.12zx.net AI 分站) provider + check-in.
//
// Credential model: one input, auto-detected. Paste the main-site Cookie
// (contains __Secure-next-auth.session-token) and the plugin verifies it,
// then pulls an existing sk- token from the api.12zx.net panel for
// inference; or paste an sk- token directly for inference only (check-in
// then reports ineligible until a Cookie is added). Legacy dual-field
// stored auth (key + metadata.cookie) keeps working. The Cookie is only
// sent to www.12zx.net / api.12zx.net panel paths. The login form has a
// visual captcha, so there is no password login here.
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
// Post/reply daily tasks are NOT automated (community spam risk); the
// check-in message reports how many remain.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { object, num, dayOf, requestJSON, modelRows, fetchModels } from "./util.mjs";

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
  // UNVERIFIED: api.12zx.net panel token-list endpoint, inferred from
  // sub2api/new-api family panels. Tried in order with the main-site
  // Cookie; only 404/405 falls through to the next candidate.
  tokenPaths: [
    "/api/v1/keys",
    "/api/token",
    "/api/tokens",
    "/api/user/token",
    "/api/users/me/tokens",
    "/api/keys",
    "/api/api-keys",
  ],
};
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

export function authCookie(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw || raw.length > 16384 || /[\r\n]/.test(raw)) return "";
  if (/^sk-/.test(raw) || raw.startsWith("{") || raw.startsWith("[")) return "";
  const pairs = raw.split(";").map((p) => p.trim()).filter(Boolean);
  if (!pairs.length || pairs.some((p) => !/^[^=;\s]+\s*=\s*[^;]*$/.test(p))) return "";
  // Accept a bare session-token value pasted without its name.
  if (pairs.length === 1 && !pairs[0].includes("=")) return `__Secure-next-auth.session-token=${pairs[0]}`;
  return pairs.join("; ");
}

// Auto-detect what the user pasted into the single credential field.
export function detectCredential(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return { kind: "empty" };
  if (/^sk-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw)) return { kind: "apikey", apiKey: raw };
  const cookie = authCookie(raw);
  if (cookie && (cookie.includes("__Secure-next-auth.session-token=") || cookie.includes(";")))
    return { kind: "cookie", cookie };
  if (cookie) return { kind: "cookie", cookie }; // bare session-token value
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

const tokenEnabled = (t) => t.enabled !== false && t.disabled !== true
  && t.status !== 0 && t.status !== "disabled" && t.status !== "inactive";

// Pull an existing inference token from the api panel using the Cookie.
// Returns the first enabled sk- token, or "" when none could be fetched.
export async function fetchApiToken(cookie, fetchImpl = globalThis.fetch) {
  const clean = authCookie(cookie);
  if (!clean) return "";
  for (const path of ZX.tokenPaths) {
    const r = await requestJSON(fetchImpl, new URL(path, ZX.apiOrigin), {
      headers: { cookie: clean, referer: `${ZX.apiOrigin}/`, "user-agent": USER_AGENT },
    });
    if (r.status === 404 || r.status === 405) continue;
    if (!r.ok) return "";
    const list = tokenListOf(r.payload);
    if (!list) continue;
    const hit = list.filter(object).find((t) => tokenEnabled(t)
      && typeof (t.key ?? t.token ?? t.value ?? t.apiKey) === "string"
      && /^sk-/.test((t.key ?? t.token ?? t.value ?? t.apiKey).trim()));
    if (hit) return (hit.key ?? hit.token ?? hit.value ?? hit.apiKey).trim();
    return "";
  }
  return "";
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

export async function zxCheckin({ cookie, apiKey, fetchImpl = globalThis.fetch, stateDir, now = Date.now } = {}) {
  const clean = authCookie(cookie);
  if (!clean) return { outcome: "ineligible", message: apiKey
    ? "当前只有 sk- 令牌，可正常推理；补填 www.12zx.net 登录 Cookie 后才能自动签到/兑换"
    : "请在登录凭证里填写 12ZX 主站登录 Cookie（或 sk- 模型令牌）" };
  if (!apiKey) apiKey = await fetchApiToken(clean, fetchImpl).catch(() => "");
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
    aiNote = "AI 生成任务未完成：未填 API key";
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

  const parts = [];
  parts.push(claimed && awarded !== null ? `签到成功，获得 ${awarded} 算力`
    : claimed ? "签到/任务已完成" : note || "今天已经签到过");
  if (aiNote) parts.push(aiNote);
  if (pointsAfter !== null) parts.push(`当前 ${pointsAfter} 算力`);
  if (exchangeMessage) parts.push(exchangeMessage);
  if (taskInfo?.manualRemaining > 0) parts.push(`发帖/回复类每日任务还差 ${taskInfo.manualRemaining} 项，需手动完成`);
  return {
    outcome: claimed ? "claimed" : note || exchangeFailed ? "failed" : "done",
    ...(awarded !== null && awarded > 0 ? { credit: awarded } : {}),
    message: `12ZX：${parts.join("；")}。`.slice(0, 2000),
  };
}

export function create12zxPlugin({ fetchImpl = globalThis.fetch, stateDir } = {}) {
  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[ZX.id] ??= {
        name: ZX.name, npm: ZX.npm, api: ZX.apiBase,
        models: modelRows(ZX.bootstrapModels.map((id) => ({ id })), { url: ZX.apiBase, npm: ZX.npm }),
      };
    },
    auth: {
      provider: ZX.id,
      methods: [{
        type: "api",
        label: "主站 Cookie 或 sk- 令牌（自动识别）",
        prompts: [
          { type: "password", key: "credential",
            message: "粘贴 www.12zx.net 登录 Cookie（含 __Secure-next-auth.session-token，自动签到+拉令牌）或 api.12zx.net 的 sk- 令牌（仅推理）",
            validate: (v) => (detectCredential(v).kind === "cookie" || detectCredential(v).kind === "apikey"
              ? undefined : "识别不了：请粘贴主站 Cookie 或 sk- 令牌") },
        ],
        async authorize(inputs) {
          // Legacy dual-field inputs stay supported.
          let apiKey = String(inputs?.apiKey ?? "").trim();
          let cookie = authCookie(inputs?.cookie);
          if (!apiKey && !cookie) {
            const detected = detectCredential(inputs?.credential);
            if (detected.kind === "apikey") apiKey = detected.apiKey;
            else if (detected.kind === "cookie") cookie = detected.cookie;
            else return { type: "failed", error: "识别不了这份凭证：请粘贴主站 Cookie 或 sk- 令牌" };
          }
          if (!cookie) return { type: "success", key: apiKey, metadata: {} };
          const me = await requestJSON(fetchImpl, `${ZX.mainOrigin}/api/auth/user`, {
            headers: { cookie, referer: `${ZX.mainOrigin}/`, "user-agent": USER_AGENT },
          });
          if (!me.ok) return { type: "failed", error: "主站 Cookie 无效或已过期，请重新登录 www.12zx.net 后再填" };
          const profile = profileOf(me.payload);
          const username = String(profile.username ?? profile.name ?? profile.email ?? "").trim() || undefined;
          if (!apiKey) apiKey = await fetchApiToken(cookie, fetchImpl).catch(() => "");
          if (!apiKey) return { type: "failed",
            error: "Cookie 有效，但没能从 api.12zx.net 自动拉到令牌（面板接口未实测）。请改填 sk- 令牌，或先在 api 站创建一个令牌再重试" };
          return { type: "success", key: apiKey, accountId: username, metadata: { cookie, username } };
        },
      }],
      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth?.key) return {};
        return { baseURL: ZX.apiBase, apiKey: auth.key };
      },
      async usage(getAuth) {
        const auth = await getAuth();
        const cookie = authCookie(auth?.metadata?.cookie);
        if (!cookie) return { error: "当前只有 sk- 令牌；补填主站 Cookie 后可看算力并自动签到", windows: [] };
        const r = await requestJSON(fetchImpl, `${ZX.mainOrigin}/api/auth/user`, {
          headers: { cookie, referer: `${ZX.mainOrigin}/`, "user-agent": USER_AGENT },
        });
        if (!r.ok) return { error: "12ZX 登录已失效，请更新 Cookie", signIn: "expired", windows: [] };
        const profile = profileOf(r.payload);
        const points = num(profile.points);
        const level = num(profile.level);
        return {
          plan: level !== null ? `Lv.${level}` : "12ZX",
          windows: points !== null ? [{ name: "算力", balance: points, aside: false }] : [],
        };
      },
      async checkin(getAuth) {
        const auth = await getAuth();
        return zxCheckin({ cookie: auth?.metadata?.cookie, apiKey: auth?.key, fetchImpl, stateDir });
      },
    },
    provider: {
      id: ZX.id,
      async models(provider, { auth } = {}) {
        if (!auth?.key) return provider.models;
        const { ok, list, status } = await fetchModels(fetchImpl, ZX.apiBase, auth.key);
        if (status === 401 || status === 403)
          throw Object.assign(new Error("12ZX 拒绝了这份 API key，请重新登录"), { signIn: "expired" });
        if (!ok || !list?.length) return provider.models;
        return modelRows(list, { url: ZX.apiBase, npm: ZX.npm });
      },
    },
  };
}

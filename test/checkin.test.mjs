import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zxCheckin, classifyTasks, authCookie, detectCredential, fetchApiToken, fetchApiTokenResult, renewBalance, create12zxPlugin, parsePublicQuotaSummary, fetchPanelQuota, balanceExpiryText, balanceText, normalizeSwitch, pluginOptions, apiKeyExpiryText, createExpiryScheduler, shouldRenewBeforeExpiry } from "../src/12zx.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
});
const COOKIE = "__Secure-next-auth.session-token=test-token";

test("authCookie accepts full cookie, rejects sk- keys", () => {
  assert.equal(authCookie(COOKIE), COOKIE);
  assert.equal(authCookie("sk-abc123"), "");
  assert.equal(authCookie(""), "");
});

test("classifyTasks splits auto-safe and community tasks", () => {
  const info = classifyTasks({ tasks: [
    { name: "首次登录", done: true },
    { name: "AI分站成功文本生成", done: false },
    { name: "每日签到", done: false },
    { name: "发布帖子", done: false },
    { name: "回复帖子", progress: 1, target: 2 },
  ]});
  assert.equal(info.aiPending, true);
  assert.equal(info.manualRemaining, 2);
});

test("12ZX checkin: sign-in, AI task, exchange all points", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "gongyi-"));
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url), method = init.method ?? "GET";
    calls.push(`${method} ${u}`);
    if (u.endsWith("/api/auth/user")) return json({ user: { id: "u1", points: 10, level: 1 } });
    if (u.includes("/growth/tasks")) return json({ tasks: [
      { name: "首次登录", done: true },
      { name: "AI分站成功文本生成", done: false },
      { name: "每日签到", done: false },
      { name: "发布帖子", done: false },
      { name: "回复帖子", done: false },
    ]});
    if (u.endsWith("/api/users/u1")) return json({ id: "u1", points: 56, level: 1, last_checkin_date: null });
    if (u.endsWith("/api/users/me/checkin")) return json({ success: true, data: { awarded_points: 46 } });
    if (u.endsWith("/v1/responses")) return json({ id: "resp_1", output: [] });
    if (u.includes("/api/user/exchange") && method === "GET")
      return json({ account: { userId: "u1", level: 1 }, orders: [],
        offers: [{ id: "public-ai", linked: true, maxPoints: 56, rate: 10, remainingToday: 3 }] });
    if (u.endsWith("/api/user/exchange") && method === "POST") {
      const body = JSON.parse(init.body);
      assert.equal(body.points, 56);
      assert.equal(body.units, 560);
      assert.ok(body.requestId);
      return json({ data: { ...body, status: "applied" } });
    }
    return json({ error: "not found" }, 404);
  };
  const result = await zxCheckin({ cookie: COOKIE, apiKey: "sk-test", fetchImpl, stateDir });
  assert.equal(result.outcome, "claimed");
  assert.equal(result.credit, 46);
  assert.match(result.message, /已兑换 56 算力 → 560 AI 代币/);
  assert.match(result.message, /AI 生成任务已完成/);
  assert.match(result.message, /还差 2 项/);
  assert.ok(calls.some((c) => c.includes("POST https://api.12zx.net/v1/responses")));
});

test("12ZX checkin: already signed in, no points to exchange", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "gongyi-"));
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith("/api/auth/user"))
      return json({ user: { id: "u1", points: 0, level: 1, checked_in_today: true, last_checkin_date: today } });
    if (u.includes("/api/user/exchange"))
      return json({ account: { userId: "u1", level: 1 }, orders: [],
        offers: [{ id: "public-ai", linked: true, maxPoints: 0, rate: 10 }] });
    return json({}, 404);
  };
  const result = await zxCheckin({ cookie: COOKIE, apiKey: "sk-test", fetchImpl, stateDir });
  assert.equal(result.outcome, "done");
  assert.match(result.message, /已经签到过/);
});

test("12ZX checkin: expired cookie fails cleanly", async () => {
  const result = await zxCheckin({
    cookie: COOKIE, apiKey: "sk-test",
    fetchImpl: async () => json({ error: "unauthorized" }, 401),
    stateDir: await mkdtemp(join(tmpdir(), "gongyi-")),
  });
  assert.equal(result.outcome, "failed");
  assert.match(result.message, /登录已失效/);
});


test("detectCredential identifies sk-, cookie, panel token", () => {
  assert.deepEqual(detectCredential("sk-abc123"), { kind: "apikey", apiKey: "sk-abc123" });
  assert.equal(detectCredential(COOKIE).kind, "cookie");
  assert.equal(detectCredential(`${COOKIE}; other=1`).kind, "cookie");
  const bareJwe = "a".repeat(30) + "." + "b".repeat(30) + "." + "c".repeat(30) + "." + "d".repeat(10);
  const bare = detectCredential(bareJwe);
  assert.equal(bare.kind, "cookie");
  assert.ok(bare.cookie.startsWith("__Secure-next-auth.session-token="));
  assert.deepEqual(detectCredential("pat_abc123def456"), { kind: "panel", panelToken: "pat_abc123def456" });
  assert.equal(detectCredential("").kind, "empty");
  assert.equal(detectCredential("{json}").kind, "unknown");
  assert.equal(detectCredential("short").kind, "unknown");
});

test("fetchApiToken: bare key gets sk- prefix, status/expiry filtered", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith("/api/token?p=0")) return json({ success: true, data: [
      { id: 1, key: "disabledkey", status: 0, expired_time: -1 },
      { id: 2, key: "expiredkey", status: 1, expired_time: nowSec - 60 },
      { id: 3, key: "barekey123", status: 1, expired_time: -1 },
    ]});
    return json({}, 404);
  };
  assert.equal(await fetchApiToken("webtoken123456", fetchImpl), "sk-barekey123");
  assert.equal(await fetchApiToken("sk-direct", fetchImpl), "");

  const prefixed = async () => json({ success: true, data: [
    { id: 1, key: "sk-already", status: 1, expired_time: nowSec + 3600 },
  ]});
  assert.equal(await fetchApiToken("webtoken123456", prefixed), "sk-already");
});

test("fetchApiTokenResult distinguishes invalid vs no usable token", async () => {
  const noToken = async (url) => String(url).endsWith("/api/token?p=0")
    ? json({ success: true, data: [{ id: 1, key: "offkey", status: 2, expired_time: -1 }] })
    : json({}, 404);
  assert.deepEqual(await fetchApiTokenResult("webtoken123456", noToken),
    { apiKey: "", errorKind: "no-token", detail: "自动新建失败：HTTP 404" });

  const invalid = async () => json({ success: false, message: "unauthorized" }, 401);
  assert.deepEqual(await fetchApiTokenResult("badtoken123456", invalid),
    { apiKey: "", errorKind: "invalid" });
});

test("fetchApiToken auto-creates a token when all panel tokens expired", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const calls = [];
  let created = false;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push(`${init.method ?? "GET"} ${u.replace("https://api.12zx.net", "")}`);
    if (u.endsWith("/api/token") && init.method === "POST") {
      assert.deepEqual(JSON.parse(init.body), { name: "magpie-12zx", unlimited_quota: true });
      created = true;
      return json({ success: true, data: { id: 7 } });
    }
    if (u.endsWith("/api/token?p=0")) return json({ success: true, data: created
      ? [{ id: 7, key: "freshkey42", status: 1, expired_time: nowSec + 86400 }]
      : [{ id: 1, key: "oldkey", status: 1, expired_time: nowSec - 60 }] });
    return json({}, 404);
  };
  assert.equal(await fetchApiToken("webtoken123456", fetchImpl), "sk-freshkey42");
  assert.deepEqual(calls, ["GET /api/token?p=0", "POST /api/token/1/renew", "POST /api/token", "GET /api/token?p=0"]);
});

test("fetchApiToken renews expired token before creating", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  let renewed = false;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/api/token/5/renew") && init.method === "POST") {
      renewed = true;
      return json({ success: true });
    }
    if (u.endsWith("/api/token") && init.method === "POST")
      throw new Error("should not create when renew works");
    if (u.endsWith("/api/token?p=0")) return json({ success: true, data: [
      { id: 5, name: "default", key: "defaultkey", status: 1,
        expired_time: renewed ? nowSec + 86400 : nowSec - 60 },
    ]});
    return json({}, 404);
  };
  const result = await fetchApiTokenResult("webtoken123456", fetchImpl);
  assert.equal(result.apiKey, "sk-defaultkey");
  assert.match(result.note, /已续期已有令牌 24 小时/);
});

test("fetchApiToken renew captcha falls back to auto-create with note", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  let created = false;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/renew") && init.method === "POST")
      return json({ success: false, message: "请完成人机验证" });
    if (u.endsWith("/api/token") && init.method === "POST") {
      created = true;
      return json({ success: true });
    }
    if (u.endsWith("/api/token?p=0")) return json({ success: true, data: created
      ? [{ id: 6, key: "newkey6", status: 1, expired_time: nowSec + 86400 }]
      : [{ id: 5, name: "default", key: "defaultkey", status: 1, expired_time: nowSec - 60 }] });
    return json({}, 404);
  };
  const result = await fetchApiTokenResult("webtoken123456", fetchImpl);
  assert.equal(result.apiKey, "sk-newkey6");
  assert.match(result.note, /续期需人机验证/);
  assert.match(result.note, /已自动新建令牌/);
});

test("fetchApiToken auto-create failure keeps no-token with server detail", async () => {
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/api/token") && init.method === "POST")
      return json({ success: false, message: "令牌数量已达上限" });
    if (u.endsWith("/api/token?p=0")) return json({ success: true, data: [] });
    return json({}, 404);
  };
  assert.deepEqual(await fetchApiTokenResult("webtoken123456", fetchImpl),
    { apiKey: "", errorKind: "no-token", detail: "自动新建失败：令牌数量已达上限" });
});

test("fetchApiToken auto-create reuses New-Api-User header", async () => {
  let created = false;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const h = new Headers(init.headers);
    if (u.endsWith("/api/user/self")) return json({ success: true, data: { id: 42 } });
    if (h.get("new-api-user") !== "42") return json({ success: false, message: "missing user" }, 401);
    if (u.endsWith("/api/token") && init.method === "POST") {
      created = true;
      return json({ success: true });
    }
    if (u.endsWith("/api/token?p=0")) return json({ success: true, data: created
      ? [{ id: 8, key: "userkey8", status: 1, expired_time: -1 }] : [] });
    return json({}, 404);
  };
  assert.equal(await fetchApiToken("webtoken123456", fetchImpl), "sk-userkey8");
});

test("fetchApiToken retries with New-Api-User after /api/user/self", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const h = new Headers(init.headers);
    calls.push(`${u} user=${h.get("new-api-user") ?? "-"}`);
    if (u.endsWith("/api/token?p=0")) {
      if (h.get("new-api-user") !== "42") return json({ success: false, message: "missing user" }, 401);
      return json({ success: true, data: [{ id: 9, user_id: 42, key: "panelkey99", status: 1, expired_time: -1 }] });
    }
    if (u.endsWith("/api/user/self")) {
      assert.equal(h.get("authorization"), "Bearer webtoken123456");
      return json({ success: true, data: { id: 42, username: "eran" } });
    }
    return json({}, 404);
  };
  assert.equal(await fetchApiToken("webtoken123456", fetchImpl), "sk-panelkey99");
  assert.deepEqual(calls.map((c) => c.split(" ")[0].replace("https://api.12zx.net", "")),
    ["/api/token?p=0", "/api/user/self", "/api/token?p=0"]);
});

test("authorize: panel token pulls sk-; sk- only succeeds; legacy dual works", async () => {
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/api/auth/user")) return json({ user: { id: "u1", username: "eran" } });
    if (u.endsWith("/api/token?p=0")) {
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer pat_test123456");
      return json({ success: true, data: [{ id: 1, key: "pulled", status: 1, expired_time: -1 }] });
    }
    return json({}, 404);
  };
  const plugin = create12zxPlugin({ fetchImpl });
  const authorize = plugin.auth.methods[0].authorize;
  const byPanel = await authorize({ credential: "pat_test123456" });
  assert.equal(byPanel.type, "success");
  assert.equal(byPanel.key, "sk-pulled");
  assert.equal(byPanel.metadata.panelToken, "pat_test123456");
  const byKey = await authorize({ credential: "sk-direct" });
  assert.equal(byKey.type, "success");
  assert.equal(byKey.key, "sk-direct");
  const legacy = await authorize({ apiKey: "sk-legacy", cookie: COOKIE });
  assert.equal(legacy.key, "sk-legacy");
  assert.equal(legacy.metadata.cookie, COOKIE);
});

test("authorize: cookie only explains it cannot pull tokens", async () => {
  const fetchImpl = async (url) => String(url).endsWith("/api/auth/user")
    ? json({ user: { id: "u1" } }) : json({}, 404);
  const plugin = create12zxPlugin({ fetchImpl });
  const result = await plugin.auth.methods[0].authorize({ credential: COOKIE });
  assert.equal(result.type, "failed");
  assert.match(result.error, /抓不了推理令牌/);
  assert.match(result.error, /网页登录令牌/);
});

test("authorize: invalid panel token gives clear error", async () => {
  const plugin = create12zxPlugin({ fetchImpl: async () => json({ error: "unauthorized" }, 401) });
  const result = await plugin.auth.methods[0].authorize({ credential: "pat_bad1234567" });
  assert.equal(result.type, "failed");
  assert.match(result.error, /网页登录令牌无效/);
});

test("authorize: valid panel token but no usable sk- token", async () => {
  const fetchImpl = async (url) => String(url).endsWith("/api/token?p=0")
    ? json({ success: true, data: [] }) : json({}, 404);
  const plugin = create12zxPlugin({ fetchImpl });
  const result = await plugin.auth.methods[0].authorize({ credential: "webtoken123456" });
  assert.equal(result.type, "failed");
  assert.match(result.error, /没有启用且未过期/);
  assert.match(result.error, /令牌管理/);
});

test("checkin with sk- only is ineligible with cookie hint", async () => {
  const result = await zxCheckin({ apiKey: "sk-test", fetchImpl: async () => json({}, 404) });
  assert.equal(result.outcome, "ineligible");
  assert.match(result.message, /补填.*Cookie/);
});

test("renewBalance: real path, no Turnstile header, failure reports manual renew", async () => {
  const seen = [];
  const ok = await renewBalance("pat_test123456", async (url, init = {}) => {
    seen.push(String(url));
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), {});
    const h = new Headers(init.headers);
    assert.equal(h.get("authorization"), "Bearer pat_test123456");
    assert.equal(h.get("x-turnstile-token"), null);
    return json({ success: true });
  });
  assert.equal(ok.status, "ok");
  assert.match(ok.message, /已续期 24 小时/);
  assert.deepEqual(seen, ["https://api.12zx.net/api/user/self/public-quota/renew"]);

  const skipped = await renewBalance("", async () => { throw new Error("must not fetch"); });
  assert.equal(skipped.status, "skipped");
  assert.match(skipped.message, /已跳过/);

  const captcha = await renewBalance("pat_test123456",
    async () => json({ success: false, message: "turnstile verification failed" }, 400));
  assert.equal(captcha.status, "failed");
  assert.match(captcha.message, /Turnstile 人机验证/);
  assert.match(captcha.message, /手动点「公益余额续期 24 小时」/);

  const rejected = await renewBalance("pat_test123456", async () => json({}, 403));
  assert.equal(rejected.status, "failed");
  assert.match(rejected.message, /需 Turnstile 人机验证.*手动/);
});

test("checkin renews balance at the end; renewal failure keeps outcome", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "gongyi-"));
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const base = async (url) => {
    const u = String(url);
    if (u.endsWith("/api/auth/user"))
      return json({ user: { id: "u1", points: 0, level: 1, checked_in_today: true, last_checkin_date: today } });
    if (u.includes("/api/user/exchange"))
      return json({ account: { userId: "u1", level: 1 }, orders: [],
        offers: [{ id: "public-ai", linked: true, maxPoints: 0, rate: 10 }] });
    return json({}, 404);
  };
  const renewed = await zxCheckin({ cookie: COOKIE, apiKey: "sk-test", panelToken: "pat_test123456", options: { "自动续期余额": true },
    stateDir, fetchImpl: async (url, init) => String(url).includes("/renew") ? json({ success: true }) : base(url, init) });
  assert.equal(renewed.outcome, "done");
  assert.match(renewed.message, /公益余额已续期 24 小时/);

  const noToken = await zxCheckin({ cookie: COOKIE, apiKey: "sk-test", stateDir, fetchImpl: base });
  assert.equal(noToken.outcome, "done");
  assert.match(noToken.message, /自动续期余额已关闭/);
});

test("authorize: two fields - panel token + optional cookie merge", async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith("/api/auth/user")) return json({ user: { id: "u1", username: "eran" } });
    if (u.endsWith("/api/token?p=0"))
      return json({ success: true, data: [{ id: 1, key: "pulled", status: 1, expired_time: -1 }] });
    return json({}, 404);
  };
  const plugin = create12zxPlugin({ fetchImpl });
  const method = plugin.auth.methods[0];
  assert.deepEqual(method.prompts.map((p) => p.key), ["credential", "cookie"]);
  assert.equal(method.prompts[1].validate(""), undefined);
  assert.equal(method.prompts[1].validate("barevalue"), undefined);
  assert.match(method.prompts[1].validate("sk-nope"), /Cookie/);
  // bare session-token value in optional field, panel token kept
  const both = await method.authorize({ credential: "pat_test123456", cookie: "barevalue" });
  assert.equal(both.type, "success");
  assert.equal(both.key, "sk-pulled");
  assert.equal(both.metadata.panelToken, "pat_test123456");
  assert.equal(both.metadata.cookie, "__Secure-next-auth.session-token=barevalue");
  assert.equal(both.accountId, "eran");
  // sk- + cookie
  const skCookie = await method.authorize({ credential: "sk-direct", cookie: COOKIE });
  assert.equal(skCookie.key, "sk-direct");
  assert.equal(skCookie.metadata.cookie, COOKIE);
  // empty optional field unchanged
  const panelOnly = await method.authorize({ credential: "pat_test123456", cookie: "" });
  assert.equal(panelOnly.type, "success");
  assert.equal(panelOnly.metadata.cookie, undefined);
});

test("authorize: invalid optional cookie fails with hint", async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith("/api/token?p=0"))
      return json({ success: true, data: [{ id: 1, key: "pulled", status: 1, expired_time: -1 }] });
    return json({ error: "unauthorized" }, 401);
  };
  const plugin = create12zxPlugin({ fetchImpl });
  const result = await plugin.auth.methods[0].authorize({ credential: "pat_test123456", cookie: COOKIE });
  assert.equal(result.type, "failed");
  assert.match(result.error, /主站 Cookie 无效/);
});

test("usage: panel quota converts to USD and shows points", async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith("/api/token?p=0")) return json({ success: true, data: [{ id: 1, key: "current", status: 1, expired_time: -1 }] });
    if (u.endsWith("/api/user/self")) return json({ success: true, data: { id: 42, username: "eran", quota: 560351647, used_quota: 500000, quota_expires_at: Math.floor(Date.now()/1000)+23*3600 } });
    if (u.endsWith("/api/auth/user")) return json({ user: { id: "u1", username: "eran", points: 46, level: 2 } });
    return json({}, 404);
  };
  const plugin = create12zxPlugin({ fetchImpl, options: { "自动更新APIkey": true } });
  const auth = { key: "sk-current", metadata: { panelToken: "webtoken123456", cookie: COOKIE } };
  const usage = await plugin.auth.usage(async () => auth);
  assert.match(usage.balance, /^\$1120\.70 · .*小时后到期（.*）$/);
  assert.deepEqual(usage.windows[0], { name: "算力", balance: 46, aside: true });
  assert.equal(usage.windows[1].display, "API key 永不过期");
});

test("usage: cookie-only fallback and explicit failures", async () => {
  const cookiePlugin = create12zxPlugin({ fetchImpl: async () => json({ user: { points: 12, level: 1 } }) });
  const cookieUsage = await cookiePlugin.auth.usage(async () => ({ key: "sk-x", metadata: { cookie: COOKIE } }));
  assert.deepEqual(cookieUsage.windows, [{ name: "算力", balance: 12, aside: true },
    { name: "API key", aside: true, display: "API key 到期时间未知" }]);

  const failPlugin = create12zxPlugin({ fetchImpl: async () => json({ success: false, message: "bad" }, 401) });
  const failed = await failPlugin.auth.usage(async () => ({ key: "sk-x", metadata: { panelToken: "webtoken123456" } }));
  assert.match(failed.error, /网页登录令牌无效/);
  assert.equal(failed.signIn, "expired");
});

test("options: auto balance/key/renew switches off do not refresh", async () => {
  let calls = 0;
  const plugin = create12zxPlugin({
    fetchImpl: async () => { calls++; return json({}, 404); },
    options: { "自动更新余额": false, "自动更新APIkey": false, "自动续期余额": false },
  });
  const usage = await plugin.auth.usage(async () => ({ key: "sk-x", metadata: { panelToken: "webtoken123456", cookie: COOKIE } }));
  assert.match(usage.error, /自动更新余额已关闭/);
  assert.equal(calls, 0);

  const stateDir = await mkdtemp(join(tmpdir(), "gongyi-"));
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const seen = [];
  const result = await zxCheckin({
    cookie: COOKIE, apiKey: "sk-x", panelToken: "webtoken123456", stateDir,
    options: { "自动更新余额": false, "自动更新APIkey": false, "自动续期余额": false },
    fetchImpl: async (url) => {
      const u = String(url); seen.push(u);
      if (u.endsWith("/api/auth/user")) return json({ user: { id: "u1", points: 0, checked_in_today: true, last_checkin_date: today } });
      if (u.includes("/api/user/exchange")) return json({ account: { userId: "u1", level: 1 }, orders: [], offers: [{ id: "public-ai", linked: true, maxPoints: 0, rate: 10 }] });
      return json({}, 404);
    },
  });
  assert.match(result.message, /自动续期余额已关闭/);
  assert.ok(!seen.some((u) => u.includes("api.12zx.net")));
});

test("usage: expired key auto-refreshes and saves replacement", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const saved = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/api/token?p=0")) return json({ success: true, data: [{ id: 2, key: "fresh", status: 1, expired_time: nowSec + 3600 }] });
    if (u.endsWith("/api/user/self")) return json({ success: true, data: { quota: 500000, used_quota: 0 } });
    return json({}, 404);
  };
  const plugin = create12zxPlugin({ fetchImpl, options: { "自动更新APIkey": true }, client: { auth: { set: async (x) => saved.push(x) } } });
  const auth = { type: "api", key: "sk-old", metadata: { panelToken: "webtoken123456", cookie: COOKIE } };
  const usage = await plugin.auth.usage(async () => auth);
  assert.equal(auth.key, "sk-fresh");
  assert.equal(saved[0].body.key, "sk-fresh");
  assert.equal(saved[0].body.metadata.panelToken, "webtoken123456");
  assert.equal(usage.signIn, "renewed");
});

test("renewBalance reports nearest expiry when returned", async () => {
  const result = await renewBalance("webtoken123456", async () =>
    json({ success: true, data: { batches: [{ expires_at: 1766534400 }] } }));
  assert.equal(result.status, "ok");
  assert.match(result.message, /最近一批额度 .*到期/);
  assert.ok(result.expiresAt);
});

test("parsePublicQuotaSummary: tolerant balance/quota/expiry fields", () => {
  const usd = parsePublicQuotaSummary({ success: true, data: {
    available_balance: 1170.7, used_balance: 149.3,
    nearest_expire_at: 1766534400, batches: [{ balance: 5, expires_at: 1766534400 }],
  }});
  assert.equal(usd.balanceUsd, 1170.7);
  assert.equal(usd.usedUsd, 149.3);
  assert.match(usd.expiresAt, /2025|2026/);
  assert.equal(usd.source, "summary");

  const quotaUnits = parsePublicQuotaSummary({ data: { summary: { remaining_quota: 560351647, used_quota: 500000, expires_in: 3600 } } });
  assert.ok(Math.abs(quotaUnits.balanceUsd - 1120.703294) < 1e-9);
  assert.equal(quotaUnits.usedUsd, 1);
  assert.ok(quotaUnits.expiresAt);

  assert.equal(parsePublicQuotaSummary({ data: { foo: 1 } }), null);
  assert.equal(parsePublicQuotaSummary(null), null);
});

test("fetchPanelQuota prefers summary, supplements used from /self, falls back", async () => {
  const calls = [];
  const summaryFirst = await fetchPanelQuota("webtoken123456", async (url) => {
    calls.push(String(url).replace("https://api.12zx.net", ""));
    if (String(url).endsWith("/api/user/self/public-quota/summary"))
      return json({ success: true, data: { balance: 42.5, nearest_expire_at: 1766534400 } });
    if (String(url).endsWith("/api/user/self"))
      return json({ success: true, data: { quota: 21250000, used_quota: 74650000, username: "eran" } });
    throw new Error("unexpected path");
  });
  assert.equal(summaryFirst.quota.balanceUsd, 42.5);
  assert.equal(summaryFirst.quota.usedUsd, 149.3);
  assert.equal(summaryFirst.quota.usedQuota, 74650000);
  assert.equal(summaryFirst.quota.username, "eran");
  assert.deepEqual(calls, ["/api/user/self/public-quota/summary", "/api/user/self"]);

  // /self supplement failing must not hide the summary balance.
  const selfDown = await fetchPanelQuota("webtoken123456", async (url) => {
    if (String(url).endsWith("/public-quota/summary"))
      return json({ success: true, data: { balance: 42.5, nearest_expire_at: 1766534400 } });
    return json({}, 500);
  });
  assert.equal(selfDown.quota.balanceUsd, 42.5);
  assert.equal(selfDown.quota.usedUsd, null);

  const fallback = await fetchPanelQuota("webtoken123456", async (url) => {
    const u = String(url);
    if (u.endsWith("/public-quota/summary")) return json({}, 404);
    if (u.endsWith("/api/user/self")) return json({ success: true, data: { quota: 500000, used_quota: 0 } });
    return json({}, 404);
  });
  assert.equal(fallback.quota.balanceUsd, 1);

  const unparseable = await fetchPanelQuota("webtoken123456", async (url) =>
    String(url).endsWith("/public-quota/summary")
      ? json({ success: true, data: { hello: "world" } })
      : json({ success: true, data: { quota: 1000000 } }));
  assert.equal(unparseable.quota.balanceUsd, 2);
});

test("expiry text: balance and api key hours + concrete time, unknown fallback", () => {
  const now = Date.parse("2026-12-22T19:00:00+08:00");
  assert.match(balanceExpiryText(1170.7, now + 23.5*3600_000, now),
    /公益余额 \$1170\.70，23\.5 小时后到期（2026\/12\/23 18:30:00）/);
  assert.match(apiKeyExpiryText(now + 12*3600_000, now),
    /API key 剩余 12 小时后到期（2026\/12\/23 07:00:00）/);
  assert.equal(balanceExpiryText(10, null, now), "公益余额 $10.00，到期时间未知");
  assert.equal(apiKeyExpiryText(null, now), "API key 到期时间未知");
  assert.equal(apiKeyExpiryText(-1, now), "API key 永不过期");
});

test("checkin message names balance and api key expiry", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "gongyi-"));
  const today = new Date(Date.now() + 8*3600_000).toISOString().slice(0,10);
  const exp = Math.floor(Date.now()/1000) + 20*3600;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith("/api/token?p=0")) return json({ success:true, data:[{ id:1, key:"current", status:1, expired_time: exp }] });
    if (u.endsWith("/public-quota/summary")) return json({ success:true, data:{ balance: 1170.7, nearest_expire_at: exp } });
    if (u.endsWith("/api/auth/user")) return json({ user:{ id:"u1", points:0, checked_in_today:true, last_checkin_date: today } });
    if (u.includes("/api/user/exchange")) return json({ account:{ userId:"u1", level:1 }, orders:[], offers:[{ id:"public-ai", linked:true, maxPoints:0, rate:10 }] });
    return json({}, 404);
  };
  const r = await zxCheckin({ cookie: COOKIE, apiKey:"sk-current", panelToken:"webtoken123456", stateDir, fetchImpl, options: { "自动更新APIkey": true } });
  assert.match(r.message, /公益余额 \$1170\.70，.*小时后到期（.*）/);
  assert.match(r.message, /API key 剩余 .*小时后到期（.*）/);
});

test("expiry scheduler: idempotent start, dispose clears, threshold logic", async () => {
  const now = Date.parse("2026-12-22T19:00:00+08:00");
  assert.equal(shouldRenewBeforeExpiry(now + 30*60_000, now), true);
  assert.equal(shouldRenewBeforeExpiry(now + 2*3600_000, now), false);
  assert.equal(shouldRenewBeforeExpiry(null, now), false);
  assert.equal(shouldRenewBeforeExpiry(-1, now), false);
  let cb, cleared = 0, ticks = 0;
  const sched = createExpiryScheduler({
    check: async () => { ticks++; return { ok: true, message: "checked" }; },
    intervalMs: 600_000,
    setIntervalImpl: (fn, ms) => { assert.equal(ms, 600_000); cb = fn; return { unref() {} }; },
    clearIntervalImpl: () => { cleared++; },
    log: { info() {}, warn() {} },
  });
  assert.equal(sched.start(), true);
  assert.equal(sched.start(), false); // 防重复
  cb(); await new Promise((r) => setTimeout(r, 10));
  assert.equal(ticks, 1);
  sched.dispose();
  assert.equal(cleared, 1);
  assert.equal(sched.running, false);
});

test("expiry watcher: key <1h auto-creates, balance <1h renew attempt logs Turnstile", async () => {
  const now = Date.now();
  const exp = Math.floor(now/1000) + 30*60;
  let created = false; const logs = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/api/token") && init.method === "POST") { created = true; return json({ success: true }); }
    if (u.includes("/renew") && init.method === "POST")
      return json({ success: false, message: "turnstile verification failed" }, 400);
    if (u.endsWith("/api/token?p=0")) return json({ success: true, data: [
      { id: 1, key: created ? "newkey" : "oldkey", status: 1, expired_time: created ? exp + 86400 : exp }] });
    if (u.endsWith("/public-quota/summary"))
      return json({ success: true, data: { balance: 100, nearest_expire_at: exp } });
    return json({}, 404);
  };
  const plugin = create12zxPlugin({ fetchImpl, now: () => now, options: { "自动更新APIkey": true, "自动续期余额": true },
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    scheduler: { setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {} } });
  const auth = { type: "api", key: "sk-oldkey", metadata: { panelToken: "webtoken123456" } };
  await plugin.auth.loader(async () => auth); // starts watcher
  const result = await plugin._expiryScheduler.tick();
  assert.equal(created, true);
  assert.equal(auth.key, "sk-newkey");
  assert.match(result.message, /公益余额 \$100\.00，0\.5 小时后到期/);
  assert.match(result.message, /Turnstile 人机验证.*手动点「公益余额续期 24 小时」/);
  assert.ok(logs.some((m) => /Turnstile/.test(m)));
  plugin.dispose();
});

test("parsePublicQuotaSummary: verified balance/nearest_expiry_at/expiring_quota_24h", () => {
  const expSec = Math.floor(Date.now() / 1000) + 20 * 3600;
  const q = parsePublicQuotaSummary({ success: true, data: { balance: 1163.5, nearest_expiry_at: expSec, expiring_quota_24h: 1163.5 } });
  assert.equal(q.balanceUsd, 1163.5);
  assert.equal(q.expiresAtMs, expSec * 1000);
  assert.equal(q.expiring24hUsd, 1163.5);
  assert.match(balanceExpiryText(q.balanceUsd, q.expiresAtMs, Date.now(), q.expiring24hUsd), /公益余额 \$1163\.50，.*小时后到期.*24 小时内到期 \$1163\.50/);
});

test("parsePublicQuotaSummary: raw quota-unit balance converts to USD", () => {
  // Real payload shape 2026-12-22: balance 581392780 is quota units,
  // displayed as $581392780.00 before the fix; real value ~$1162.79.
  const expSec = Math.floor(Date.now() / 1000) + 20 * 3600;
  const q = parsePublicQuotaSummary({ success: true, data: {
    balance: 581392780, nearest_expiry_at: expSec, expiring_quota_24h: 581392780 } });
  assert.ok(Math.abs(q.balanceUsd - 1162.78556) < 1e-9);
  assert.equal(q.balanceUsd.toFixed(2), "1162.79");
  assert.ok(Math.abs(q.expiring24hUsd - 1162.78556) < 1e-9);
  assert.equal(q.quota, 581392780);
  assert.match(balanceExpiryText(q.balanceUsd, q.expiresAtMs, Date.now(), q.expiring24hUsd),
    /公益余额 \$1162\.79，.*小时后到期.*24 小时内到期 \$1162\.79/);

  // Small values stay dollars (no double conversion); nested summary
  // layer with quota-unit balance converts via the tolerant path.
  const small = parsePublicQuotaSummary({ success: true, data: { balance: 42.5, expiring_quota_24h: 10 } });
  assert.equal(small.balanceUsd, 42.5);
  assert.equal(small.expiring24hUsd, 10);
  const nested = parsePublicQuotaSummary({ success: true,
    data: { summary: { balance: 581392780, nearest_expiry_at: expSec } } });
  assert.equal(nested.balanceUsd.toFixed(2), "1162.79");
});

test("auth.options declares switch defaults; magpieOption overrides", async () => {
  const plugin = create12zxPlugin({ fetchImpl: async () => { throw new Error("no net"); } });
  assert.deepEqual(plugin.auth.options.map((o) => [o.key, o.default]),
    [["auto_update_balance", true], ["auto_update_api_key", false], ["auto_renew_balance", false], ["auto_retry_429", false]]);
  const off = create12zxPlugin({ magpieOption: (id, key) => key === "auto_update_balance" ? false : undefined,
    fetchImpl: async () => { throw new Error("no net"); } });
  const usage = await off.auth.usage(async () => ({ key: "sk-x", metadata: {} }));
  assert.match(usage.error, /自动更新余额已关闭/);
});

test("balanceText carries expiry for host main window; unknown explicit", () => {
  const now = Date.parse("2026-12-22T20:06:00+08:00");
  assert.equal(balanceText(1163.5, now + 21.6*3600_000, now),
    "$1163.50 · 21.6 小时后到期（2026/12/23 17:42:00）");
  assert.equal(balanceText(1163.5, null, now), "$1163.50 · 到期时间未知");
  assert.equal(balanceText(1163.5, now + 21.6*3600_000, now, 149.3),
    "$1163.50 · 已用 $149.30 · 21.6 小时后到期（2026/12/23 17:42:00）");
  assert.equal(balanceText(1163.5, null, now, null), "$1163.50 · 到期时间未知");
});

test("parsePublicQuotaSummary: nested summary layer and tolerant expiry scan", () => {
  const now = Date.now();
  const expSec = Math.floor(now / 1000) + 20 * 3600;
  const nested = parsePublicQuotaSummary({ success: true,
    data: { summary: { balance: 88.25, nearest_expiry_at: expSec, expiring_quota_24h: 10 } } });
  assert.equal(nested.balanceUsd, 88.25);
  assert.equal(nested.expiresAtMs, expSec * 1000);

  // No verified fields: batch list with mixed expiry key names,
  // nearest future wins; past batch ignored.
  const scanned = parsePublicQuotaSummary({ success: true, data: {
    public_balance: 50,
    batches: [
      { amount: 10, expire_at: Math.floor(now / 1000) - 3600 },
      { amount: 20, expires_at: expSec + 7200 },
      { amount: 20, expiry_time: new Date(expSec * 1000).toISOString() },
    ],
  } });
  assert.equal(scanned.balanceUsd, 50);
  assert.equal(scanned.expiresAtMs, expSec * 1000);

  const countdown = parsePublicQuotaSummary({ success: true,
    data: { balance: 5, expires_in: 3600 } });
  assert.ok(Math.abs(countdown.expiresAtMs - (now + 3600_000)) < 5000);
});

test("usage balanceText includes balance expiry, display retained", async () => {
  const now = Date.parse("2026-12-22T20:06:00+08:00");
  const expSec = Math.floor(now / 1000) + Math.round(21.6 * 3600);
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith("/api/token?p=0"))
      return json({ success: true, data: [{ id: 1, key: "current", status: 1, expired_time: expSec }] });
    if (u.endsWith("/public-quota/summary"))
      return json({ success: true, data: { balance: 1163.5, nearest_expiry_at: expSec, expiring_quota_24h: 1163.5 } });
    if (u.endsWith("/api/user/self"))
      return json({ success: true, data: { quota: 581750000, used_quota: 74650000, username: "eran" } });
    return json({}, 404);
  };
  const plugin = create12zxPlugin({ fetchImpl, now: () => now, options: { "自动更新APIkey": true, "自动续期余额": true },
    scheduler: { setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {} } });
  const usage = await plugin.auth.usage(async () =>
    ({ type: "api", key: "sk-current", metadata: { panelToken: "webtoken123456" } }));
  assert.equal(usage.balance, "$1163.50 · 已用 $149.30 · 21.6 小时后到期（2026/12/23 17:42:00）");
  assert.equal(usage.windows.find((w) => w.name === "公益余额"), undefined);
  assert.equal(usage.windows.find((w) => w.name === "24 小时内到期")?.display, "$1163.50");
  plugin.dispose();
});

test("switch values: only explicit off counts as off", async () => {
  for (const v of [undefined, null, "true", true, 1, "on", "开启", {}, { value: true }, "junk"])
    assert.notEqual(normalizeSwitch(v), false, String(v));
  for (const v of [false, 0, "false", "off", "0", "关闭", { value: false }])
    assert.equal(normalizeSwitch(v), false, String(v));
  assert.equal(pluginOptions({}).autoUpdateBalance, true);
  assert.equal(pluginOptions({ "自动更新余额": "false" }).autoUpdateBalance, false);
  assert.equal(pluginOptions({ "自动更新APIkey": undefined }).autoUpdateApiKey, false);
  assert.equal(pluginOptions({}).autoRenewBalance, false);
  // Host returns undefined/'true' while UI shows on: usage must not say closed.
  for (const v of [undefined, "true", true, { value: true }]) {
    const plugin = create12zxPlugin({ magpieOption: () => v,
      fetchImpl: async () => { throw new Error("no net"); } });
    const usage = await plugin.auth.usage(async () => ({ key: "sk-x", metadata: {} }));
    assert.doesNotMatch(usage.error ?? "", /自动更新余额已关闭/);
  }
  for (const v of [false, "false", "off", 0]) {
    const plugin = create12zxPlugin({ magpieOption: (id, key) => key === "auto_update_balance" ? v : undefined,
      fetchImpl: async () => { throw new Error("no net"); } });
    const usage = await plugin.auth.usage(async () => ({ key: "sk-x", metadata: {} }));
    assert.match(usage.error, /自动更新余额已关闭/);
  }
  // Value arrives after plugin creation (host loads saved switches late).
  let late;
  const plugin = create12zxPlugin({ magpieOption: () => late,
    fetchImpl: async () => { throw new Error("no net"); } });
  late = "true";
  const usage = await plugin.auth.usage(async () => ({ key: "sk-x", metadata: {} }));
  assert.doesNotMatch(usage.error ?? "", /自动更新余额已关闭/);
});

import { requestJSON } from "../src/util.mjs";

const connFail = (code) => Object.assign(new TypeError("fetch failed"),
  { cause: Object.assign(new Error(`connect ${code}`), { code }) });

test("requestJSON retries connection failures and succeeds", async () => {
  let calls = 0; const delays = [];
  const fetchImpl = async () => {
    calls++;
    if (calls < 3) throw connFail("ECONNRESET");
    return json({ success: true, data: [] });
  };
  const r = await requestJSON(fetchImpl, "https://api.12zx.net/api/token?p=0",
    { sleepImpl: async (ms) => delays.push(ms) });
  assert.equal(r.ok, true);
  assert.equal(calls, 3);
  assert.equal(r.attempts, 3);
  assert.deepEqual(delays, [1000, 3000]);
});

test("requestJSON exhausted retries report cause code and attempts", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw connFail("ETIMEDOUT"); };
  const r = await requestJSON(fetchImpl, "https://api.12zx.net/api/user/self",
    { sleepImpl: async () => {} });
  assert.equal(r.status, 0);
  assert.equal(calls, 3);
  assert.equal(r.error.code, "ETIMEDOUT");
  assert.equal(r.error.attempts, 3);
  // POST is not replayed by default (may already be processed).
  calls = 0;
  const post = await requestJSON(fetchImpl, "https://api.12zx.net/api/token",
    { method: "POST", body: {}, sleepImpl: async () => {} });
  assert.equal(calls, 1);
  assert.equal(post.error.attempts, 1);
  // HTTP errors are returned, not retried.
  calls = 0;
  const http = await requestJSON(async () => { calls++; return json({}, 503); },
    "https://api.12zx.net/api/user/self", { sleepImpl: async () => {} });
  assert.equal(calls, 1);
  assert.equal(http.status, 503);
});

test("fetchApiTokenResult unreachable carries connection detail", async () => {
  const fetchImpl = async () => { throw connFail("ECONNRESET"); };
  const r = await fetchApiTokenResult("webtoken123456", fetchImpl);
  assert.equal(r.errorKind, "unreachable");
  assert.match(r.detail, /ECONNRESET/);
  assert.match(r.detail, /已尝试 3 次/);
});

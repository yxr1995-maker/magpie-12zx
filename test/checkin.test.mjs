import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zxCheckin, classifyTasks, authCookie, detectCredential, fetchApiToken, create12zxPlugin } from "../src/12zx.mjs";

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


test("detectCredential identifies cookie vs sk- token", () => {
  assert.deepEqual(detectCredential("sk-abc123"), { kind: "apikey", apiKey: "sk-abc123" });
  assert.equal(detectCredential(COOKIE).kind, "cookie");
  assert.equal(detectCredential(`${COOKIE}; other=1`).kind, "cookie");
  assert.equal(detectCredential("").kind, "empty");
  assert.equal(detectCredential("{json}").kind, "unknown");
});

test("fetchApiToken picks first enabled token, falls through 404", async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith("/api/v1/keys")) return json({}, 404);
    if (u.endsWith("/api/token")) return json({ data: [
      { key: "sk-disabled", status: 0 },
      { key: "sk-enabled", status: 1 },
    ]});
    return json({}, 404);
  };
  assert.equal(await fetchApiToken(COOKIE, fetchImpl), "sk-enabled");
  assert.equal(await fetchApiToken(COOKIE, async () => json({}, 404)), "");
});

test("authorize: cookie only auto-pulls token; sk- only succeeds; legacy dual works", async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith("/api/auth/user")) return json({ user: { id: "u1", username: "eran" } });
    if (u.endsWith("/api/v1/keys")) return json({ data: { items: [{ token: "sk-pulled", enabled: true }] } });
    return json({}, 404);
  };
  const plugin = create12zxPlugin({ fetchImpl });
  const authorize = plugin.auth.methods[0].authorize;
  const byCookie = await authorize({ credential: COOKIE });
  assert.equal(byCookie.type, "success");
  assert.equal(byCookie.key, "sk-pulled");
  assert.equal(byCookie.metadata.cookie, COOKIE);
  const byKey = await authorize({ credential: "sk-direct" });
  assert.equal(byKey.type, "success");
  assert.equal(byKey.key, "sk-direct");
  const legacy = await authorize({ apiKey: "sk-legacy", cookie: COOKIE });
  assert.equal(legacy.key, "sk-legacy");
});

test("authorize: cookie valid but token pull fails gives clear error", async () => {
  const fetchImpl = async (url) => String(url).endsWith("/api/auth/user")
    ? json({ user: { id: "u1" } }) : json({}, 404);
  const plugin = create12zxPlugin({ fetchImpl });
  const result = await plugin.auth.methods[0].authorize({ credential: COOKIE });
  assert.equal(result.type, "failed");
  assert.match(result.error, /没能.*自动拉到令牌/);
});

test("checkin with sk- only is ineligible with cookie hint", async () => {
  const result = await zxCheckin({ apiKey: "sk-test", fetchImpl: async () => json({}, 404) });
  assert.equal(result.outcome, "ineligible");
  assert.match(result.message, /补填.*Cookie/);
});

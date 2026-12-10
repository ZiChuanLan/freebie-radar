import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { Hono } from "hono";

/**
 * App 端第三方登录（LINUX DO / GitHub）的交接链路。
 *
 * 覆盖：v51 建表与重放；deep link 形状（App 解析的契约）；
 * 授权入口把 app 标记写进签名 Cookie（网页流程不受影响）；
 * 交接码换会话的一次性 / 过期 / 重放 / 并发；停用账号与关闭登录；
 * 以及「App 登录不构成管理权限」这条硬规则。
 *
 * 不走真实 OAuth：回调里那一步换 token 打的是 linux.do / github.com，
 * 离线测试没法覆盖，只能在真实站点上手工验一次（PR 里写明）。
 */

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "public";
delete process.env.LOGIN_REQUIRED;
process.env.LINUXDO_CLIENT_ID = "test-client";
process.env.LINUXDO_CLIENT_SECRET = "test-secret";
process.env.GITHUB_CLIENT_ID = "test-gh-client";
process.env.GITHUB_CLIENT_SECRET = "test-gh-secret";
process.env.ADMIN_TOKEN = "test-admin";
process.env.NODE_ENV = "test";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const auth = await import("../src/server/auth.ts");
const crypto = await import("../src/server/crypto.ts");
const security = await import("../src/server/security.ts");
const { registerApi } = await import("../src/server/routes.ts");

const app = new Hono();

before(() => {
  db.migrate();
  registerApi(app);
});
after(() => db.closeDb());

// 限流是进程内状态：每个用例开始前清零，避免「上一个用例没通过」把下一个打成 429
beforeEach(() => security.resetSecurityLimiterForTests());

let seq = 0;
const next = () => ++seq;

function setCookieFrom(res: Response, name = "radar_session"): string {
  const raw = res.headers.get("set-cookie") ?? "";
  const match = raw.match(new RegExp(`${name}=[^;]+`));
  assert.ok(match, `应下发 ${name} cookie`);
  return match[0];
}

function makeUser(options: { disabled?: boolean } = {}): number {
  const n = next();
  const now = new Date().toISOString();
  const res = db.run(
    "INSERT INTO users (linuxdo_id, username, rss_token, disabled, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?)",
    700_000 + n,
    `app-user-${n}`,
    `rss-app-${n}`,
    options.disabled ? 1 : 0,
    now,
    now,
  );
  return Number(res.lastInsertRowid);
}

function sessionCount(): number {
  return db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions")!.n;
}

async function exchange(code: unknown): Promise<Response> {
  return app.request("/api/auth/app/exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
}

/** 站点设置里「关闭登录」：exchange 也跟着 403，不能在维护模式里发会话 */
function setLoginEnabled(enabled: boolean): void {
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO settings (key, value, updated_at) VALUES ('access_control', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    JSON.stringify({ loginEnabled: enabled }),
    now,
  );
}

/* ------------------------------------------------------------------ *
 * 迁移
 * ------------------------------------------------------------------ */

test("v51 迁移建出 app_auth_codes；回拨 user_version 重放幂等", () => {
  const table = db.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_auth_codes'",
  );
  assert.ok(table, "应有 app_auth_codes 表");
  const columns = db.all<{ name: string }>("PRAGMA table_info(app_auth_codes)").map((c) => c.name);
  for (const column of ["code_hash", "user_id", "created_at", "expires_at", "used_at"]) {
    assert.ok(columns.includes(column), `app_auth_codes 缺少列 ${column}，实际 ${columns.join(",")}`);
  }

  // 测试惯例：把 user_version 回拨后重放整条迁移链，新表必须能重复建
  db.run("PRAGMA user_version = 50");
  const version = db.migrate();
  assert.ok(version >= 51, `迁移应到 51，实际 ${version}`);
  assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
});

/* ------------------------------------------------------------------ *
 * deep link 契约
 * ------------------------------------------------------------------ */

test("deep link 形状：成功带 code/provider，失败带 error（App 按这个解析）", () => {
  assert.equal(
    auth.appAuthDeepLink({ code: "abc123", provider: "linuxdo" }),
    "radar://auth/callback?code=abc123&provider=linuxdo",
  );
  assert.equal(
    auth.appAuthDeepLink({ code: "abc123", provider: "github" }),
    "radar://auth/callback?code=abc123&provider=github",
  );
  assert.equal(auth.appAuthDeepLink({ error: "login-trust" }), "radar://auth/callback?error=login-trust");
  // 特殊字符不能把查询串拼坏
  const link = new URL(auth.appAuthDeepLink({ error: "login-state-mismatch" }));
  assert.equal(link.host, "auth");
  assert.equal(link.pathname, "/callback");
  assert.equal(link.searchParams.get("error"), "login-state-mismatch");
});

/* ------------------------------------------------------------------ *
 * 授权入口：App 标记只写进签名 Cookie
 * ------------------------------------------------------------------ */

function stateCookieOf(res: Response): { state: string; invite: string; app?: boolean } {
  const raw = setCookieFrom(res, "radar_oauth_state");
  const value = raw.slice("radar_oauth_state=".length);
  const payload = crypto.verifySignedToken<{ state: string; invite: string; app?: boolean }>(value);
  assert.ok(payload, "state cookie 必须是签名过的");
  return payload;
}

test("LINUX DO 授权入口：app=1 写进签名 Cookie，网页入口不带这个标记", async () => {
  const appFlow = await app.request("/api/auth/linuxdo/login?app=1");
  assert.equal(appFlow.status, 302);
  assert.match(appFlow.headers.get("location") ?? "", /connect\.linux\.do/);
  const payload = stateCookieOf(appFlow);
  assert.equal(payload.app, true);
  assert.ok(payload.state.length >= 8, "state 必须是从服务端生成的一次性随机值");

  const webFlow = await app.request("/api/auth/linuxdo/login");
  assert.equal(webFlow.status, 302);
  const webPayload = stateCookieOf(webFlow);
  assert.notEqual(webPayload.app, true, "网页流程不能被当成 App 流程");
  assert.notEqual(webPayload.state, payload.state, "每次发起都要换新的 state");
});

test("GitHub 授权入口：同样支持 app=1，且 redirect_uri 仍是注册过的回调", async () => {
  const res = await app.request("/api/auth/github/login?app=1");
  assert.equal(res.status, 302);
  const location = new URL(res.headers.get("location") ?? "");
  assert.equal(location.host, "github.com");
  assert.equal(location.searchParams.get("state"), stateCookieOf(res).state);
  assert.match(location.searchParams.get("redirect_uri") ?? "", /\/api\/auth\/github\/callback$/);
  assert.equal(stateCookieOf(res).app, true);
});

/* ------------------------------------------------------------------ *
 * 交接码换会话
 * ------------------------------------------------------------------ */

test("exchange：一次性交接码换成会话，/api/auth/me 认得这个用户", async () => {
  const userId = makeUser();
  const code = auth.createAppAuthCode(userId);
  assert.ok(code.length >= 32, "交接码要够长（32 字节随机）");
  const hashRow = db.get<{ code_hash: string; used_at: string | null }>(
    "SELECT code_hash, used_at FROM app_auth_codes WHERE user_id = ?",
    userId,
  );
  assert.ok(hashRow, "交接码应落库");
  assert.notEqual(hashRow!.code_hash, code, "库里不能存明文 code，只存 sha256");
  assert.equal(hashRow!.code_hash, crypto.sha256Hex(code));
  assert.equal(hashRow!.used_at, null);

  const res = await exchange(code);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok?: boolean; user?: { id: number; username: string } };
  assert.equal(body.ok, true);
  assert.equal(body.user?.id, userId);

  const cookie = setCookieFrom(res);
  const me = await app.request("/api/auth/me", { headers: { cookie } });
  const meBody = (await me.json()) as { user?: { id: number; linuxdoId: number | null }; isAdmin?: boolean };
  assert.equal(meBody.user?.id, userId, "App 拿到的会话必须就是这个账号");
  assert.equal(meBody.isAdmin, false, "App 登录不构成管理权限");

  const used = db.get<{ used_at: string | null }>("SELECT used_at FROM app_auth_codes WHERE code_hash = ?", crypto.sha256Hex(code));
  assert.ok(used?.used_at, "核销后必须记下使用时间");
});

test("exchange 重放：同一个 code 第二次返回 401，且不新增会话", async () => {
  const userId = makeUser();
  const code = auth.createAppAuthCode(userId);
  const first = await exchange(code);
  assert.equal(first.status, 200);
  const sessionsAfterFirst = sessionCount();

  const replay = await exchange(code);
  assert.equal(replay.status, 401, "一次性凭据不能二次使用");
  const body = (await replay.json()) as { error?: string };
  assert.match(body.error ?? "", /无效|已被使用/);
  assert.equal(replay.headers.get("set-cookie"), null, "重放不能拿到会话");
  assert.equal(sessionCount(), sessionsAfterFirst, "重放不能建新会话");
});

test("exchange 过期：2 分钟后失效，返回 401 且 marked expired", async () => {
  const userId = makeUser();
  const code = auth.createAppAuthCode(userId);
  // 直接把有效期改到过去，避免测试真的等两分钟
  db.run(
    "UPDATE app_auth_codes SET expires_at = ? WHERE code_hash = ?",
    new Date(Date.now() - 1000).toISOString(),
    crypto.sha256Hex(code),
  );

  const res = await exchange(code);
  assert.equal(res.status, 401);
  const body = (await res.json()) as { error?: string; expired?: boolean };
  assert.equal(body.expired, true);
  assert.match(body.error ?? "", /过期/);
  assert.equal(res.headers.get("set-cookie"), null);
});

test("exchange 并发：同一个 code 两个请求只有一个成功", async () => {
  const userId = makeUser();
  const code = auth.createAppAuthCode(userId);
  const [a, b] = await Promise.all([exchange(code), exchange(code)]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 401], `并发核销只能成功一次，实际 ${statuses.join("/")}`);
});

test("exchange：未知 code、空 code、不存在的行都拒绝", async () => {
  assert.equal((await exchange("not-a-real-code")).status, 401);
  assert.equal((await exchange("")).status, 400);
  assert.equal((await app.request("/api/auth/app/exchange", { method: "POST" })).status, 400);

  // 直接插一行「有摘要但用户已被删」的记录不可能（外键），这里验证码本身不存在的分支
  db.run("DELETE FROM app_auth_codes");
  assert.equal((await exchange("another-bogus-code")).status, 401);
});

test("exchange：账号被停用时 403，且不发会话", async () => {
  const userId = makeUser({ disabled: true });
  const code = auth.createAppAuthCode(userId);
  const before = sessionCount();
  const res = await exchange(code);
  assert.equal(res.status, 403);
  assert.equal(res.headers.get("set-cookie"), null);
  assert.equal(sessionCount(), before);
});

test("exchange：站点关闭登录时 403", async () => {
  const userId = makeUser();
  const code = auth.createAppAuthCode(userId);
  setLoginEnabled(false);
  try {
    const res = await exchange(code);
    assert.equal(res.status, 403);
    const body = (await res.json()) as { error?: string };
    assert.match(body.error ?? "", /关闭登录/);
  } finally {
    setLoginEnabled(true);
  }
});

test("exchange：会话不能当管理员用（管理员只认 ADMIN_TOKEN）", async () => {
  const userId = makeUser();
  const code = auth.createAppAuthCode(userId);
  const res = await exchange(code);
  assert.equal(res.status, 200);
  const cookie = setCookieFrom(res);

  const admin = await app.request("/api/admin/users/local", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ username: `app-sneak-${next()}`, password: "password-123" }),
  });
  assert.equal(admin.status, 401, "OAuth/App 会话必须进不了管理接口");
});

/* ------------------------------------------------------------------ *
 * 清理
 * ------------------------------------------------------------------ */

test("清理：过期与已核销的交接码都会被删掉，未过期未使用的留着", () => {
  db.run("DELETE FROM app_auth_codes");
  const userId = makeUser();
  const now = Date.now();
  const insert = (hash: string, expiresAt: number, usedAt: string | null) =>
    db.run(
      "INSERT INTO app_auth_codes (code_hash, user_id, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?)",
      hash,
      userId,
      new Date(now).toISOString(),
      new Date(expiresAt).toISOString(),
      usedAt,
    );
  insert("expired-hash", now - 1000, null);
  insert("used-hash", now + 60_000, new Date(now).toISOString());
  insert("fresh-hash", now + 60_000, null);

  auth.purgeExpiredAppCodes();
  const left = db.all<{ code_hash: string }>("SELECT code_hash FROM app_auth_codes").map((r) => r.code_hash);
  assert.deepEqual(left, ["fresh-hash"]);
});

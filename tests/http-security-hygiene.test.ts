import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "public";
process.env.NODE_ENV = "development";
process.env.AUTH_DEV_MOCK = "true";
process.env.ADMIN_TOKEN = "test-admin-http-hygiene";
process.env.RATE_LIMIT_ENABLED = "false";
process.env.TRUST_PROXY = "false";
process.env.PUBLIC_BASE_URL = "http://localhost";

const { migrate, run, closeDb } = await import("../src/server/db.ts");
const { registerApi } = await import("../src/server/routes.ts");
const { isSecureRequest, registerSecurity } = await import("../src/server/security.ts");
const { config } = await import("../src/server/config.ts");

function repoPath(rel: string): string {
  return fileURLToPath(new URL(`../${rel}`, import.meta.url));
}

const app = new Hono();

before(() => {
  migrate();
  registerSecurity(app);
  registerApi(app);
  // 模拟 src/server/index.ts 末尾的 SPA HTML 兜底，确保未知 /api/* 不会返回 200 HTML
  app.get("*", (c) => c.html("<!doctype html><html><body>SPA</body></html>", 200));
  run(
    "INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)",
    "access_control",
    JSON.stringify({ loginEnabled: true, registrationMode: "open" }),
    new Date().toISOString(),
  );
});

after(() => {
  closeDb();
});

test("isSecureRequest 与会话 Cookie：未启用 TRUST_PROXY 时拒绝伪造 X-Forwarded-Proto，启用时取最右协议", async () => {
  const probe = new Hono();
  probe.get("/s", (c) => c.json({ secure: isSecureRequest(c) }));

  const prev = config.trustProxy;
  try {
    (config as { trustProxy: boolean }).trustProxy = false;
    const spoofed = await probe.request("http://localhost/s", { headers: { "x-forwarded-proto": "https" } });
    assert.equal(((await spoofed.json()) as { secure: boolean }).secure, false);

    const directHttps = await probe.request("https://localhost/s");
    assert.equal(((await directHttps.json()) as { secure: boolean }).secure, true);

    const loginSpoof = await app.request("http://localhost/api/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
      body: JSON.stringify({ preset: "alice" }),
    });
    assert.equal(loginSpoof.status, 200);
    assert.doesNotMatch(loginSpoof.headers.get("set-cookie") ?? "", /;\s*Secure\b/i);

    (config as { trustProxy: boolean }).trustProxy = true;
    const trusted = await probe.request("http://localhost/s", { headers: { "x-forwarded-proto": "https" } });
    assert.equal(((await trusted.json()) as { secure: boolean }).secure, true);

    const rightMostHttp = await probe.request("http://localhost/s", { headers: { "x-forwarded-proto": "https, http" } });
    assert.equal(((await rightMostHttp.json()) as { secure: boolean }).secure, false);
  } finally {
    (config as { trustProxy: boolean }).trustProxy = prev;
  }
});

test("未知 /api/* 路径：已鉴权返回 404 JSON，不落入 SPA 200 HTML 兜底（匿名保持 401）", async () => {
  const anon = await app.request("http://localhost/api/this-route-does-not-exist");
  assert.equal(anon.status, 401);

  const res = await app.request("http://localhost/api/this-route-does-not-exist", {
    headers: { authorization: "Bearer test-admin-http-hygiene" },
  });
  assert.equal(res.status, 404);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  const body = (await res.json()) as { error?: string };
  assert.ok(body.error);
});

test("安全响应头：无 X-Frame-Options 冲突、纯 HTTP 不发 HSTS、HTTPS 下发 1 年 HSTS 并带 Permissions-Policy", async () => {
  const httpRes = await app.request("http://localhost/api/sources");
  assert.equal(httpRes.headers.get("x-frame-options"), null, "已由 CSP frame-ancestors 'none' 控制嵌入，不再发送冲突的 SAMEORIGIN");
  assert.equal(httpRes.headers.get("strict-transport-security"), null, "纯 HTTP 响应不应下发 HSTS");
  assert.match(httpRes.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.match(httpRes.headers.get("permissions-policy") ?? "", /camera=\(\)/);

  const httpsRes = await app.request("https://localhost/api/sources");
  assert.match(httpsRes.headers.get("strict-transport-security") ?? "", /max-age=31536000/);
});

test("src/server/index.ts：HTML 使用 no-cache 保留 BFCache，且启动不重复打印固定分类重整日志", () => {
  const indexSrc = readFileSync(repoPath("src/server/index.ts"), "utf8");
  const reroutedLogs = indexSrc.match(/固定分类已重整/g) ?? [];
  assert.equal(reroutedLogs.length, 1, "不应重复打印两次固定分类重整日志");
  assert.doesNotMatch(indexSrc, /Cache-Control",\s*"no-store/, "index.html 应使用 no-cache 而非 no-store");
  assert.match(indexSrc, /Cache-Control",\s*"no-cache,\s*must-revalidate"/, "index.html 应使用 no-cache, must-revalidate");
});

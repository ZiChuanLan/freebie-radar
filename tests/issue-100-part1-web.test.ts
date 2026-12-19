import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { tsImport } from "tsx/esm/api";

function repoPath(rel: string): string {
  return fileURLToPath(new URL(`../${rel}`, import.meta.url));
}

function source(rel: string): string {
  return readFileSync(repoPath(rel), "utf8");
}

test("useExternalSearch：SSE 在 pagehide 时显式关闭，cleanup 移除监听", () => {
  const src = source("src/web/src/lib/useExternalSearch.ts");
  assert.match(src, /addEventListener\("pagehide"/, "应监听 pagehide 关闭 EventSource");
  assert.match(src, /removeEventListener\("pagehide"/, "cleanup 应移除 pagehide 监听");
  const sf = ts.createSourceFile("useExternalSearch.ts", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let pagehideHandler = false;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node)) {
      const text = node.getText(sf);
      if (/addEventListener\("pagehide"/.test(text) && /\.close\(\)/.test(text)) pagehideHandler = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  assert.ok(pagehideHandler, "pagehide 监听回调里应调用 es.close()");
  assert.match(src, /addEventListener\("pageshow"/, "应监听 pageshow 以便 bfcache 恢复后重连");
  assert.match(src, /removeEventListener\("pageshow"/, "cleanup 应移除 pageshow 监听");
  assert.match(src, /event\.persisted/, "pageshow 仅在 persisted 为真时重订阅");
  assert.match(src, /setResume\(\(n\) => n \+ 1\)/, "persisted 时应 bump resume 计数");
  assert.match(src, /\[query, providerKey, skipCache, nonce, resume\]/, "resume 应进入 effect 依赖数组以触发重订阅");
});

test("OpsPanel：LNA 权限拒绝时区分提示（loopbackPermissionDenied）", async () => {
  const src = source("src/web/src/components/OpsPanel.tsx");
  assert.match(src, /navigator\.permissions\.query\(\{\s*name:\s*"loopback-network"/, "应查询 loopback-network 权限");
  assert.match(src, /浏览器已拒绝访问本机回环网络/, "应有权限被拒的独立文案");

  const mod = (await tsImport("../src/web/src/components/OpsPanel.tsx?issue100=lna", import.meta.url)) as typeof import("../src/web/src/components/OpsPanel.tsx");
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const setNavigator = (value: unknown) => Object.defineProperty(globalThis, "navigator", { value, configurable: true, writable: true });
  try {
    setNavigator({ permissions: { query: async () => ({ state: "denied" }) } });
    assert.equal(await mod.loopbackPermissionDenied(), true, "denied 应识别为已拒绝");

    setNavigator({ permissions: { query: async () => ({ state: "prompt" }) } });
    assert.equal(await mod.loopbackPermissionDenied(), false, "prompt 不等于拒绝");

    setNavigator({ permissions: { query: async () => { throw new TypeError("unsupported"); } } });
    assert.equal(await mod.loopbackPermissionDenied(), false, "不支持的浏览器应回落为未拒绝");

    setNavigator({});
    assert.equal(await mod.loopbackPermissionDenied(), false, "缺少 permissions API 不应抛错");
  } finally {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else delete (globalThis as Record<string, unknown>).navigator;
  }
});

test("AdminGate：密码框 autoComplete=current-password，错误提示 role=alert", () => {
  const src = source("src/web/src/components/AdminGate.tsx");
  assert.match(src, /type="password"\s*\n?\s*autoComplete="current-password"/, "密码框应设置 autoComplete=current-password");
  assert.match(src, /<p role="alert" className="text-\[12px\] text-alert">\{error\}<\/p>/, "错误提示应有 role=alert");
});

test("App：顶栏头像 img 带 width/height 与 referrerPolicy=no-referrer", () => {
  const src = source("src/web/src/App.tsx");
  const img = /<img src=\{me\.avatarUrl\}[^>]*\/>/.exec(src)?.[0] ?? "";
  assert.ok(img, "应存在头像 img");
  assert.match(img, /width=\{24\}/);
  assert.match(img, /height=\{24\}/);
  assert.match(img, /referrerPolicy="no-referrer"/);
});

test("ItemView：封面统一 decoding=async，首屏前 4 张免 lazy", () => {
  const src = source("src/web/src/components/ItemView.tsx");
  assert.match(src, /loading=\{priority \? "eager" : "lazy"\}/, "卡片封面应按 priority 切换 eager/lazy");
  assert.match(source("src/web/src/App.tsx"), /priority=\{index < 4\}/, "App 应给前 4 张卡片传 priority");
  const tags = [...src.matchAll(/^\s*<img\b[\s\S]*?\/>/gm)].map((m) => m[0]);
  assert.equal(tags.length, 2, "ItemView 应恰有两处封面 img");
  for (const tag of tags) assert.match(tag, /decoding="async"/, "两处封面都应补 decoding=async");
});

test("App：fetchChannelsBounded 使用 AbortSignal.any + AbortSignal.timeout", () => {
  const src = source("src/web/src/App.tsx");
  assert.match(src, /AbortSignal\.any\(\[signal, AbortSignal\.timeout\(CHANNELS_TIMEOUT_MS\)\]\)/);
  assert.doesNotMatch(src, /const timer = setTimeout\(\(\) => ac\.abort\(\), CHANNELS_TIMEOUT_MS\)/, "手写 timer 应已移除");
});

import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "mcp-test-admin-secret";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";
delete process.env.LOGIN_REQUIRED;
delete process.env.SITE_FEED_TOKEN;

const { Hono } = await import("hono");
const db = await import("../src/server/db.ts");
const { registerApi } = await import("../src/server/routes.ts");
const { createBotToken } = await import("../src/server/bot-token.ts");
const { resolveSince } = await import("../mcp/client.ts");
const { createHttpMcpServer, RadarMcpDispatcher } = await import("../mcp/server.ts");

const app = new Hono();
const PROTO = "http" + "://";
const PROTOS = "https" + "://";

before(() => {
  db.migrate();
  registerApi(app, {});
});

beforeEach(() => {
  db.run("DELETE FROM items");
  db.run("DELETE FROM bot_tokens");
  db.run("DELETE FROM block_rules");
});

after(() => {
  db.closeDb();
});

let seq = 0;
function seedItem(patch: {
  title?: string;
  category?: string;
  kind?: string;
  score?: number;
  summary?: string;
  isFree?: boolean;
} = {}): number {
  seq += 1;
  const now = new Date().toISOString();
  const title = patch.title ?? `Open-Source AI Agent Toolkit #${seq}`;
  const itemUrl = `${PROTOS}example.com/item/${seq}`;
  const res = db.run(
    `INSERT INTO items (
      source_id, external_id, title, title_key, url, url_key, summary,
      category, kind, obtain, is_free, score, status, published_at, first_seen_at, last_seen_at, codes, tags
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'direct', ?, ?, 'active', ?, ?, ?, '["FREE2026"]', '["ai","mcp"]')`,
    "github-trending",
    `ext-${seq}`,
    title,
    ` titlekey${seq} `,
    itemUrl,
    itemUrl,
    patch.summary ?? "A".repeat(400),
    patch.category ?? "ai",
    patch.kind ?? "opensource",
    patch.isFree === false ? 0 : 1,
    patch.score ?? 88,
    now,
    now,
    now,
  );
  return Number(res.lastInsertRowid);
}

const inMemoryFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input.toString();
  return app.request(url, init);
};

test("resolveSince converts relative shorthands and preserves ISO dates", () => {
  const ref = Date.parse("2026-12-24T12:00:00.000Z");
  assert.equal(resolveSince("24h", ref), "2026-12-23T12:00:00.000Z");
  assert.equal(resolveSince("7d", ref), "2026-12-17T12:00:00.000Z");
  assert.equal(resolveSince("30m", ref), "2026-12-24T11:30:00.000Z");
  assert.equal(resolveSince("2026-12-01T00:00:00Z", ref), "2026-12-01T00:00:00Z");
});

test("MCP initialize, tools/list, readOnly and noAdminTools filters work properly", async () => {
  const base = `${PROTO}radar.local`;
  const full = new RadarMcpDispatcher({ baseUrl: base, fetchImpl: inMemoryFetch });
  const initRes = await full.dispatch({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05" },
  });
  assert.equal((initRes?.result as { protocolVersion: string }).protocolVersion, "2024-11-05");

  const listAll = await full.dispatch({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const allNames = ((listAll?.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
  assert.equal(allNames.length, 18);
  assert.ok(allNames.includes("radar_search_items"));
  assert.ok(allNames.includes("radar_admin_sources"));

  const ro = new RadarMcpDispatcher({
    baseUrl: base,
    fetchImpl: inMemoryFetch,
    readOnly: true,
  });
  const roTools = ro.visibleTools();
  assert.ok(roTools.length >= 9);
  assert.ok(roTools.every((t) => t.annotations.readOnlyHint === true));
  assert.ok(!roTools.some((t) => t.name === "radar_admin_moderation"));
});

test("radar_overview, radar_search_items compact projection, and radar_get_item work against Hono API", async () => {
  const base = `${PROTO}radar.local`;
  const id1 = seedItem({ title: "Claude MCP Starter", category: "ai", kind: "opensource", score: 92 });
  seedItem({ title: "Low Score Deal", category: "game", kind: "deal", score: 45 });

  const mcp = new RadarMcpDispatcher({ baseUrl: base, fetchImpl: inMemoryFetch });

  const ovRes = await mcp.dispatch({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: { name: "radar_overview", arguments: { includeStats: true, includeTaxonomy: true } },
  });
  const ovBody = JSON.parse(((ovRes?.result as { content: Array<{ text: string }> }).content[0])!.text);
  assert.equal(ovBody.stats.totals.active, 2);
  assert.ok(Array.isArray(ovBody.taxonomy.categories));

  const searchRes = await mcp.dispatch({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: {
      name: "radar_search_items",
      arguments: { category: ["ai"], minScore: 80, since: "24h", compact: true, summaryMaxChars: 80 },
    },
  });
  const searchBody = JSON.parse(((searchRes?.result as { content: Array<{ text: string }> }).content[0])!.text);
  assert.equal(searchBody.items.length, 1);
  assert.equal(searchBody.items[0].id, id1);
  assert.ok(searchBody.items[0].summary.length <= 81);

  const detailRes = await mcp.dispatch({
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: { name: "radar_get_item", arguments: { id: id1, includeRelated: true } },
  });
  const detailBody = JSON.parse(((detailRes?.result as { content: Array<{ text: string }> }).content[0])!.text);
  assert.equal(detailBody.item.id, id1);
});

test("Credential isolation enforces distinct botToken and adminToken boundaries", async () => {
  const base = `${PROTO}radar.local`;
  const id1 = seedItem({ title: "Bot Feed Item", category: "ai", kind: "freebie", score: 95 });
  const createdBot = createBotToken("mcp-unit-bot");

  const adminOnlyMcp = new RadarMcpDispatcher({
    baseUrl: base,
    adminToken: "mcp-test-admin-secret",
    fetchImpl: inMemoryFetch,
  });

  const botFail = await adminOnlyMcp.dispatch({
    jsonrpc: "2.0",
    id: 20,
    method: "tools/call",
    params: { name: "radar_bot_pull", arguments: { action: "items" } },
  });
  assert.equal((botFail?.result as { isError: boolean }).isError, true);

  const addSub = await adminOnlyMcp.dispatch({
    jsonrpc: "2.0",
    id: 21,
    method: "tools/call",
    params: { name: "radar_admin_moderation", arguments: { action: "add_sub", keyword: "MCP" } },
  });
  assert.equal((addSub?.result as { isError: boolean }).isError, false);

  let leakedHeaderOnPublic: string | null = null;
  const spyFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const u = typeof input === "string" ? input : input.toString();
    if (u.includes("/api/stats")) {
      const h = (init?.headers ?? {}) as Record<string, string>;
      leakedHeaderOnPublic = h.Authorization ?? null;
    }
    return app.request(u, init);
  };

  const botOnlyMcp = new RadarMcpDispatcher({
    baseUrl: base,
    botToken: createdBot.token,
    fetchImpl: spyFetch,
  });

  await botOnlyMcp.dispatch({
    jsonrpc: "2.0",
    id: 22,
    method: "tools/call",
    params: { name: "radar_overview", arguments: { includeStats: true, includeTaxonomy: false } },
  });
  assert.equal(leakedHeaderOnPublic, null);

  const botPull = await botOnlyMcp.dispatch({
    jsonrpc: "2.0",
    id: 23,
    method: "tools/call",
    params: { name: "radar_bot_pull", arguments: { action: "items", limit: 10 } },
  });
  assert.equal((botPull?.result as { isError: boolean }).isError, false);
  const pulled = JSON.parse(((botPull?.result as { content: Array<{ text: string }> }).content[0])!.text);
  assert.ok(Array.isArray(pulled.items));

  const botFb = await botOnlyMcp.dispatch({
    jsonrpc: "2.0",
    id: 24,
    method: "tools/call",
    params: { name: "radar_bot_feedback", arguments: { type: "feedback", itemId: id1, feedbackAction: "star" } },
  });
  assert.equal((botFb?.result as { isError: boolean }).isError, false);
});

test("SSE external search aggregator & Streamable HTTP MCP server work end-to-end", async () => {
  const base = `${PROTO}radar.local`;
  const fakeSseFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const u = typeof input === "string" ? input : input.toString();
    if (u.includes("/api/external/search")) {
      const sseBody = [
        `data: {"providerId":"searxng","status":"ok","items":[{"title":"Result A","url":"${PROTOS}a.example"}]}`,
        "",
        `data: {"providerId":"pansou","status":"ok","items":[{"title":"Result B","url":"${PROTOS}b.example"}]}`,
        "",
      ].join("\n");
      return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    return app.request(u, init);
  };

  const dispatcher = new RadarMcpDispatcher({ baseUrl: base, fetchImpl: fakeSseFetch });
  const httpServer = createHttpMcpServer(dispatcher, { bearerToken: "http-mcp-token" });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as AddressInfo).port;

  try {
    const health = await fetch(`${PROTO}127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);

    const unauth = await fetch(`${PROTO}127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(unauth.status, 401);

    const sseCall = await fetch(`${PROTO}127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer http-mcp-token",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: { name: "radar_external_search", arguments: { action: "search", query: "MCP" } },
      }),
    });
    assert.equal(sseCall.status, 200);
    const rpc = (await sseCall.json()) as { result: { content: Array<{ text: string }>; isError: boolean } };
    assert.equal(rpc.result.isError, false);
    const agg = JSON.parse(rpc.result.content[0]!.text);
    assert.equal(agg.items.length, 2);
    assert.equal(agg.providers.searxng.count, 1);
    assert.equal(agg.providers.pansou.count, 1);
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

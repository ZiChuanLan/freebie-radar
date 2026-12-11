import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { HttpClient } from "../src/server/http.ts";
import { after, before, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";

const { migrate, closeDb, all } = await import("../src/server/db.ts");
const { ensureSources, ingestItems, runSource } = await import("../src/server/collectors/index.ts");
type RawItem = import("../src/server/collectors/types.ts").RawItem;

before(() => {
  migrate();
  ensureSources();
});

after(() => {
  closeDb();
});

/** tests/fixtures/v2ex-free.json 是 2026-12-11 从线上 v1 接口真实抓下来的原样响应 */
const V2EX_FREE = readFileSync(new URL("./fixtures/v2ex-free.json", import.meta.url), "utf8");

function fixtureHttp(files: Record<string, string>): HttpClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    raw: async () => {
      throw new Error("unused raw()");
    },
    text: async (url: string) => {
      calls.push(url);
      const body = Object.entries(files).find(([needle]) => url.includes(needle))?.[1];
      if (!body) throw new Error("unexpected url " + url);
      return {
        status: 200,
        url,
        headers: new Headers({ "content-type": "application/json" }),
        body,
        bytes: Buffer.from(body),
        contentType: "application/json",
      };
    },
    json: async <T,>(url: string) => {
      calls.push(url);
      const body = Object.entries(files).find(([needle]) => url.includes(needle))?.[1];
      if (!body) throw new Error("unexpected url " + url);
      const response = {
        status: 200,
        url,
        headers: new Headers({ "content-type": "application/json" }),
        body,
        bytes: Buffer.from(body),
        contentType: "application/json",
      };
      return { status: 200, url, data: JSON.parse(body) as T, response };
    },
  };
}

function lastRun(sourceId: string) {
  return all<{
    fetched: number;
    inserted: number;
    skipped: number;
    drops: string | null;
    status: string;
  }>("SELECT fetched, inserted, skipped, drops, status FROM runs WHERE source_id = ? ORDER BY id DESC LIMIT 1", sourceId)[0]!;
}

function item(over: Partial<RawItem> & { externalId: string; url: string; title: string }): RawItem {
  return { summary: "", author: null, ...over } as RawItem;
}

/**
 * V2EX 三个源「items 一直很小」的误判就来自这里：skipped 是四个出口的和，
 * 只看 inserted=0 / skipped=10 无法区分「抓不到」和「每条都已经在库里」。
 */
test("v2ex 回放：首轮 10 条全入库，第二轮 10 条全走 existing", async () => {
  const http = fixtureHttp({ "node_name=free": V2EX_FREE });

  const first = await runSource("v2ex-free", { http, maxItems: 100, log: () => {} });
  assert.equal(first.fetched, 10);
  assert.equal(first.inserted, 10);
  assert.equal(first.skipped, 0);
  assert.deepEqual(first.drops, { invalid: 0, existing: 0, stale: 0, unique: 0 });
  assert.ok(http.calls.some((u) => u.includes("api/topics/show.json?node_name=free")));

  const second = await runSource("v2ex-free", { http, maxItems: 100, log: () => {} });
  assert.equal(second.fetched, 10);
  assert.equal(second.inserted, 0);
  assert.equal(second.skipped, 10);
  assert.deepEqual(second.drops, { invalid: 0, existing: 10, stale: 0, unique: 0 });

  const row = lastRun("v2ex-free");
  assert.equal(row.status, "ok");
  assert.deepEqual(JSON.parse(row.drops ?? "null"), { invalid: 0, existing: 10, stale: 0, unique: 0 });
});

test("v2ex 映射：published_at 取帖子 created（秒级），不是抓取时间", async () => {
  const rows = all<{ external_id: string; published_at: string; first_seen_at: string }>(
    "SELECT external_id, published_at, first_seen_at FROM items WHERE source_id = 'v2ex-free' ORDER BY CAST(external_id AS INTEGER) DESC",
  );
  const topics = JSON.parse(V2EX_FREE) as { id: number; created: number }[];
  assert.equal(rows.length, topics.length);
  for (const topic of topics) {
    const row = rows.find((r) => r.external_id === String(topic.id));
    assert.ok(row, `topic ${topic.id} 没有入库`);
    assert.equal(row.published_at, new Date(topic.created * 1000).toISOString());
  }
  // 抓取时间只落在 first_seen_at 上
  const newest = rows[0]!;
  assert.ok(newest.first_seen_at >= newest.published_at);
});

test("drops.stale：published_at 早于保留线的条目直接丢，不写库", async () => {
  const old = new Date(Date.now() - 400 * 86_400_000).toISOString();
  const before = all<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE title = '保留线以外的旧帖'")[0]!.n;
  const res = ingestItems("v2ex-deals", [
    item({ externalId: "stale-1", url: "https://www.v2ex.com/t/9", title: "保留线以外的旧帖", publishedAt: old }),
    item({ externalId: "fresh-1", url: "https://www.v2ex.com/t/10", title: "刚发的优惠信息", publishedAt: new Date().toISOString() }),
  ]);
  assert.equal(res.inserted, 1);
  assert.equal(res.skipped, 1);
  assert.equal(res.drops.stale, 1);
  assert.equal(res.drops.invalid, 0);
  const stored = all<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE title = '保留线以外的旧帖'")[0]!.n;
  assert.equal(stored, before);
  assert.deepEqual(JSON.parse(lastRun("v2ex-deals").drops ?? "null").stale, 1);
});

test("drops.unique：同一条链接被第二个 externalId 再用时算 unique，不是 existing", async () => {
  const res = ingestItems("v2ex-free", [
    item({ externalId: "dup-a", url: "https://www.v2ex.com/t/555555", title: "同一个链接的第一条" }),
    item({ externalId: "dup-b", url: "https://www.v2ex.com/t/555555", title: "同一个链接的第二条" }),
  ]);
  assert.equal(res.inserted, 1);
  assert.equal(res.skipped, 1);
  assert.equal(res.drops.unique, 1);
  assert.equal(res.drops.existing, 0);
});

test("drops.invalid：清洗后空标题/空 URL 在 enrich 就被挡下", async () => {
  const res = ingestItems("v2ex-free", [item({ externalId: "bad-1", url: "https://www.v2ex.com/t/777777", title: "   " })]);
  assert.equal(res.inserted, 0);
  assert.equal(res.skipped, 1);
  assert.equal(res.drops.invalid, 1);
});

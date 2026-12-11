import assert from "node:assert/strict";
import { after, before, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
// 与 ingest-drops.test.ts 一致：导入 collectors/index.ts 会连带加载推送/调度模块
process.env.NODE_ENV = "test";
process.env.SITE_MODE = "selfhost";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const { migrate, closeDb } = await import("../src/server/db.ts");
const { DEFAULT_RETENTION, saveRetention } = await import("../src/server/retention.ts");
const { ensureSources, ingestItems } = await import("../src/server/collectors/index.ts");
type RawItem = import("../src/server/collectors/types.ts").RawItem;

before(() => {
  migrate();
  ensureSources();
});

after(() => {
  // 本文件改的是全局 settings，跑完复位，别把默认值留给后续用例
  saveRetention(DEFAULT_RETENTION);
  closeDb();
});

function item(over: Partial<RawItem> & { externalId: string; url: string; title: string }): RawItem {
  return { summary: "", author: null, ...over } as RawItem;
}

/**
 * 插入线（staleCutoffMs）= max(min(itemDays, keptDays), 7) 天。
 *
 * 断言方式刻意不重抄这个表达式：在期望线两侧各放一条（线内 1 天 / 线外 1 天），
 * 看 drops.stale 落在哪一条上。差 2 天对「取 min 还是取 keptDays」「有没有 7 天地板」
 * 都足够敏感，同时改表达式时不用跟着改测试。
 */
const CASES: { itemDays: number; keptDays: number; expectDays: number; note: string }[] = [
  { itemDays: 7, keptDays: 30, expectDays: 7, note: "itemDays < keptDays 时取 itemDays，不再跟着 keptDays 放水" },
  { itemDays: 60, keptDays: 180, expectDays: 60, note: "默认配置（60/180）：插入线与 60 天的删除线对齐" },
  { itemDays: 1, keptDays: 5, expectDays: 7, note: "地板生效：min 出 1 天也要抬到 7 天" },
];

for (const c of CASES) {
  test(`插入线 = max(min(itemDays,keptDays),7)：itemDays=${c.itemDays} keptDays=${c.keptDays} → ${c.expectDays} 天`, () => {
    saveRetention({ itemDays: c.itemDays, keptDays: c.keptDays });
    const inside = new Date(Date.now() - (c.expectDays - 1) * 86_400_000).toISOString();
    const outside = new Date(Date.now() - (c.expectDays + 1) * 86_400_000).toISOString();
    const tag = `${c.itemDays}-${c.keptDays}`;

    const res = ingestItems("v2ex-deals", [
      item({
        externalId: `line-in-${tag}`,
        url: `https://www.v2ex.com/t/line-in-${tag}`,
        title: `插入线以内第 ${c.expectDays - 1} 天的免费福利 ${tag}`,
        publishedAt: inside,
      }),
      item({
        externalId: `line-out-${tag}`,
        url: `https://www.v2ex.com/t/line-out-${tag}`,
        title: `插入线以外第 ${c.expectDays + 1} 天的旧帖 ${tag}`,
        publishedAt: outside,
      }),
    ]);

    // 只有线外那条算 stale，线内那条正常入库 —— 两侧都要断言，否则「两条都丢」也能过
    assert.equal(res.drops.stale, 1, `${c.note}（线外 ${c.expectDays + 1} 天前应记 stale）`);
    assert.equal(res.inserted, 1, `${c.note}（线内 ${c.expectDays - 1} 天前应入库）`);
    assert.deepEqual(res.drops, { invalid: 0, existing: 0, stale: 1, unique: 0 });
  });
}

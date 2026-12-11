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

const { migrate, closeDb, get } = await import("../src/server/db.ts");
const { DEFAULT_RETENTION, saveRetention, runCleanup } = await import("../src/server/retention.ts");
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

/** 按 (source, external_id) 读一行：清理是物理删，读不到就等于被删了 */
function readRow(externalId: string) {
  return (
    get<{ id: number; first_seen_at: string; deleted_at: string | null }>(
      "SELECT id, first_seen_at, deleted_at FROM items WHERE source_id = 'v2ex-deals' AND external_id = ?",
      externalId,
    ) ?? null
  );
}

/**
 * churn 不变量（A：7/30）：插入线以内的条目不该被「清理删掉 → 下一轮又插回来」。
 *
 * 样本 published_at = now − 3 天 < itemDays=7，所以清理计划「过期非福利条目」不该命中它；
 * 第二轮采集必须走 existing（inserted=0），first_seen_at 原样不动。这正是本 PR 要保住的形态。
 */
test("churn 不变量 A（7/30）：插入线以内的条目清理后仍在，再采集走 existing 且 first_seen_at 不变", () => {
  saveRetention({ itemDays: 7, keptDays: 30 });
  const raw = item({
    externalId: "churn-a",
    url: "https://www.v2ex.com/t/churn-a",
    title: "三天前的免费福利（churn A）",
    publishedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  });

  const first = ingestItems("v2ex-deals", [raw]);
  assert.equal(first.inserted, 1);
  const before = readRow("churn-a");
  assert.ok(before, "首轮应入库");

  // 3 天 < itemDays=7：清理计划不该碰它
  runCleanup();
  const kept = readRow("churn-a");
  assert.ok(kept, "3 天 < itemDays=7，清理不该删这条");
  assert.equal(kept.id, before.id, "行没被删过，id 不该变");
  assert.equal(kept.first_seen_at, before.first_seen_at);

  // 再采同一批：走 existing，不是「删掉再插入」，first_seen_at 必须原样
  const second = ingestItems("v2ex-deals", [raw]);
  assert.equal(second.inserted, 0, "条目还在库里，第二轮不该插入");
  assert.equal(second.drops.existing, 1);
  assert.equal(readRow("churn-a")?.first_seen_at, before.first_seen_at, "first_seen_at 不该被重置");
});

/**
 * churn 现状（B：1/5，地板把插入线托在 7 天）——**这条断言的是「churn 会发生」，记录现状，不是期望行为**。
 *
 * 清理线跟着 itemDays 缩到 1 天，插入线却是 7 天，于是 1~7 天这一段必然被「清理删掉 → 下一轮
 * 采集又插回来」，first_seen_at 反复重置、AI 分类重复消耗。这就是 7 天地板的代价，也是 docs
 * 里「对齐前提 min(itemDays,keptDays) ≥ 7」那段的证据。
 *
 * 方向刻意与 A 相反：它不证明「一切正常」，只钉住「配置压太紧就会 churn」这个事实。要消灭它
 * 只能把 itemDays 抬到 ≥ 7（或改地板），届时这条用例应当跟着反过来写，而不是删掉或改成 A 的孪生。
 */
test("churn 现状 B（1/5）：插入线以内、比 itemDays 老的条目被清理删除后又插回来，first_seen_at 被重置", async () => {
  saveRetention({ itemDays: 1, keptDays: 5 });
  const raw = item({
    externalId: "churn-b",
    url: "https://www.v2ex.com/t/churn-b",
    title: "三天前的免费福利（churn B）",
    publishedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  });

  const first = ingestItems("v2ex-deals", [raw]);
  assert.equal(first.inserted, 1);
  const before = readRow("churn-b");
  assert.ok(before, "首轮应入库");

  // 3 天 > itemDays=1：「过期非福利条目」计划物理删掉它
  runCleanup();
  assert.equal(readRow("churn-b"), null, "3 天 > itemDays=1，清理会物理删掉这条");

  // first_seen_at 是 ISO 毫秒串：先把时钟推开，避免同毫秒重插导致的字符串相同掩盖 churn
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = ingestItems("v2ex-deals", [raw]);
  assert.notEqual(second.inserted, 0, "churn：条目被删掉后又被插回来");
  const reinserted = readRow("churn-b");
  assert.ok(reinserted, "第二轮应重新入库");
  assert.notEqual(reinserted.id, before.id, "这是一行新行，不是原来那行");
  assert.notEqual(reinserted.first_seen_at, before.first_seen_at, "first_seen_at 被重置 = churn 的直接证据");
});

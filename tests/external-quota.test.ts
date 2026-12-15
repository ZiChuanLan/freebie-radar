import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.NODE_ENV = "test";

const {
  takeExternalQuota,
  externalQuotaForTests,
  resetExternalQuotaForTests,
  externalQuotaSweepsForTests,
} = await import("../src/server/routes.ts");

test("externalQuota：60s 内 >2000 个不同 key 时按插入序淘汰最旧条目，size 恒 <= 2000", () => {
  resetExternalQuotaForTests();

  // 全部在同一时刻写入、窗口内都算活跃，因此过期清理不会删任何条目，
  // 只能靠硬上限淘汰——这正是访客 key（伪造 x-forwarded-for）可无限增长的场景。
  for (let i = 0; i < 2005; i += 1) {
    assert.equal(takeExternalQuota(`forged-ip-${i}`, 100000, 60_000), 0);
  }

  assert.ok(
    externalQuotaForTests.size <= 2000,
    `Map size 应受 2000 硬上限约束，实际为 ${externalQuotaForTests.size}`,
  );
  assert.equal(externalQuotaForTests.has("forged-ip-0"), false, "最旧的 key 应被淘汰");
  assert.equal(externalQuotaForTests.has("forged-ip-2004"), true, "最近的 key 应保留");

  resetExternalQuotaForTests();
});

test("externalQuota：过期/活跃混合时先清过期，且淘汰不删当前活跃 key 的计数", () => {
  resetExternalQuotaForTests();
  const now = Date.now();
  // 过期条目注入在最前；victim 是活跃条目中最旧的，且是本次请求的当前 key。
  for (let i = 0; i < 100; i += 1) externalQuotaForTests.set(`expired-${i}`, [now - 120_000]);
  externalQuotaForTests.set("victim", [now, now, now]);
  for (let i = 0; i < 2000; i += 1) externalQuotaForTests.set(`active-${i}`, [now]);

  // 旧逻辑按插入序淘汰会先删掉 victim（活跃）：等于重置它的配额；必须先清过期并跳过当前 key。
  assert.equal(takeExternalQuota("victim", 100000, 60_000), 0);
  assert.equal(externalQuotaForTests.has("victim"), true, "当前/活跃 key 的计数不得被淘汰删除");
  assert.equal(externalQuotaForTests.get("victim")!.length, 4, "victim 计数应累加而非被重置为 1");
  for (let i = 0; i < 100; i += 1) {
    assert.equal(externalQuotaForTests.has(`expired-${i}`), false, `过期条目 expired-${i} 应被清理`);
  }
  assert.ok(
    externalQuotaForTests.size <= 2000,
    `Map size 应受 2000 硬上限约束，实际为 ${externalQuotaForTests.size}`,
  );

  resetExternalQuotaForTests();
});

test("externalQuota：超上限后过期清理按窗口节流，不是每请求固定 O(2000) 全扫", () => {
  resetExternalQuotaForTests();

  for (let i = 0; i < 2001; i += 1) takeExternalQuota(`k-${i}`, 100000, 60_000);
  const afterFirst = externalQuotaSweepsForTests();
  assert.equal(afterFirst, 1, "首次超过 2000 应触发一次全扫");

  // 同一窗口内的后续请求只做摊还 O(1) 的淘汰，不应再全扫 2000 条。
  for (let i = 0; i < 50; i += 1) takeExternalQuota(`k-${i}`, 100000, 60_000);
  assert.equal(externalQuotaSweepsForTests(), afterFirst, "同一窗口内不得每请求全扫 O(2000)");
  assert.ok(externalQuotaForTests.size <= 2000, "size 恒 <= 2000");

  resetExternalQuotaForTests();
});

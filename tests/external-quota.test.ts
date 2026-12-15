import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.NODE_ENV = "test";

const { takeExternalQuota, externalQuotaForTests } = await import("../src/server/routes.ts");

test("externalQuota：60s 内 >2000 个不同 key 时按插入序淘汰最旧条目，size 恒 <= 2000", () => {
  externalQuotaForTests.clear();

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

  externalQuotaForTests.clear();
});

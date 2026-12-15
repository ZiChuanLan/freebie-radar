import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const retention = await import("../src/server/retention.ts");

test("db：closeDb() 重开连接后归零 excludedWriteCount，避免 dbRevision() 冻在 0", () => {
  db.closeDb();
  db.migrate();
  db.excludeWritesFromRevision(500);
  db.closeDb();
  db.migrate();

  const revBefore = db.dbRevision();
  db.run(
    "INSERT INTO settings (key, value, updated_at) VALUES ('b5_rev_probe', '1', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    new Date().toISOString(),
  );
  assert.notEqual(db.dbRevision(), revBefore);
});

test("db：splitSqlStatements 正确处理 /* ...; ... */ 块注释与触发器内含 CASE ... END", () => {
  const sql = `
    /* 注释内含分号; 不应切断语句 */
    ALTER TABLE items ADD COLUMN demo_col TEXT;
    CREATE TRIGGER IF NOT EXISTS trg_case_demo
    AFTER UPDATE ON items
    BEGIN
      UPDATE items SET score = CASE WHEN NEW.score > 100 THEN 100 ELSE NEW.score END WHERE id = NEW.id;
    END;
    CREATE INDEX IF NOT EXISTS idx_demo_col ON items(demo_col);
  `;
  const stmts = db.splitSqlStatements(sql);
  assert.equal(stmts.length, 3);
  assert.match(stmts[0]!, /ALTER TABLE items ADD COLUMN demo_col TEXT/i);
  assert.match(stmts[1]!, /^CREATE TRIGGER IF NOT EXISTS trg_case_demo[\s\S]*END$/i);
  assert.match(stmts[2]!, /^CREATE INDEX IF NOT EXISTS idx_demo_col/i);
});

test("blocked-store：补算阶段查询 WHERE id IN (...) 分块执行，避免撞破 SQLite 参数上限", () => {
  const src = readFileSync(new URL("../src/server/enrich/blocked-store.ts", import.meta.url), "utf8");
  const patchBlock = /const ids = \[\.\.\.pending\];[\s\S]*?applyBlockedRows/.exec(src);
  assert.ok(patchBlock);
  assert.equal(/SELECT id, source_id, title, summary FROM items WHERE id IN \(\$\{ids\.map/.test(patchBlock![0]), false);
});

test("retention：硬删 items 启用分片删除（slice: true）且可完整清理 >500 条过期条目", () => {
  const src = readFileSync(new URL("../src/server/retention.ts", import.meta.url), "utf8");
  const deleteItemsMatches = [...src.matchAll(/sql:\s*`DELETE FROM items[\s\S]*?params:\s*\[[^\]]+\],([\s\S]*?)\}/g)];
  assert.equal(deleteItemsMatches.length, 3);
  for (const m of deleteItemsMatches) assert.match(m[1]!, /slice:\s*true/);

  db.closeDb();
  db.migrate();
  db.run("DELETE FROM items");
  const oldIso = new Date(Date.now() - 90 * 86_400_000).toISOString();
  const stmt = db.getDb().prepare(
    `INSERT INTO items (source_id, external_id, url, url_key, title, title_key, category, kind, score, is_free, obtain, status, starred, first_seen_at, last_seen_at, published_at)
     VALUES ('v2ex-free', ?, ?, ?, ?, ?, 'vps', 'freebie', 50, 1, 'free', 'active', ?, ?, ?, ?)`,
  );
  db.tx(() => {
    for (let i = 1; i <= 520; i += 1) {
      stmt.run(`b5-ret-${i}`, `https://example.com/b5-ret/${i}`, `example.com/b5-ret/${i}`, `过期测试 ${i}`, `b5-ret-key-${i}`, i === 1 ? 1 : 0, oldIso, oldIso, oldIso);
    }
  });
  const report = retention.runCleanup({ ...retention.DEFAULT_RETENTION, itemDays: 30 }, false);
  assert.equal(report.deleted["过期非福利条目"], 519);
  assert.equal(report.remaining, 1);
});

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

/**
 * scripts/i18n-check.mjs 的判据测试。
 *
 * 脚本不在 tsconfig 的 include 里，静态 import 会被 tsc 当成「缺类型声明」而报错，
 * 所以用动态 import 拿模块；脚本自己用 `process.argv[1] === fileURLToPath(import.meta.url)`
 * 守卫 main()，被 import 时只导出函数、不跑全量检查。
 */
type Candidates = { mustHit: string[]; literals: string[] };
type Checker = {
  parseDictKeys: (source: string) => Set<string>;
  loadDictKeys: () => Set<string>;
  collectCandidates: (file: string) => Candidates;
  isCovered: (value: string, keys: Set<string>) => boolean;
  approxMatches: (value: string, keys: Set<string>) => string[];
};

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const check = (await import(new URL("../scripts/i18n-check.mjs", import.meta.url).href)) as unknown as Checker;

test("前缀不算覆盖：长文案 key 不能把短文案照过", () => {
  const keys = check.parseDictKeys('"App 通知（无外部通道）": "App push (no external channel)",');
  assert.equal(check.isCovered("App 通知（无外部通道）", keys), true);
  // 当年 includes 兜底正是把这条放过：缺 "App 通知" 被更长的 key 命中
  assert.equal(check.isCovered("App 通知", keys), false);
});

test("首尾空格不算差异：源码切片与词典 key 两边都 trim", () => {
  const keys = check.parseDictKeys('" 条，判定 ": " items, judged ",');
  assert.equal(check.isCovered(" 条，判定 ", keys), true);
  assert.equal(check.isCovered("条，判定", keys), true);
  assert.equal(check.isCovered("条，判", keys), false);
});

test("占位符名字不同不算覆盖，只作为近似命中报告", () => {
  const keys = check.parseDictKeys('"形态：{list}": "Type: {list}",');
  // 运行时 t() 是 EN[zh] 精确查表，名字不同就回落中文，所以这条必须算缺
  assert.equal(check.isCovered("形态：{v}", keys), false);
  assert.deepEqual(check.approxMatches("形态：{v}", keys), ["形态：{list}"]);
  // 精确命中时不报近似；后缀不同则连近似都不是
  assert.deepEqual(check.approxMatches("形态：{list}", keys), []);
  assert.deepEqual(check.approxMatches("形态：{v} ×", keys), []);
});

test("数据类字面量只统计，不进必须命中的集合", () => {
  const { mustHit, literals } = check.collectCandidates(join(ROOT, "src/web/src/components/PushPanel.tsx"));
  assert.ok(literals.includes("黑五"), "PushPanel 的 keywords 常量应落在「仅统计」");
  assert.equal(mustHit.includes("黑五"), false, "数据字面量不该算作必须命中的文案");
});

test("词典里的注释掉的词条不算覆盖", () => {
  assert.deepEqual([...check.parseDictKeys('// "密码": "Password",\n"确定": "OK",')], ["确定"]);
  assert.deepEqual([...check.parseDictKeys('/* "密码": "Password", */\n"确定": "OK",')], ["确定"]);
  // stripComments 不能误伤 https:// 这种带空格的词条
  const urlKey = "https://你的公开推送服务/webhook";
  assert.ok(check.parseDictKeys(`"${urlKey}": "https://example.com/webhook",`).has(urlKey));
});

test("端到端：脚本进程 exit 0，并打出必须命中 / 仅统计两行", () => {
  const res = spawnSync(process.execPath, ["--no-warnings", "scripts/i18n-check.mjs", "--quiet"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /必须命中：\d+ 条，未覆盖 0 条/);
  assert.match(res.stdout, /仅统计：\d+ 条字面量/);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { test } from "node:test";

/**
 * `scripts/check-notification-icon.mjs` 自身的验收：现有资源必须过，满版不透明图必须挂。
 *
 * 为什么必须有这两条：一条只会打印百分比的脚本是恒绿护栏 —— 它的解码器写错了（比如 filter
 * 没解、IDAT 没拼接）照样输出「通过」，而 CI 会一直愉快地绿着。所以除了「现有资源 pass」，
 * 还要喂一张自己合成的、alpha 全 255 的 24×24 PNG，断言它确实被判失败。
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "check-notification-icon.mjs");

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 拼一个 chunk：长度 + 类型 + 数据 + CRC（CRC 覆盖类型与数据）。 */
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "latin1"), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** 合成一张 size×size、alpha 全为 alpha 的 8 位 RGBA PNG（每行 filter 0）。 */
function solidRgbaPng(size: number, alpha: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 6; // colorType RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const row = Buffer.alloc(1 + size * 4);
  row.fill(255, 1);
  for (let x = 0; x < size; x += 1) row[1 + x * 4 + 3] = alpha;
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function runCheck(args: string[]) {
  const result = spawnSync(process.execPath, ["--no-warnings", SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" });
  return { status: result.status, error: result.error as NodeJS.ErrnoException | undefined, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

test("现有通知小图标 ic_stat_radar 通过 check:icons", (t) => {
  const result = runCheck([]);
  if (result.error?.code === "EPERM") {
    t.skip("当前沙箱禁止带管道的子进程（EPERM），通知图标检查脚本端到端校验跳过");
    return;
  }
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /ic_stat_radar/);
});

test("alpha 全不透明的 24×24 图被判失败", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radar-icon-check-"));
  try {
    const png = join(dir, "opaque-24.png");
    writeFileSync(png, solidRgbaPng(24, 255));
    const result = runCheck(["--png", png, "--name", "test_solid"]);
    if (result.error?.code === "EPERM") {
      t.skip("当前沙箱禁止带管道的子进程（EPERM），通知图标检查脚本端到端校验跳过");
      return;
    }
    assert.notEqual(result.status, 0, "满版不透明的图没有被判失败：" + result.output);
    assert.match(result.output, /不透明/, result.output);
    assert.match(result.output, /test_solid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("合成图的不透明占比是 100%", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radar-icon-ratio-"));
  try {
    const png = join(dir, "opaque-24.png");
    writeFileSync(png, solidRgbaPng(24, 255));
    const result = runCheck(["--png", png, "--name", "test_solid"]);
    if (result.error?.code === "EPERM") {
      t.skip("当前沙箱禁止带管道的子进程（EPERM），通知图标检查脚本端到端校验跳过");
      return;
    }
    // 脚本打印的是「不透明 100.0%（全透明 0/576）」：既验证解码器数得对，也验证像素没算重。
    const measured = /不透明 (\d+\.\d+)%/.exec(result.output);
    assert.ok(measured, "输出里没有不透明占比：" + result.output);
    assert.equal(measured[1], "100.0", result.output);
    assert.match(result.output, /全透明 0\/576/, result.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

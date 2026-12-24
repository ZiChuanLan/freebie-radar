import assert from "node:assert/strict";
import { createServer } from "node:http";
import { lookup } from "node:dns/promises";
import { test } from "node:test";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";

process.env.SITE_MODE = "selfhost";
process.env.WEBHOOK_ALLOW_PRIVATE = "true";
const { postWebhook, webhookResponseFailure, WEBHOOK_RESPONSE_LIMIT } = await import("../src/server/webhook.ts");
const { WEBHOOK_CHANNEL_TYPES, getWebhookChannel } = await import("../src/shared/webhook-templates.ts");

test("Webhook socket 固定已解析 IP，保留 Host 与 Accept-Encoding: identity；禁止重定向，不转发校验密钥", async () => {
  const requests: { path: string; host: string; secret: string; acceptEncoding: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      requests.push({
        path: req.url!,
        host: req.headers.host!,
        secret: String(req.headers["x-radar-secret"]),
        acceptEncoding: String(req.headers["accept-encoding"]),
        body,
      });
      if (req.url === "/redirect") {
        res.writeHead(307, { location: "/stolen-secret" }); res.end();
      } else { res.writeHead(204); res.end(); }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://rebinding.invalid:${address.port}`;
  const resolver = (async () => [{ address: "127.0.0.1", family: 4 }]) as unknown as typeof lookup;
  try {
    await postWebhook(base + "/ok", "测试消息", "test-secret", resolver);
    assert.equal(requests[0]!.host, `rebinding.invalid:${address.port}`);
    assert.equal(requests[0]!.secret, "test-secret");
    assert.equal(requests[0]!.acceptEncoding, "identity");
    assert.equal((JSON.parse(requests[0]!.body) as { text: string }).text, "测试消息");
    await assert.rejects(postWebhook(base + "/redirect", "测试消息", "test-secret", resolver), /不允许重定向/);
    assert.deepEqual(requests.map((r) => r.path), ["/ok", "/redirect"]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("声明式响应体校验：覆盖 6 个内置渠道的真实协议契约（含 PushMe 纯文本、WxPusher data[]、钉钉数字/字符串 errcode、BOM）", async () => {
  const cases = [
    {
      type: "feishu" as const,
      okBodies: [
        '{"code":0,"msg":"success","data":{}}',
        '{"Extra":null,"StatusCode":0,"StatusMessage":"success"}',
        '\uFEFF{"code":0,"msg":"success"}',
      ],
      failCases: [
        { body: '{"code":19024,"msg":"Key Words Not Found"}', pattern: /飞书 返回业务失败（code=19024）：Key Words Not Found/ },
        { body: '{"StatusCode":19024,"StatusMessage":"Key Words Not Found"}', pattern: /飞书 返回业务失败（StatusCode=19024）：Key Words Not Found/ },
        { body: '\uFEFF{"code":19024,"msg":"BOM failure"}', pattern: /飞书 返回业务失败（code=19024）：BOM failure/ },
      ],
    },
    {
      type: "dingtalk" as const,
      okBodies: ['{"errcode":0,"errmsg":"ok"}', '{"errcode":"0","errmsg":"ok"}'],
      failCases: [
        { body: '{"errcode":310000,"errmsg":"keywords not in content"}', pattern: /钉钉 返回业务失败（errcode=310000）：keywords not in content/ },
        { body: '{"errcode":"310000","errmsg":"sign not match"}', pattern: /钉钉 返回业务失败（errcode="310000"）：sign not match/ },
        { body: '{"errcode":false,"errmsg":"not zero"}', pattern: /钉钉 返回业务失败（errcode=false）：not zero/ },
      ],
    },
    {
      type: "bark" as const,
      okBodies: ['{"code":200,"message":"success","timestamp":1700000000}'],
      failCases: [
        { body: '{"code":400,"message":"failed to get device token"}', pattern: /Bark 返回业务失败（code=400）：failed to get device token/ },
      ],
    },
    {
      type: "serverchan" as const,
      okBodies: ['{"code":0,"message":"","data":{"pushid":"1"}}'],
      failCases: [
        { body: '{"code":40001,"message":"sendkey 错误"}', pattern: /Server酱 返回业务失败（code=40001）：sendkey 错误/ },
      ],
    },
    {
      type: "wxpusher" as const,
      okBodies: [
        '{"code":1000,"msg":"处理成功","success":true,"data":[{"uid":"UID_1","code":1000,"status":"创建发送任务成功"}]}',
        '{"code":1000,"msg":"处理成功","success":true,"data":[]}',
        '{"code":1000,"msg":"处理成功","success":true,"data":null}',
      ],
      failCases: [
        { body: '{"code":1001,"msg":"appToken不存在","success":false,"data":null}', pattern: /WxPusher 返回业务失败（success=false）：appToken不存在/ },
        { body: '{"code":1001,"msg":"bad token","success":true}', pattern: /WxPusher 返回业务失败（code=1001）：bad token/ },
        {
          body: '{"code":1000,"msg":"处理成功","success":true,"data":[{"uid":"UID_1","code":1000,"status":"创建发送任务成功"},{"uid":"UID_2","code":1001,"status":"目标超限"}]}',
          pattern: /WxPusher 返回业务失败（data\[1\]\.code=1001）：目标超限/,
        },
      ],
    },
    {
      type: "pushme" as const,
      okBodies: [
        "success",
        "  success\n",
        "\uFEFFsuccess",
        '{"success":true}',
        '{"errcode":0,"errmsg":"ok"}',
        '{"errcode":"0","errmsg":"ok"}',
        '{"code":0,"msg":"ok"}',
      ],
      failCases: [
        { body: "请检查push_key是否正确!", pattern: /PushMe 返回业务失败：请检查push_key是否正确!/ },
        { body: "非法push_key!", pattern: /PushMe 返回业务失败：非法push_key!/ },
        { body: "ok", pattern: /PushMe 返回业务失败：ok/ },
        { body: "false", pattern: /PushMe 返回业务失败：false/ },
        { body: '{"success":false,"message":"push_key 无效"}', pattern: /PushMe 返回业务失败（success=false）：push_key 无效/ },
        { body: '{"success":"false"}', pattern: /PushMe 返回业务失败（success="false"）/ },
        { body: '{"errcode":1,"errmsg":"非法push_key!","code":1,"msg":"非法push_key!"}', pattern: /PushMe 返回业务失败（errcode=1）：非法push_key!/ },
        { body: '{"code":1,"msg":"非法push_key!"}', pattern: /PushMe 返回业务失败（code=1）：非法push_key!/ },
      ],
    },
  ];

  assert.deepEqual(
    cases.map((c) => c.type),
    WEBHOOK_CHANNEL_TYPES.filter((item) => getWebhookChannel(item.key).responseRule).map((item) => item.key),
  );

  let nextBody = "";
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(nextBody);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://rebinding.invalid:${address.port}`;
  const resolver = (async () => [{ address: "127.0.0.1", family: 4 }]) as unknown as typeof lookup;
  try {
    for (const c of cases) {
      for (const okBody of c.okBodies) {
        nextBody = okBody;
        assert.equal(webhookResponseFailure(c.type, okBody), null, `${c.type} ok: ${okBody}`);
        await postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: c.type });
      }
      for (const fail of c.failCases) {
        nextBody = fail.body;
        assert.match(String(webhookResponseFailure(c.type, fail.body)), fail.pattern, `${c.type} fail: ${fail.body}`);
        await assert.rejects(
          postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: c.type }),
          fail.pattern,
          `${c.type} postWebhook fail: ${fail.body}`,
        );
      }
    }

    // 异常超长失败字段值须截断，不挤掉真实失败原因且不放大错误串；detail 首尾空白顺手裁剪
    const hugeFieldBody = JSON.stringify({ code: "x".repeat(60_000), msg: "  real-reason\n" });
    const hugeFieldErr = webhookResponseFailure("feishu", hugeFieldBody);
    assert.ok(hugeFieldErr, "超长失败字段应判失败");
    assert.ok(hugeFieldErr!.length < 300, `错误串应被限长，实际 ${hugeFieldErr!.length}`);
    assert.ok(hugeFieldErr!.endsWith("：real-reason"), `应保留裁剪后的真实原因，实际 ${hugeFieldErr}`);

    const hugeItemErr = webhookResponseFailure(
      "wxpusher",
      JSON.stringify({ code: 1000, success: true, data: [{ code: "y".repeat(60_000), status: "  item-reason \n" }] }),
    );
    assert.ok(hugeItemErr && hugeItemErr.length < 300 && hugeItemErr.endsWith("：item-reason"));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("兼容护栏：空体 / 204 / JSON-only 渠道的非 JSON 与缺字段不误判失败；PushMe 仅空体放行", async () => {
  const checkedTypes = WEBHOOK_CHANNEL_TYPES
    .filter((item) => getWebhookChannel(item.key).responseRule)
    .map((item) => item.key);
  const jsonOnlyTypes = checkedTypes.filter((key) => !getWebhookChannel(key).responseRule?.plainTextOk);

  let nextStatus = 200;
  let nextBody = "";
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(nextStatus, { "content-type": "text/plain" });
      res.end(nextBody);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://rebinding.invalid:${address.port}`;
  const resolver = (async () => [{ address: "127.0.0.1", family: 4 }]) as unknown as typeof lookup;
  try {
    for (const type of checkedTypes) {
      nextStatus = 204; nextBody = "";
      await postWebhook(base + "/hook", "测试消息", "tok", resolver, { type });
      nextStatus = 200; nextBody = "";
      await postWebhook(base + "/hook", "测试消息", "tok", resolver, { type });
      nextStatus = 200; nextBody = '{"ok":true,"note":"custom-relay"}';
      await postWebhook(base + "/hook", "测试消息", "tok", resolver, { type });
    }
    for (const type of jsonOnlyTypes) {
      for (const body of ["ok", "[]", "null"]) {
        nextStatus = 200; nextBody = body;
        await postWebhook(base + "/hook", "测试消息", "tok", resolver, { type });
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("64 KiB 字节上限与 UTF-8 边界：精确按字节限制，超限（含尾部失败字段）按无法校验拒绝，多字节分包不乱码", async () => {
  let handler: (res: import("node:http").ServerResponse) => void = (res) => { res.writeHead(200); res.end(); };
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => handler(res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://rebinding.invalid:${address.port}`;
  const resolver = (async () => [{ address: "127.0.0.1", family: 4 }]) as unknown as typeof lookup;

  const makeExactJson = (prefix: string, suffix: string, targetBytes: number) => {
    const padLen = targetBytes - Buffer.byteLength(prefix + suffix, "utf8");
    assert.ok(padLen >= 0);
    return prefix + "x".repeat(padLen) + suffix;
  };

  try {
    // 1. 精确 65,536 字节（合法成功 & 合法失败均完整解析）
    const exactOk = makeExactJson('{"code":0,"pad":"', '"}', WEBHOOK_RESPONSE_LIMIT);
    assert.equal(Buffer.byteLength(exactOk, "utf8"), WEBHOOK_RESPONSE_LIMIT);
    handler = (res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(exactOk); };
    await postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" });

    const exactFail = makeExactJson('{"pad":"', '","code":19024,"msg":"tail-fail"}', WEBHOOK_RESPONSE_LIMIT);
    assert.equal(Buffer.byteLength(exactFail, "utf8"), WEBHOOK_RESPONSE_LIMIT);
    handler = (res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(exactFail); };
    await assert.rejects(
      postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" }),
      /飞书 返回业务失败（code=19024）：tail-fail/,
    );

    // 2. 65,537 字节（Content-Length 固定头 & chunked 流式，且失败字段位于 64 KiB 之后）：一律拒绝，不再放行
    const overOne = makeExactJson('{"code":0,"pad":"', '","StatusCode":19024}', WEBHOOK_RESPONSE_LIMIT + 1);
    assert.equal(Buffer.byteLength(overOne, "utf8"), WEBHOOK_RESPONSE_LIMIT + 1);
    handler = (res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(overOne)) });
      res.end(overOne);
    };
    await assert.rejects(
      postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" }),
      /飞书 响应体超过 65536 字节，无法完成业务状态校验/,
    );

    handler = (res) => {
      res.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" });
      res.write(overOne.slice(0, 32 * 1024));
      setTimeout(() => { res.end(overOne.slice(32 * 1024)); }, 5);
    };
    await assert.rejects(
      postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" }),
      /飞书 响应体超过 65536 字节，无法完成业务状态校验/,
    );

    // 3. UTF-8 字节边界（约 22,000 个汉字 = 66KB 字节，但 UTF-16 码元远小于 65536）：必须按字节拒绝
    const cjkOverBytes = `{"code":0,"pad":"${"中".repeat(22_000)}"}`;
    assert.ok(cjkOverBytes.length < WEBHOOK_RESPONSE_LIMIT, "UTF-16 码元应小于 65536");
    assert.ok(Buffer.byteLength(cjkOverBytes, "utf8") > WEBHOOK_RESPONSE_LIMIT, "UTF-8 字节应大于 65536");
    handler = (res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(cjkOverBytes); };
    await assert.rejects(
      postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" }),
      /飞书 响应体超过 65536 字节，无法完成业务状态校验/,
    );

    // 4. 多字节 UTF-8 汉字被 TCP 分包从字节中间劈开：拼接后正常解析
    const splitBuf = Buffer.from('{"code":19024,"msg":"中文边界错误"}', "utf8");
    const splitIdx = splitBuf.indexOf(Buffer.from("中", "utf8")) + 1;
    handler = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write(splitBuf.subarray(0, splitIdx));
      setTimeout(() => { res.end(splitBuf.subarray(splitIdx)); }, 5);
    };
    await assert.rejects(
      postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" }),
      /飞书 返回业务失败（code=19024）：中文边界错误/,
    );

    // 5. 响应中途提前断连（未发完声明字节）必须拒绝
    handler = (res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      res.write('{"code":19024');
      setTimeout(() => { res.destroy(); }, 5);
    };
    await assert.rejects(
      postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" }),
      /中断|aborted|ECONNRESET|socket hang up/i,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("压缩响应校验：gzip / deflate / br 均在 64 KiB 上限内解压校验，防解压炸弹并拒绝损坏或不支持编码", async () => {
  let nextStatus = 200;
  let nextHeaders: Record<string, string> = {};
  let nextPayload: Buffer = Buffer.alloc(0);
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(nextStatus, nextHeaders);
      res.end(nextPayload);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://rebinding.invalid:${address.port}`;
  const resolver = (async () => [{ address: "127.0.0.1", family: 4 }]) as unknown as typeof lookup;

  const encoders = [
    { encoding: "gzip", compress: (s: string) => gzipSync(Buffer.from(s, "utf8")) },
    { encoding: "x-gzip", compress: (s: string) => gzipSync(Buffer.from(s, "utf8")) },
    { encoding: "deflate", compress: (s: string) => deflateSync(Buffer.from(s, "utf8")) },
    { encoding: "br", compress: (s: string) => brotliCompressSync(Buffer.from(s, "utf8")) },
  ] as const;

  try {
    for (const { encoding, compress } of encoders) {
      // 压缩成功体 → 通过
      nextHeaders = { "content-type": "application/json", "content-encoding": encoding };
      nextPayload = compress('{"code":0,"msg":"success"}');
      await postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" });

      // 压缩业务失败体 → 识别并拒绝
      nextPayload = compress('{"code":19024,"msg":"compressed-denied"}');
      await assert.rejects(
        postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" }),
        /飞书 返回业务失败（code=19024）：compressed-denied/,
      );

      // PushMe 压缩纯文本失败 → 识别并拒绝
      nextHeaders = { "content-type": "text/plain", "content-encoding": encoding };
      nextPayload = compress("请检查push_key是否正确!");
      await assert.rejects(
        postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "pushme" }),
        /PushMe 返回业务失败：请检查push_key是否正确!/,
      );
    }

    // brotli 炸弹（压缩仅几十字节，解压 > 64 KiB）→ 拒绝
    const bombPayload = brotliCompressSync(Buffer.from(`{"code":0,"pad":"${"a".repeat(80 * 1024)}"}`, "utf8"));
    assert.ok(bombPayload.length < 1024, "brotli 压缩后应远小于 1KB");
    nextHeaders = { "content-type": "application/json", "content-encoding": "br" };
    nextPayload = bombPayload;
    await assert.rejects(
      postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" }),
      /飞书 响应体超过 65536 字节，无法完成业务状态校验/,
    );

    // 损坏 gzip 体 → 解压失败并拒绝
    nextHeaders = { "content-type": "application/json", "content-encoding": "gzip" };
    nextPayload = Buffer.from("not-valid-gzip-data", "utf8");
    await assert.rejects(
      postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" }),
      /飞书 响应体解压失败（gzip），无法完成业务状态校验/,
    );

    // 不支持的压缩编码 → 明确拒绝
    nextHeaders = { "content-type": "application/json", "content-encoding": "zstd" };
    nextPayload = Buffer.from("whatever", "utf8");
    await assert.rejects(
      postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" }),
      /飞书 返回了不支持的响应压缩格式（zstd），无法完成业务状态校验/,
    );

    // 空 0 字节响应即使带 content-encoding: gzip 也不误判
    nextHeaders = { "content-encoding": "gzip" };
    nextPayload = Buffer.alloc(0);
    await postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" });

    // Content-Encoding 含 identity 组合头（如 gzip, identity）可正常解压并识别业务失败；多层嵌套编码明确拒绝
    nextHeaders = { "content-type": "application/json", "content-encoding": "gzip, identity" };
    nextPayload = gzipSync(Buffer.from('{"code":19024,"msg":"combo-denied"}', "utf8"));
    await assert.rejects(
      postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" }),
      /飞书 返回业务失败（code=19024）：combo-denied/,
    );
    nextHeaders = { "content-type": "application/json", "content-encoding": "gzip, br" };
    nextPayload = Buffer.from("nested", "utf8");
    await assert.rejects(
      postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" }),
      /飞书 返回了不支持的响应压缩格式（gzip,br），无法完成业务状态校验/,
    );

    // HTTP 204 无响应体，即使带不支持的 Content-Encoding 也不误判失败
    nextStatus = 204;
    nextHeaders = { "content-encoding": "zstd" };
    nextPayload = Buffer.alloc(0);
    await postWebhook(base + "/hook", "测试消息", "tok", resolver, { type: "feishu" });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("未声明 responseRule 的渠道（generic / slack / discord）保持 2xx 即成功（不读响应体、不受超限/压缩影响）", async () => {
  const uncheckedTypes = WEBHOOK_CHANNEL_TYPES
    .filter((item) => !getWebhookChannel(item.key).responseRule)
    .map((item) => item.key);
  assert.deepEqual(uncheckedTypes, ["generic", "slack", "discord"]);

  const bigBad = gzipSync(Buffer.from(`{"success":false,"errcode":400,"code":500,"pad":"${"x".repeat(80 * 1024)}"}`));
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(bigBad);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://rebinding.invalid:${address.port}`;
  const resolver = (async () => [{ address: "127.0.0.1", family: 4 }]) as unknown as typeof lookup;
  try {
    for (const type of uncheckedTypes) {
      await postWebhook(base + "/hook", "测试消息", "app-token", resolver, { type });
    }
    await postWebhook(base + "/hook", "测试消息", "app-token", resolver);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

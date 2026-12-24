import assert from "node:assert/strict";
import { test } from "node:test";

const {
  botExposuresUrl,
  botFeedbackUrl,
  botFeedUrl,
  botPreferencesUrl,
  botWsUrl,
  botTokenManageUrl,
  buildBotAccessPrompt,
  buildMusePrompt,
} = await import("../src/web/src/lib/botAccess.ts");
const { WEBHOOK_CHANNEL_TYPES } = await import("../src/shared/webhook-templates.ts");

const BASE = "https://radar.example.com";

test("bot 接入端点按站点地址生成，并去掉末尾斜杠", () => {
  assert.equal(botFeedUrl(BASE), `${BASE}/api/bot/items`);
  assert.equal(botExposuresUrl(BASE), `${BASE}/api/bot/exposures`);
  assert.equal(botPreferencesUrl(BASE), `${BASE}/api/bot/preferences`);
  assert.equal(botFeedbackUrl(BASE), `${BASE}/api/bot/feedback`);
  assert.equal(botWsUrl(BASE), `${BASE}/api/push/ws`);
  assert.equal(botTokenManageUrl(BASE), `${BASE}/api/admin/bot-tokens`);
  assert.equal(botFeedUrl(`${BASE}/`), `${BASE}/api/bot/items`);
  assert.equal(botExposuresUrl(`${BASE}//`), `${BASE}/api/bot/exposures`);
  assert.equal(botPreferencesUrl(`${BASE}/`), `${BASE}/api/bot/preferences`);
  assert.equal(botFeedbackUrl(`${BASE}/`), `${BASE}/api/bot/feedback`);
  assert.equal(botWsUrl(`${BASE}///`), `${BASE}/api/push/ws`);
});

test("接入提示词给出 token 生成、feed 拉取、游标与 WS 四段契约", () => {
  const prompt = buildBotAccessPrompt(BASE, "generic");
  assert.ok(prompt.includes("POST " + botTokenManageUrl(BASE)));
  assert.ok(prompt.includes("GET " + botFeedUrl(BASE)));
  assert.ok(prompt.includes("/api/push/ws"));
  assert.ok(prompt.includes("1. 生成 bot token"));
  assert.ok(prompt.includes("2. 拉取条目"));
  assert.ok(prompt.includes("3. 消费与游标"));
  assert.ok(prompt.includes("4. 当前渠道"));
  assert.ok(prompt.includes("frbot_"));
  assert.ok(prompt.includes("{{source}}"));
});

test("切换渠道后提示词第 4 步带上该渠道的预置模板", () => {
  const generic = buildBotAccessPrompt(BASE, "generic");
  const feishu = buildBotAccessPrompt(BASE, "feishu");
  const feishuPreset = WEBHOOK_CHANNEL_TYPES.find((item) => item.key === "feishu")!;
  assert.notEqual(generic, feishu);
  assert.ok(feishu.includes(feishuPreset.template));
  assert.ok(feishu.includes("飞书"));
  assert.ok(!generic.includes(feishuPreset.template));
});

test("未知渠道类型回落通用 JSON，不抛错", () => {
  const fallback = buildBotAccessPrompt(BASE, "unknown" as "generic");
  assert.equal(fallback, buildBotAccessPrompt(BASE, "generic"));
});

test("密钥提示按渠道注册表 secretField 自动拼装，不硬编码点名其他渠道", () => {
  for (const build of [buildMusePrompt, buildBotAccessPrompt]) {
    const pushme = build(BASE, "pushme");
    assert.ok(pushme.includes("push_key"));
    assert.ok(pushme.includes("{{secret}}"));
    assert.ok(!pushme.includes("appToken"));
    assert.ok(!pushme.includes("WxPusher"));

    const wxpusher = build(BASE, "wxpusher");
    assert.ok(wxpusher.includes("appToken"));
    assert.ok(wxpusher.includes("{{secret}}"));
    assert.ok(!wxpusher.includes("push_key"));
    assert.ok(!wxpusher.includes("PushMe"));

    const feishu = build(BASE, "feishu");
    assert.ok(feishu.includes("X-Radar-Secret"));
    assert.ok(!feishu.includes("WxPusher"));
    assert.ok(!feishu.includes("PushMe"));
    assert.ok(!feishu.includes("push_key"));
    assert.ok(!feishu.includes("appToken"));
  }
});

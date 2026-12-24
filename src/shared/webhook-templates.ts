/**
 * 轻量单向 Webhook 渠道的声明式注册表（前端下拉预填 / 提示词生成 / 服务端投递与业务响应校验的唯一定义源）。
 *
 * 能力边界：只覆盖「静态 JSON POST + URL / Body / X-Radar-Secret 鉴权」的主流单向 Webhook；
 * 需要表单编码（如 Server酱 Turbo）、动态 HMAC 加签、自定义鉴权请求头或 OAuth 令牌刷新的渠道不纳入本表，
 * 长尾小众渠道通过 `generic`（通用 JSON）配合文档配方使用，不再无限扩枚举。
 *
 * 选类型只负责「预填一份能直接用的模板」并声明渠道元数据，用户仍可改模板；投递时以保存的模板为准，
 * 模板为空则按渠道类型回落预置模板。老配置既没有类型也没有模板 → 通用 JSON，
 * 发出与改造前逐字节一致的 {source, text, sentAt}。
 */

export type WebhookResponsePrimitive = boolean | number | string;

export type WebhookResponseExpect = {
  /** 响应 JSON 顶层或数组元素字段名；该字段不存在时不判失败（兼容 204 / 空体 / 自定义中转） */
  readonly field: string;
  /** 字段存在时必须严格等于该值（或命中数组中的任一值），否则判为业务失败 */
  readonly ok: WebhookResponsePrimitive | readonly WebhookResponsePrimitive[];
};

export type WebhookResponseArrayExpect = {
  /** 顶层数组字段名（如 WxPusher 的 "data"）；为空数组或非数组时跳过 */
  readonly arrayField: string;
  /** 非空数组中的每个对象元素必须满足的字段预期 */
  readonly expect: readonly WebhookResponseExpect[];
  /** 提取元素级失败原因的候选字段；省略时使用服务端默认候选表 */
  readonly messageFields?: readonly string[];
};

export type WebhookResponseRule = {
  readonly expect: readonly WebhookResponseExpect[];
  /** 提取顶层失败原因的候选字段；省略时使用服务端默认候选表 */
  readonly messageFields?: readonly string[];
  /** 针对响应体中非空目标数组逐项校验的规则（如 WxPusher data[].code） */
  readonly itemsExpect?: WebhookResponseArrayExpect;
  /**
   * 纯文本协议成功标识（如 PushMe 官方普通模式返回 "success"）。
   * 声明后：若 2xx 非空响应不是 JSON 对象，仅当 trim() 后严格等于该值才算成功，
   * 其余非空文本直接作为业务失败原因。
   */
  readonly plainTextOk?: string;
};

export type WebhookChannelPreset<K extends string = string> = {
  readonly key: K;
  readonly label: string;
  readonly hint: string;
  readonly template: string;
  /** Webhook 地址输入框的渠道级占位提示 */
  readonly urlPlaceholder?: string;
  /** 凭据需通过 {{secret}} 注入请求体时的业务字段名（如 appToken / push_key） */
  readonly secretField?: string;
  /** HTTP 2xx 时的响应体业务失败判定规则；省略则保持「2xx 即成功」 */
  readonly responseRule?: WebhookResponseRule;
};

export const WEBHOOK_CHANNEL_TYPES = [
  {
    key: "generic",
    label: "通用 JSON",
    hint: "POST {source, text, sentAt}",
    template: '{"source":"{{source}}","text":"{{text}}","sentAt":"{{sentAt}}"}',
  },
  {
    key: "feishu",
    label: "飞书",
    hint: "飞书自定义机器人 Webhook",
    template: '{"msg_type":"text","content":{"text":"{{text}}"}}',
    urlPlaceholder: "https://open.feishu.cn/open-apis/bot/v2/hook/...",
    responseRule: {
      expect: [
        { field: "code", ok: 0 },
        { field: "StatusCode", ok: 0 },
      ],
    },
  },
  {
    key: "dingtalk",
    label: "钉钉",
    hint: "钉钉自定义机器人 Webhook",
    template: '{"msgtype":"text","text":{"content":"{{text}}"}}',
    urlPlaceholder: "https://oapi.dingtalk.com/robot/send?access_token=...",
    responseRule: {
      expect: [{ field: "errcode", ok: [0, "0"] }],
    },
  },
  {
    key: "slack",
    label: "Slack",
    hint: "Slack Incoming Webhook",
    template: '{"text":"{{text}}"}',
    urlPlaceholder: "https://hooks.slack.com/services/...",
  },
  {
    key: "bark",
    label: "Bark",
    hint: "https://api.day.app/<设备密钥>",
    template: '{"title":"{{source}}","body":"{{text}}"}',
    urlPlaceholder: "https://api.day.app/<设备密钥>",
    responseRule: {
      expect: [{ field: "code", ok: 200 }],
    },
  },
  {
    key: "discord",
    label: "Discord",
    hint: "Discord Webhook URL",
    template: '{"content":"{{text}}","username":"{{source}}"}',
    urlPlaceholder: "https://discord.com/api/webhooks/...",
  },
  {
    key: "serverchan",
    label: "Server酱",
    hint: "Server酱³ JSON 推送接口",
    template: '{"title":"{{source}}","desp":"{{text}}"}',
    urlPlaceholder: "https://<uid>.push.ft07.com/send/<sendkey>.send",
    responseRule: {
      expect: [{ field: "code", ok: 0 }],
    },
  },
  {
    key: "wxpusher",
    label: "WxPusher",
    hint: "appToken 填到校验密钥，模板里补 topicIds / uids",
    template: '{"appToken":"{{secret}}","content":"{{text}}","summary":"{{source}}","contentType":1,"topicIds":[],"uids":[]}',
    urlPlaceholder: "https://wxpusher.zjiecode.com/api/send/message",
    secretField: "appToken",
    responseRule: {
      expect: [
        { field: "success", ok: true },
        { field: "code", ok: 1000 },
      ],
      itemsExpect: {
        arrayField: "data",
        expect: [{ field: "code", ok: 1000 }],
        messageFields: ["status", "msg", "message", "error", "info"],
      },
    },
  },
  {
    key: "pushme",
    label: "PushMe",
    hint: "https://push.i-i.me，push_key 填校验密钥",
    template: '{"push_key":"{{secret}}","title":"{{source}}","content":"{{text}}","type":"text"}',
    urlPlaceholder: "https://push.i-i.me",
    secretField: "push_key",
    responseRule: {
      plainTextOk: "success",
      expect: [
        { field: "success", ok: true },
        { field: "errcode", ok: [0, "0"] },
        { field: "code", ok: 0 },
      ],
    },
  },
] as const satisfies readonly WebhookChannelPreset[];

export type WebhookChannelType = (typeof WEBHOOK_CHANNEL_TYPES)[number]["key"];
export type WebhookChannelDescriptor = WebhookChannelPreset<WebhookChannelType>;

export const MAX_WEBHOOK_TEMPLATE_LENGTH = 4000;
export const WEBHOOK_PLACEHOLDER_NAMES = ["source", "text", "sentAt", "secret"] as const;

const CHANNEL_MAP: ReadonlyMap<string, WebhookChannelDescriptor> = new Map<string, WebhookChannelDescriptor>(
  WEBHOOK_CHANNEL_TYPES.map((item) => [item.key, item]),
);
const DEFAULT_CHANNEL: WebhookChannelDescriptor = WEBHOOK_CHANNEL_TYPES[0];
const PLACEHOLDER_PATTERN = /\{\{(source|text|sentAt|secret)\}\}/g;

export function isWebhookChannelType(value: unknown): value is WebhookChannelType {
  return typeof value === "string" && CHANNEL_MAP.has(value);
}

export function getWebhookChannel(type: unknown): WebhookChannelDescriptor {
  if (typeof type !== "string") return DEFAULT_CHANNEL;
  return CHANNEL_MAP.get(type) ?? DEFAULT_CHANNEL;
}

export function webhookPreset(type: WebhookChannelType): string {
  return getWebhookChannel(type).template;
}

export function validateWebhookTemplate(template: string): void {
  if (template.length > MAX_WEBHOOK_TEMPLATE_LENGTH) {
    throw new Error(`Webhook 模板最多 ${MAX_WEBHOOK_TEMPLATE_LENGTH} 字`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(template);
  } catch {
    throw new Error("Webhook 模板必须是合法 JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Webhook 模板根节点必须是 JSON 对象");
  }
}

/** 只替换 JSON 字符串值里的占位符，最终由 JSON.stringify 统一转义，引号/换行不会破坏报文。 */
function renderValue(value: unknown, ctx: Record<string, string>): unknown {
  if (typeof value === "string") return value.replace(PLACEHOLDER_PATTERN, (_, key: string) => ctx[key] ?? "");
  if (Array.isArray(value)) return value.map((item) => renderValue(item, ctx));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, item] of Object.entries(value)) out[key] = renderValue(item, ctx);
    return out;
  }
  return value;
}

export type WebhookPayloadOptions = {
  type?: WebhookChannelType;
  template?: string;
  secret?: string;
  source?: string;
  sentAt?: string;
};

export function buildWebhookPayload(text: string, options: WebhookPayloadOptions = {}): string {
  const type = isWebhookChannelType(options.type) ? options.type : "generic";
  const template = options.template?.trim() || webhookPreset(type);
  validateWebhookTemplate(template);
  const ctx: Record<string, string> = {
    source: options.source ?? "freebie-radar",
    text,
    sentAt: options.sentAt ?? new Date().toISOString(),
    secret: options.secret ?? "",
  };
  return JSON.stringify(renderValue(JSON.parse(template) as unknown, ctx));
}

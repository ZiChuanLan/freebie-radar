import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { config, isPublicSite } from "./config.ts";
import { isCloudMetadataAddress, isCloudMetadataHost } from "./cloud-metadata.ts";
import {
  buildWebhookPayload,
  getWebhookChannel,
  type WebhookChannelType,
  type WebhookResponseExpect,
} from "../shared/webhook-templates.ts";

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) blocked.addSubnet(network, prefix, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [network, prefix] of [["2001::", 32], ["2001:db8::", 32], ["2002::", 16]] as const) blocked.addSubnet(network, prefix, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) return globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
  return false;
}

export function validateWebhookUrl(raw: string, allowPrivate = !isPublicSite && config.webhookAllowPrivate): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("Webhook 地址无效"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || raw.length > 500) {
    throw new Error("Webhook 必须是无用户名、密码或片段的 HTTP(S) 地址");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isCloudMetadataHost(host)) throw new Error("Webhook 不允许指向云端元数据地址");
  if (!allowPrivate && (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || (isIP(host) && !isPublicAddress(host)))) {
    throw new Error("Webhook 不允许访问本机、内网或保留地址");
  }
  return url;
}

export type ResolvedAddress = { address: string; family: number };
export async function resolveWebhookTarget(url: URL, resolver = lookup, allowPrivate = !isPublicSite && config.webhookAllowPrivate): Promise<ResolvedAddress> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolver(host, { all: true, verbatim: true });
  if (addresses.some((a) => isCloudMetadataAddress(a.address))) {
    throw new Error("Webhook 不允许指向云端元数据地址");
  }
  if (!addresses.length || (!allowPrivate && addresses.some((a) => !isPublicAddress(a.address)))) {
    throw new Error("Webhook 域名解析到了内网或保留地址");
  }
  return addresses[0]!;
}

export const WEBHOOK_RESPONSE_LIMIT = 64 * 1024;
const ZLIB_CHUNK_SIZE = 16 * 1024;
const DEFAULT_RESPONSE_MESSAGE_FIELDS = ["message", "msg", "errmsg", "StatusMessage", "error", "info"] as const;
const DEFAULT_ITEM_MESSAGE_FIELDS = ["status", "message", "msg", "errmsg", "error", "info"] as const;

function matchesExpected(actual: unknown, ok: WebhookResponseExpect["ok"]): boolean {
  return Array.isArray(ok) ? ok.includes(actual as never) : actual === ok;
}

function clipDetail(text: string, maxChars = 200): string {
  const chars = Array.from(text);
  return chars.length > maxChars ? chars.slice(0, maxChars).join("") : text;
}

function formatFailedValue(value: unknown): string {
  return clipDetail(JSON.stringify(value) ?? String(value), 60);
}

function pickResponseDetail(record: Record<string, unknown>, fields: readonly string[]): string | undefined {
  const raw = fields
    .map((name) => (Object.hasOwn(record, name) ? record[name] : undefined))
    .find((value): value is string => typeof value === "string" && value.trim().length > 0);
  return raw?.trim();
}

/**
 * 声明式响应体业务失败判定：
 * - 飞书 / 钉钉 / Bark / Server酱³ / WxPusher / PushMe 在凭据错误或安全校验未通过时常仍返回 HTTP 200；
 * - 支持纯文本协议（如 PushMe 普通模式仅 "success" 为成功，其余非空文本为失败原因）、
 *   JSON 顶层字段（含多类型白名单如钉钉 0 / "0"）以及非空目标数组逐项校验（如 WxPusher data[].code）；
 * - 空体（含 204）、未声明规则的渠道，以及 JSON-only 渠道的非 JSON / 缺字段响应保持不误判失败。
 * 返回 null 表示未发现业务失败。
 */
export function webhookResponseFailure(type: WebhookChannelType | undefined, body: string): string | null {
  const channel = getWebhookChannel(type);
  const rule = channel.responseRule;
  if (!rule) return null;
  const trimmed = body.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return null;

  let parsed: unknown;
  let isJsonObject = false;
  try {
    parsed = JSON.parse(trimmed);
    isJsonObject = Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    isJsonObject = false;
  }

  if (!isJsonObject) {
    if (rule.plainTextOk !== undefined) {
      if (trimmed === rule.plainTextOk) return null;
      return `${channel.label} 返回业务失败：${clipDetail(trimmed)}`;
    }
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const failed = rule.expect.find((item) => Object.hasOwn(record, item.field) && !matchesExpected(record[item.field], item.ok));
  if (failed) {
    const detail = pickResponseDetail(record, rule.messageFields ?? DEFAULT_RESPONSE_MESSAGE_FIELDS);
    return `${channel.label} 返回业务失败（${failed.field}=${formatFailedValue(record[failed.field])}）${detail ? `：${clipDetail(detail)}` : ""}`;
  }

  if (rule.itemsExpect && Object.hasOwn(record, rule.itemsExpect.arrayField)) {
    const items = record[rule.itemsExpect.arrayField];
    if (Array.isArray(items) && items.length > 0) {
      const itemFields = rule.itemsExpect.messageFields ?? DEFAULT_ITEM_MESSAGE_FIELDS;
      for (let i = 0; i < items.length; i += 1) {
        const entry = items[i];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const itemRecord = entry as Record<string, unknown>;
        const itemFailed = rule.itemsExpect.expect.find(
          (item) => Object.hasOwn(itemRecord, item.field) && !matchesExpected(itemRecord[item.field], item.ok),
        );
        if (itemFailed) {
          const detail = pickResponseDetail(itemRecord, itemFields);
          return `${channel.label} 返回业务失败（${rule.itemsExpect.arrayField}[${i}].${itemFailed.field}=${formatFailedValue(itemRecord[itemFailed.field])}）${detail ? `：${clipDetail(detail)}` : ""}`;
        }
      }
    }
  }

  return null;
}

/**
 * 读取待校验的 2xx 响应体：
 * - 按字节（非 UTF-16 码元）严格限制 64 KiB，压缩前与解压后均受限；超限即拒绝（不静默判成功）；
 * - 支持对 gzip / x-gzip / deflate / br 在 64 KiB 上限内流式解压，拒绝不支持的压缩编码与损坏压缩流；
 * - 响应未完整结束（premature close）按读取中断拒绝。
 */
function readCheckedResponseBody(
  res: IncomingMessage,
  channelLabel: string,
  onDone: (err: Error | null, body?: string) => void,
): void {
  if (res.statusCode === 204) {
    onDone(null, "");
    res.destroy();
    return;
  }

  const oversizeError = () =>
    new Error(`${channelLabel} 响应体超过 ${WEBHOOK_RESPONSE_LIMIT} 字节，无法完成业务状态校验`);
  const truncatedStreamError = () =>
    new Error(`${channelLabel} 响应体读取中断，无法完成业务状态校验`);

  const contentLengthHeader = res.headers["content-length"];
  if (typeof contentLengthHeader === "string" && /^\d+$/.test(contentLengthHeader.trim())) {
    const declared = Number(contentLengthHeader.trim());
    if (declared > WEBHOOK_RESPONSE_LIMIT) {
      onDone(oversizeError());
      res.destroy();
      return;
    }
  }

  const rawEncoding = res.headers["content-encoding"];
  const encodingList = (Array.isArray(rawEncoding) ? rawEncoding.join(",") : (rawEncoding ?? ""))
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0 && part !== "identity");
  const encoding = encodingList.join(",");
  let decoder: ReturnType<typeof createGunzip> | ReturnType<typeof createInflate> | ReturnType<typeof createBrotliDecompress> | null = null;
  if (encoding) {
    if (encoding === "gzip" || encoding === "x-gzip") decoder = createGunzip({ chunkSize: ZLIB_CHUNK_SIZE });
    else if (encoding === "deflate") decoder = createInflate({ chunkSize: ZLIB_CHUNK_SIZE });
    else if (encoding === "br") decoder = createBrotliDecompress({ chunkSize: ZLIB_CHUNK_SIZE });
    else {
      onDone(new Error(`${channelLabel} 返回了不支持的响应压缩格式（${clipDetail(encoding, 40)}），无法完成业务状态校验`));
      res.destroy();
      return;
    }
  }

  let settled = false;
  const fail = (err: Error) => {
    if (settled) return;
    settled = true;
    onDone(err);
    decoder?.destroy();
    res.destroy();
  };
  const succeed = (text: string) => {
    if (settled) return;
    settled = true;
    onDone(null, text);
  };

  const chunks: Buffer[] = [];
  let rawBytes = 0;
  let decodedBytes = 0;

  if (decoder) {
    let resEnded = false;
    let decoderEnded = false;
    const tryFinish = () => {
      if (!resEnded || !decoderEnded) return;
      succeed(Buffer.concat(chunks, decodedBytes).toString("utf8"));
    };
    decoder.on("data", (chunk: Buffer) => {
      if (settled) return;
      decodedBytes += chunk.length;
      if (decodedBytes > WEBHOOK_RESPONSE_LIMIT) {
        fail(oversizeError());
        return;
      }
      chunks.push(chunk);
    });
    decoder.on("end", () => {
      if (settled) return;
      decoderEnded = true;
      tryFinish();
    });
    decoder.on("error", () => {
      fail(new Error(`${channelLabel} 响应体解压失败（${encoding}），无法完成业务状态校验`));
    });
    res.on("data", (chunk: Buffer) => {
      if (settled) return;
      rawBytes += chunk.length;
      if (rawBytes > WEBHOOK_RESPONSE_LIMIT) {
        fail(oversizeError());
        return;
      }
      decoder.write(chunk);
    });
    res.on("end", () => {
      if (settled) return;
      if (!res.complete) {
        fail(truncatedStreamError());
        return;
      }
      resEnded = true;
      if (rawBytes === 0) {
        decoder.destroy();
        succeed("");
        return;
      }
      if (decoderEnded) {
        tryFinish();
        return;
      }
      decoder.end();
    });
  } else {
    res.on("data", (chunk: Buffer) => {
      if (settled) return;
      rawBytes += chunk.length;
      if (rawBytes > WEBHOOK_RESPONSE_LIMIT) {
        fail(oversizeError());
        return;
      }
      chunks.push(chunk);
    });
    res.on("end", () => {
      if (settled) return;
      if (!res.complete) {
        fail(truncatedStreamError());
        return;
      }
      succeed(Buffer.concat(chunks, rawBytes).toString("utf8"));
    });
  }

  res.on("error", (err) => fail(err));
  res.on("close", () => {
    if (!settled && !res.complete) fail(truncatedStreamError());
  });
}

/** DNS validated once, then pinned in the actual socket lookup; redirects are never followed. */
export async function postWebhook(
  urlString: string,
  text: string,
  secret = "",
  resolver = lookup,
  options: { type?: WebhookChannelType; template?: string } = {},
): Promise<void> {
  const url = validateWebhookUrl(urlString);
  const channel = getWebhookChannel(options.type);
  const payload = buildWebhookPayload(text, { type: channel.key, template: options.template, secret });
  const signal = AbortSignal.timeout(15_000);
  const target = await Promise.race([
    resolveWebhookTarget(url, resolver),
    new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("Webhook DNS 查询超时")), { once: true })),
  ]);
  await new Promise<void>((resolve, reject) => {
    let done = false;
    const finishOk = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const finishErr = (err: unknown) => {
      if (done) return;
      done = true;
      reject(err);
    };
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(url, {
      method: "POST",
      agent: false,
      signal,
      headers: {
        "content-type": "application/json",
        "accept-encoding": "identity",
        ...(secret ? { "x-radar-secret": secret } : {}),
      },
      lookup: (_hostname, options, callback) => {
        if (options.all) {
          (callback as unknown as (err: null, addresses: ResolvedAddress[]) => void)(null, [target]);
        } else callback(null, target.address, target.family);
      },
    }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 200 && status < 300 && channel.responseRule) {
        readCheckedResponseBody(res, channel.label, (err, body = "") => {
          if (err) { finishErr(err); return; }
          const failure = webhookResponseFailure(channel.key, body);
          if (failure) finishErr(new Error(failure));
          else finishOk();
        });
        return;
      }
      if (status >= 200 && status < 300) finishOk();
      else finishErr(new Error(status >= 300 && status < 400 ? "Webhook 不允许重定向，请填写最终地址" : `Webhook 返回 ${status}`));
      res.destroy();
    });
    req.on("error", finishErr);
    req.end(payload);
  });
}

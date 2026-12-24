#!/usr/bin/env -S npx tsx
/**
 * Resource Radar (资源雷达) Model Context Protocol (MCP) Server.
 */

import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { RadarApiError, RadarClient } from "./client.ts";
import type { RadarClientOptions } from "./client.ts";
import { RADAR_PROMPTS, RADAR_RESOURCES, RADAR_TOOLS } from "./tools.ts";
import type { McpToolDefinition } from "./tools.ts";

export const MCP_SERVER_NAME = "resource-radar-mcp";
export const MCP_SERVER_VERSION = "1.15.0";
export const SUPPORTED_PROTOCOLS = ["2025-03-26", "2024-11-05"] as const;

export type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

export type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export type RadarMcpOptions = RadarClientOptions & {
  readOnly?: boolean;
  includeAdminTools?: boolean;
};

export class RadarMcpDispatcher {
  readonly client: RadarClient;
  private readonly readOnly: boolean;
  private readonly includeAdminTools: boolean;

  constructor(opts: RadarMcpOptions = {}) {
    this.client = new RadarClient(opts);
    this.readOnly = opts.readOnly ?? (process.env.RADAR_MCP_READONLY === "1" || process.env.RADAR_MCP_READONLY === "true");
    const envAdminTools = process.env.RADAR_MCP_ADMIN_TOOLS;
    this.includeAdminTools =
      opts.includeAdminTools ??
      (envAdminTools === "1" || envAdminTools === "true"
        ? true
        : envAdminTools === "0" || envAdminTools === "false"
          ? false
          : true);
  }

  visibleTools(): McpToolDefinition[] {
    return RADAR_TOOLS.filter((tool) => {
      if (tool.adminOnly && !this.includeAdminTools) return false;
      if (this.readOnly && tool.annotations.readOnlyHint !== true) return false;
      return true;
    });
  }

  async dispatch(msg: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC request" },
      };
    }

    const isNotification = msg.id === undefined;
    const id = msg.id ?? null;
    const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;

    if (msg.method.startsWith("notifications/")) return null;

    try {
      switch (msg.method) {
        case "initialize": {
          const clientProto = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
          const negotiated = (SUPPORTED_PROTOCOLS as readonly string[]).includes(clientProto)
            ? clientProto
            : SUPPORTED_PROTOCOLS[0];
          return isNotification
            ? null
            : {
                jsonrpc: "2.0",
                id,
                result: {
                  protocolVersion: negotiated,
                  capabilities: {
                    tools: { listChanged: false },
                    resources: { subscribe: false, listChanged: false },
                    prompts: { listChanged: false },
                  },
                  serverInfo: {
                    name: MCP_SERVER_NAME,
                    version: MCP_SERVER_VERSION,
                  },
                  instructions:
                    "Resource Radar (资源雷达) MCP Server. Call `radar_overview` first to inspect categories/channels/stats, `radar_search_items` (supports `since: '24h' | '7d'` and `compact: true`) to query items, `radar_hot_clusters` for trending clusters, and `radar_external_search` for federated external providers.",
                },
              };
        }

        case "ping":
          return isNotification ? null : { jsonrpc: "2.0", id, result: {} };

        case "tools/list": {
          const tools = this.visibleTools().map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
            annotations: t.annotations,
          }));
          return isNotification ? null : { jsonrpc: "2.0", id, result: { tools } };
        }

        case "tools/call": {
          const name = typeof params.name === "string" ? params.name : "";
          const tool = this.visibleTools().find((t) => t.name === name);
          if (!tool) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: `Unknown or disabled tool: ${name}` },
            };
          }
          const toolArgs =
            params.arguments && typeof params.arguments === "object"
              ? (params.arguments as Record<string, unknown>)
              : {};
          try {
            const payload = await tool.handler(this.client, toolArgs);
            const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
            return isNotification
              ? null
              : {
                  jsonrpc: "2.0",
                  id,
                  result: {
                    content: [{ type: "text", text }],
                    isError: false,
                  },
                };
          } catch (err) {
            const errPayload =
              err instanceof RadarApiError
                ? { error: err.message, status: err.status, details: err.details }
                : { error: err instanceof Error ? err.message : String(err) };
            return isNotification
              ? null
              : {
                  jsonrpc: "2.0",
                  id,
                  result: {
                    content: [{ type: "text", text: JSON.stringify(errPayload, null, 2) }],
                    isError: true,
                  },
                };
          }
        }

        case "resources/list": {
          const resources = RADAR_RESOURCES.map((r) => ({
            uri: r.uri,
            name: r.name,
            description: r.description,
            mimeType: r.mimeType,
          }));
          return isNotification ? null : { jsonrpc: "2.0", id, result: { resources } };
        }

        case "resources/read": {
          const uri = typeof params.uri === "string" ? params.uri : "";
          const res = RADAR_RESOURCES.find((r) => r.uri === uri);
          if (!res) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: `Unknown resource URI: ${uri}` },
            };
          }
          const data = await res.read(this.client);
          return isNotification
            ? null
            : {
                jsonrpc: "2.0",
                id,
                result: {
                  contents: [
                    {
                      uri: res.uri,
                      mimeType: res.mimeType,
                      text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
                    },
                  ],
                },
              };
        }

        case "prompts/list": {
          const prompts = RADAR_PROMPTS.map((p) => ({
            name: p.name,
            description: p.description,
            arguments: p.arguments ?? [],
          }));
          return isNotification ? null : { jsonrpc: "2.0", id, result: { prompts } };
        }

        case "prompts/get": {
          const name = typeof params.name === "string" ? params.name : "";
          const prompt = RADAR_PROMPTS.find((p) => p.name === name);
          if (!prompt) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: `Unknown prompt: ${name}` },
            };
          }
          const rawArgs =
            params.arguments && typeof params.arguments === "object"
              ? (params.arguments as Record<string, unknown>)
              : {};
          const strArgs: Record<string, string> = {};
          for (const [k, v] of Object.entries(rawArgs)) {
            if (v !== undefined && v !== null) strArgs[k] = String(v);
          }
          return isNotification ? null : { jsonrpc: "2.0", id, result: prompt.render(strArgs) };
        }

        default:
          return isNotification
            ? null
            : {
                jsonrpc: "2.0",
                id,
                error: { code: -32601, message: `Method not found: ${msg.method}` },
              };
      }
    } catch (err) {
      return isNotification
        ? null
        : {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : String(err),
            },
          };
    }
  }
}

function constantTimeBearerMatch(header: string | undefined, expectedToken: string): boolean {
  if (!header) return false;
  const prefix = "Bearer ";
  if (!header.startsWith(prefix)) return false;
  const actual = Buffer.from(header.slice(prefix.length).trim(), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export function startStdioServer(dispatcher: RadarMcpDispatcher): void {
  let buffer: Buffer = Buffer.alloc(0);

  const writeMessage = (payload: unknown, useContentLength: boolean) => {
    const json = JSON.stringify(payload);
    if (useContentLength) {
      const byteLen = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const handlePayload = async (rawJson: string, useContentLength: boolean) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      writeMessage(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
        useContentLength,
      );
      return;
    }

    if (Array.isArray(parsed)) {
      const responses = (
        await Promise.all(parsed.map((item) => dispatcher.dispatch(item as JsonRpcRequest)))
      ).filter((r): r is JsonRpcResponse => r !== null);
      if (responses.length > 0) writeMessage(responses, useContentLength);
      return;
    }

    const resp = await dispatcher.dispatch(parsed as JsonRpcRequest);
    if (resp !== null) writeMessage(resp, useContentLength);
  };

  const drainBuffer = () => {
    while (buffer.length > 0) {
      let lead = 0;
      while (lead < buffer.length && (buffer[lead] === 0x0d || buffer[lead] === 0x0a || buffer[lead] === 0x20)) {
        lead += 1;
      }
      if (lead > 0) buffer = buffer.subarray(lead);
      if (buffer.length === 0) return;

      const headAscii = buffer.subarray(0, Math.min(buffer.length, 32)).toString("ascii").toLowerCase();
      if (headAscii.startsWith("content-length:")) {
        let sepIdx = buffer.indexOf("\r\n\r\n");
        let sepLen = 4;
        if (sepIdx === -1) {
          sepIdx = buffer.indexOf("\n\n");
          sepLen = 2;
        }
        if (sepIdx === -1) return;
        const headerBlock = buffer.subarray(0, sepIdx).toString("ascii");
        const match = /content-length:\s*(\d+)/i.exec(headerBlock);
        if (!match) {
          buffer = buffer.subarray(sepIdx + sepLen);
          continue;
        }
        const contentLen = Number(match[1]);
        const bodyStart = sepIdx + sepLen;
        if (buffer.length < bodyStart + contentLen) return;
        const rawBody = buffer.subarray(bodyStart, bodyStart + contentLen).toString("utf8");
        buffer = buffer.subarray(bodyStart + contentLen);
        void handlePayload(rawBody, true);
      } else {
        const nlIdx = buffer.indexOf(0x0a);
        if (nlIdx === -1) return;
        const line = buffer.subarray(0, nlIdx).toString("utf8").trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (line) void handlePayload(line, false);
      }
    }
  };

  process.stdin.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    drainBuffer();
  });
}

export function createHttpMcpServer(
  dispatcher: RadarMcpDispatcher,
  opts: { bearerToken?: string; maxBodyBytes?: number } = {},
): http.Server {
  const bearer = (opts.bearerToken ?? process.env.RADAR_MCP_BEARER_TOKEN ?? "").trim();
  const maxBodyBytes = opts.maxBodyBytes ?? 1_048_576;

  return http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && reqUrl.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          name: MCP_SERVER_NAME,
          version: MCP_SERVER_VERSION,
          targetBaseUrl: dispatcher.client.baseUrl,
        }),
      );
      return;
    }

    if (reqUrl.pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    if (bearer && !constantTimeBearerMatch(req.headers.authorization, bearer)) {
      res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Unauthorized MCP client" }));
      return;
    }

    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET") {
      const accept = req.headers.accept ?? "";
      if (accept.includes("text/event-stream")) {
        res.writeHead(405, { Allow: "POST, DELETE", "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Standalone GET SSE stream not required; send JSON-RPC POST /mcp" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION, endpoint: "/mcp" }));
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, GET, DELETE", "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > maxBodyBytes) {
        aborted = true;
        res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Payload too large" }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });

    req.on("end", async () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
        return;
      }

      if (Array.isArray(parsed)) {
        const responses = (
          await Promise.all(parsed.map((m) => dispatcher.dispatch(m as JsonRpcRequest)))
        ).filter((r): r is JsonRpcResponse => r !== null);
        if (responses.length === 0) {
          res.writeHead(202);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(responses));
        return;
      }

      const out = await dispatcher.dispatch(parsed as JsonRpcRequest);
      if (out === null) {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(out));
    });
  });
}

function parseCliArgs(argv: readonly string[]) {
  const out: {
    transport: "stdio" | "http";
    host: string;
    port: number;
    baseUrl?: string;
    readOnly?: boolean;
    noAdminTools?: boolean;
    help?: boolean;
  } = {
    transport: process.env.RADAR_MCP_TRANSPORT === "http" ? "http" : "stdio",
    host: process.env.RADAR_MCP_HOST ?? "127.0.0.1",
    port: Number(process.env.RADAR_MCP_PORT ?? 8789),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--http") out.transport = "http";
    else if (arg === "--stdio") out.transport = "stdio";
    else if (arg === "--transport" && argv[i + 1]) {
      out.transport = argv[i + 1] === "http" ? "http" : "stdio";
      i += 1;
    } else if (arg === "--host" && argv[i + 1]) {
      out.host = argv[i + 1]!;
      i += 1;
    } else if (arg === "--port" && argv[i + 1]) {
      out.port = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--base-url" && argv[i + 1]) {
      out.baseUrl = argv[i + 1];
      i += 1;
    } else if (arg === "--read-only") {
      out.readOnly = true;
    } else if (arg === "--no-admin-tools") {
      out.noAdminTools = true;
    }
  }
  return out;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    process.stderr.write(
      `Resource Radar MCP Server (${MCP_SERVER_VERSION})\n` +
        `Usage: tsx mcp/server.ts [--stdio | --http] [--host 127.0.0.1] [--port 8789] [--base-url http://127.0.0.1:8788] [--read-only] [--no-admin-tools]\n`,
    );
    process.exit(0);
  }

  const dispatcher = new RadarMcpDispatcher({
    baseUrl: cli.baseUrl,
    readOnly: cli.readOnly,
    includeAdminTools: cli.noAdminTools ? false : undefined,
  });

  if (cli.transport === "http") {
    const isLoopback = cli.host === "127.0.0.1" || cli.host === "::1" || cli.host === "localhost";
    if (!isLoopback && !(process.env.RADAR_MCP_BEARER_TOKEN ?? "").trim()) {
      process.stderr.write(
        "ERROR: Non-loopback HTTP binding requires RADAR_MCP_BEARER_TOKEN to protect your Resource Radar credentials.\n",
      );
      process.exit(1);
    }
    const srv = createHttpMcpServer(dispatcher);
    srv.listen(cli.port, cli.host, () => {
      process.stderr.write(
        `[${MCP_SERVER_NAME}] Streamable HTTP MCP listening on http://${cli.host}:${cli.port}/mcp -> ${dispatcher.client.baseUrl}\n`,
      );
    });
  } else {
    startStdioServer(dispatcher);
  }
}

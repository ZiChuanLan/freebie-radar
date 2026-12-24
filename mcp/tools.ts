/**
 * Complete Resource Radar (资源雷达) MCP Tool, Resource & Prompt Registry.
 */

import { compactItem, RadarApiError, RadarClient, resolveSince } from "./client.ts";

export type ToolAnnotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type JsonSchema = {
  type: "object";
  properties: Record<string, unknown>;
  required?: readonly string[];
  additionalProperties?: boolean;
};

export type McpToolDefinition = {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: ToolAnnotations;
  adminOnly?: boolean;
  handler: (client: RadarClient, args: Record<string, unknown>) => Promise<unknown>;
};

export type McpResourceDefinition = {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  read: (client: RadarClient) => Promise<unknown>;
};

export type McpPromptDefinition = {
  name: string;
  description: string;
  arguments?: Array<{ name: string; description: string; required?: boolean }>;
  render: (args: Record<string, string>) => {
    description: string;
    messages: Array<{ role: "user"; content: { type: "text"; text: string } }>;
  };
};

function asStr(v: unknown): string | undefined {
  if (typeof v === "string") {
    const t = v.trim();
    return t.length > 0 ? t : undefined;
  }
  if (Array.isArray(v)) {
    const joined = v.map((x) => String(x).trim()).filter(Boolean).join(",");
    return joined.length > 0 ? joined : undefined;
  }
  return undefined;
}

function asNum(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function asBool(v: unknown, fallback?: boolean): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (v === "1" || v === "true") return true;
  if (v === "0" || v === "false") return false;
  return fallback;
}

function asIntArray(v: unknown): number[] {
  if (Array.isArray(v)) {
    return v.map((x) => Number(x)).filter((n) => Number.isSafeInteger(n) && n > 0);
  }
  if (typeof v === "string") {
    return v
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isSafeInteger(n) && n > 0);
  }
  return [];
}

function projectItemsPayload(raw: unknown, compact: boolean, summaryMaxChars: number): unknown {
  if (!compact || !raw || typeof raw !== "object") return raw;
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.items)) {
    return {
      ...obj,
      items: obj.items.map((it) => compactItem(it, summaryMaxChars)),
    };
  }
  return raw;
}

export const RADAR_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "radar_overview",
    description:
      "Fetch Resource Radar site overview in a single call: active/24h item counts & price distribution (/api/stats), full category/kind/obtain/channel taxonomy (/api/taxonomy), and site mode/capabilities (/api/site/bootstrap). Call this first when exploring unfamiliar categories or channels.",
    annotations: { title: "Site Stats & Taxonomy Overview", readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        includeStats: { type: "boolean", description: "Include /api/stats (default: true)" },
        includeTaxonomy: { type: "boolean", description: "Include /api/taxonomy categories, kinds, channels, obtain modes (default: true)" },
        includeBootstrap: { type: "boolean", description: "Include /api/site/bootstrap site mode & auth capabilities (default: false)" },
      },
    },
    handler: async (client, args) => {
      const incStats = asBool(args.includeStats, true) ?? true;
      const incTax = asBool(args.includeTaxonomy, true) ?? true;
      const incBoot = asBool(args.includeBootstrap, false) ?? false;
      const out: Record<string, unknown> = { baseUrl: client.baseUrl };
      const tasks: Array<Promise<void>> = [];
      if (incStats) tasks.push(client.request({ path: "/api/stats" }).then((r) => { out.stats = r; }));
      if (incTax) tasks.push(client.request({ path: "/api/taxonomy" }).then((r) => { out.taxonomy = r; }));
      if (incBoot) {
        tasks.push(
          client
            .request({ path: "/api/site/bootstrap" })
            .then((r) => { out.bootstrap = r; })
            .catch(() => { out.bootstrap = null; }),
        );
      }
      await Promise.all(tasks);
      return out;
    },
  },

  {
    name: "radar_search_items",
    description:
      "Search and filter Resource Radar items (/api/items) across 116+ sources, 28 categories (ai, cloud, dev, opensource, software, game, vps, finance, stock, news, hardware, security, etc.) and 6 kinds (freebie, deal, opensource, news, info, noise). Supports relative `since` shorthands like '6h', '24h', '7d' and token-saving `compact` projection.",
    annotations: { title: "Search & Filter Radar Items", readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Keyword substring matching title or summary" },
        category: {
          oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description: "Category key(s), comma-separated or array (e.g. 'ai,opensource,dev' or 'finance,stock,news')",
        },
        excludeCategory: {
          oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description: "Categories to exclude (e.g. 'pan,lottery,invite,carpool,trade')",
        },
        kind: {
          oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description: "Content kind(s): freebie, deal, opensource, news, info, noise",
        },
        channel: { type: "string", description: "Preset channel key from /api/taxonomy" },
        source: { type: "string", description: "Filter by exact source_id (e.g. 'github-trending', 'linuxdo-latest')" },
        tag: { type: "string", description: "Exact tag match inside items.tags JSON array" },
        obtain: {
          oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description: "Obtain method(s), e.g. 'direct,code,register,apply,lottery'",
        },
        lang: { type: "string", enum: ["zh", "en"], description: "Filter by title language (zh or en)" },
        minScore: { type: "number", description: "Minimum quality score (0-100)" },
        since: {
          type: "string",
          description: "ISO-8601 timestamp OR relative shorthand ('30m', '6h', '24h', '3d', '7d')",
        },
        unexpired: { type: "boolean", description: "Only currently unexpired items within freshness window" },
        maxAgeDays: { type: "number", description: "Freshness cap in days when unexpired=true (default 14)" },
        freeOnly: { type: "boolean", description: "Only 100% free items (is_free=1 or price=0)" },
        maxPrice: { type: "number", description: "Maximum price threshold" },
        expiring: { type: "boolean", description: "Only items expiring within 3 days" },
        hasCodes: { type: "boolean", description: "Only items containing extracted redemption/promo codes" },
        aiOnly: { type: "boolean", description: "Only items explicitly approved by AI grading (ai_keep=1)" },
        hideRejected: { type: "boolean", description: "Exclude AI-rejected items (default: true)" },
        starred: { type: "boolean", description: "Only starred items" },
        unread: { type: "boolean", description: "Only unread items" },
        subscribed: { type: "boolean", description: "Only items matching user subscription keywords" },
        merge: { type: "boolean", description: "Deduplicate cross-source clusters by title_key (default: true)" },
        personal: { type: "boolean", description: "Apply personal preference score multiplier when sort='score'" },
        status: { type: "string", enum: ["active", "ignored", "expired", "review", "all"], description: "Item status (non-active requires adminView)" },
        adminView: { type: "boolean", description: "Authenticate with RADAR_ADMIN_TOKEN to inspect review/expired/blocked items" },
        includeBlocked: { type: "boolean", description: "Include block-rule matched items (requires admin/session)" },
        sort: { type: "string", enum: ["newest", "score", "oldest", "expiring", "price_asc"], description: "Sort order (default: newest)" },
        limit: { type: "number", description: "Items to return (1-200, default: 30)" },
        offset: { type: "number", description: "Pagination offset (default: 0)" },
        compact: { type: "boolean", description: "Project items to token-efficient fields (default: true)" },
        summaryMaxChars: { type: "number", description: "Max summary chars in compact mode (default: 240)" },
      },
    },
    handler: async (client, args) => {
      const compact = asBool(args.compact, true) ?? true;
      const summaryMaxChars = asNum(args.summaryMaxChars) ?? 240;
      const hideRejected = asBool(args.hideRejected, true);
      const merge = asBool(args.merge);
      const limit = Math.min(Math.max(Math.floor(asNum(args.limit) ?? 30), 1), 200);
      const offset = Math.max(Math.floor(asNum(args.offset) ?? 0), 0);
      const adminView = asBool(args.adminView, false) ?? false;

      const raw = await client.request({
        path: "/api/items",
        useAdminOnPublic: adminView,
        query: {
          search: asStr(args.search),
          category: asStr(args.category),
          excludeCategory: asStr(args.excludeCategory),
          kind: asStr(args.kind),
          channel: asStr(args.channel),
          source: asStr(args.source),
          tag: asStr(args.tag),
          obtain: asStr(args.obtain),
          lang: asStr(args.lang),
          minScore: asNum(args.minScore),
          since: resolveSince(asStr(args.since)),
          unexpired: asBool(args.unexpired),
          maxAgeDays: asNum(args.maxAgeDays),
          freeOnly: asBool(args.freeOnly),
          maxPrice: asNum(args.maxPrice),
          expiring: asBool(args.expiring),
          hasCodes: asBool(args.hasCodes),
          aiOnly: asBool(args.aiOnly),
          hideRejected,
          starred: asBool(args.starred),
          unread: asBool(args.unread),
          subscribed: asBool(args.subscribed),
          merge,
          personal: asBool(args.personal),
          status: asStr(args.status),
          includeBlocked: asBool(args.includeBlocked),
          sort: asStr(args.sort),
          limit,
          offset,
        },
      });
      return projectItemsPayload(raw, compact, summaryMaxChars);
    },
  },

  {
    name: "radar_get_item",
    description:
      "Retrieve full details of a specific item (/api/items/:id), including full summary, extracted codes, AI review rationale, and optional cross-source related/duplicate items (/api/items/:id/related) in one call.",
    annotations: { title: "Get Full Item & Related Cluster", readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "number", description: "Numeric item ID" },
        includeRelated: { type: "boolean", description: "Also fetch /api/items/:id/related cross-source cluster items (default: true)" },
        adminView: { type: "boolean", description: "Use RADAR_ADMIN_TOKEN if inspecting non-active items" },
      },
    },
    handler: async (client, args) => {
      const id = asNum(args.id);
      if (!id || !Number.isSafeInteger(id) || id < 1) throw new RadarApiError(400, "id must be a positive integer");
      const incRel = asBool(args.includeRelated, true) ?? true;
      const adminView = asBool(args.adminView, false) ?? false;
      const item = await client.request({ path: `/api/items/${id}`, useAdminOnPublic: adminView });
      if (!incRel) return { item };
      const related = await client.request({ path: `/api/items/${id}/related`, useAdminOnPublic: adminView }).catch(() => null);
      return { item, related };
    },
  },

  {
    name: "radar_hot_clusters",
    description:
      "Get trending topic clusters, hot keywords, and multi-source velocity bursts (/api/hot) over a configurable time window (e.g. 6, 12, 24, 48, 72, 168 hours).",
    annotations: { title: "Hot Topic Clusters", readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        hours: { type: "number", description: "Lookback window in hours (default: 24)" },
        scope: { type: "string", description: "Optional scope filter (e.g. 'all', 'freebie', 'news', or channel key)" },
        maxClusters: { type: "number", description: "Cap returned clusters to save context tokens (default: 25)" },
      },
    },
    handler: async (client, args) => {
      const hours = asNum(args.hours) ?? 24;
      const maxClusters = Math.min(Math.max(Math.floor(asNum(args.maxClusters) ?? 25), 1), 100);
      const raw = await client.request<Record<string, unknown>>({
        path: "/api/hot",
        query: { hours, scope: asStr(args.scope) },
      });
      if (raw && typeof raw === "object" && Array.isArray(raw.clusters) && raw.clusters.length > maxClusters) {
        return { ...raw, totalClusters: raw.clusters.length, clusters: raw.clusters.slice(0, maxClusters) };
      }
      return raw;
    },
  },

  {
    name: "radar_digests",
    description:
      "List recent daily/weekly digest archives (/api/digests) or read a specific digest by key (/api/digests/:key, where daily key is 'YYYY-MM-DD' and weekly key is 'YYYY-MM-DD~MM-DD'). Set key='latest' to automatically load the newest archived digest.",
    annotations: { title: "Daily & Weekly Digests", readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Omit to list archives; pass 'latest', 'YYYY-MM-DD', or 'YYYY-MM-DD~MM-DD' to read full digest" },
        compact: { type: "boolean", description: "Compact item fields when reading a specific digest (default: true)" },
      },
    },
    handler: async (client, args) => {
      const key = asStr(args.key);
      const compact = asBool(args.compact, true) ?? true;
      if (!key) return client.request({ path: "/api/digests" });
      let targetKey = key;
      if (key === "latest") {
        const list = await client.request<{ digests?: Array<{ date?: string }> }>({ path: "/api/digests" });
        const first = list?.digests?.[0]?.date;
        if (!first) return { digests: [], message: "No digests archived yet." };
        targetKey = first;
      }
      const detail = await client.request<Record<string, unknown>>({
        path: `/api/digests/${encodeURIComponent(targetKey)}`,
      });
      return projectItemsPayload(detail, compact, 240);
    },
  },

  {
    name: "radar_sources",
    description:
      "Inspect Resource Radar data sources (/api/sources) and optional N-day source yield/approval quality metrics (/api/source-quality).",
    annotations: { title: "Data Sources & Quality Metrics", readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        includeQuality: { type: "boolean", description: "Include /api/source-quality report (default: true)" },
        qualityDays: { type: "number", description: "Lookback days for source quality (1-90, default: 7)" },
        search: { type: "string", description: "Optional substring filter on source id/name/category" },
        onlyEnabled: { type: "boolean", description: "Filter to enabled sources only" },
      },
    },
    handler: async (client, args) => {
      const incQual = asBool(args.includeQuality, true) ?? true;
      const days = Math.min(Math.max(Math.round(asNum(args.qualityDays) ?? 7), 1), 90);
      const kw = asStr(args.search)?.toLowerCase();
      const onlyEnabled = asBool(args.onlyEnabled, false) ?? false;

      const [sourcesRes, qualRes] = await Promise.all([
        client.request<Record<string, unknown>>({ path: "/api/sources", useAdminOnPublic: client.hasAdminToken() }),
        incQual ? client.request<Record<string, unknown>>({ path: "/api/source-quality", query: { days } }).catch(() => null) : Promise.resolve(null),
      ]);

      let sourcesList = Array.isArray(sourcesRes?.sources)
        ? (sourcesRes.sources as Array<Record<string, unknown>>)
        : Array.isArray(sourcesRes)
          ? (sourcesRes as Array<Record<string, unknown>>)
          : [];
      if (onlyEnabled) sourcesList = sourcesList.filter((s) => s.enabled !== false && s.enabled !== 0);
      if (kw) {
        sourcesList = sourcesList.filter((s) =>
          `${String(s.id ?? "")} ${String(s.name ?? "")} ${String(s.category ?? "")}`.toLowerCase().includes(kw),
        );
      }
      return {
        count: sourcesList.length,
        sources: sourcesList,
        ...(qualRes ? { quality: qualRes } : {}),
      };
    },
  },

  {
    name: "radar_external_search",
    description:
      "List live external search providers (/api/external/providers) or execute federated external search (/api/external/search, consuming the SSE stream automatically into structured JSON).",
    annotations: { title: "Federated External Search", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["search", "list_providers"],
          description: "List configured external providers or run federated search (default: 'search' when query is given, else 'list_providers')",
        },
        query: { type: "string", description: "Search keyword (1-100 chars) when action='search'" },
        providers: {
          oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description: "Optional provider ID(s) to query (comma-separated or array)",
        },
        refresh: { type: "boolean", description: "Bypass external search cache (refresh=1)" },
        limit: { type: "number", description: "Max aggregated items to return (1-200, default: 50)" },
      },
    },
    handler: async (client, args) => {
      const q = asStr(args.query);
      const action = asStr(args.action) ?? (q ? "search" : "list_providers");
      if (action === "list_providers") return client.request({ path: "/api/external/providers" });
      if (!q) throw new RadarApiError(400, "query is required when action='search'");
      return client.searchExternalSse({
        query: q,
        providers: asStr(args.providers),
        refresh: asBool(args.refresh, false),
        limit: asNum(args.limit) ?? 50,
      });
    },
  },

  {
    name: "radar_export_items",
    description: "Export filtered items (/api/export) in JSON or CSV format.",
    annotations: { title: "Export Filtered Items", readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", enum: ["json", "csv"], description: "Export format (default: json)" },
        category: { type: "string", description: "Optional category filter (comma-separated)" },
        kind: { type: "string", description: "Optional kind filter (comma-separated)" },
        search: { type: "string", description: "Optional keyword search" },
        since: { type: "string", description: "ISO timestamp or relative shorthand ('24h', '7d')" },
        minScore: { type: "number", description: "Minimum score (0-100)" },
        starred: { type: "boolean", description: "Export only starred items" },
        limit: { type: "number", description: "Optional row limit" },
      },
    },
    handler: async (client, args) =>
      client.request({
        path: "/api/export",
        query: {
          format: asStr(args.format) ?? "json",
          category: asStr(args.category),
          kind: asStr(args.kind),
          search: asStr(args.search),
          since: resolveSince(asStr(args.since)),
          minScore: asNum(args.minScore),
          starred: asBool(args.starred),
          limit: asNum(args.limit),
        },
      }),
  },

  {
    name: "radar_personal_item_state",
    description:
      "Update personal item triage state (star/unstar, read/unread, like/unlike, hide/restore) for a single item or a batch of item IDs. Uses `/api/me/items*` when `RADAR_SESSION_COOKIE` is set (`mode='me'`), or self-hosted `/api/self/items*` (`mode='self'`).",
    annotations: { title: "Personal Star / Read / Hide Triage", readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["auto", "self", "me"], description: "Endpoint namespace (default: 'auto')" },
        id: { type: "number", description: "Single item ID (for single-item patch)" },
        starred: { type: "boolean", description: "Set starred state on single item" },
        read: { type: "boolean", description: "Set read state on single item" },
        liked: { type: "boolean", description: "Set liked state on single item" },
        status: { type: "string", enum: ["active", "ignored"], description: "Hide ('ignored') or restore ('active') single item" },
        ids: {
          oneOf: [{ type: "array", items: { type: "number" } }, { type: "string" }],
          description: "Batch item IDs when performing a batch action",
        },
        batchAction: {
          type: "string",
          enum: ["read", "unread", "star", "unstar", "ignore", "restore"],
          description: "Batch action to apply to `ids`",
        },
      },
    },
    handler: async (client, args) => {
      const rawMode = asStr(args.mode) ?? "auto";
      const useMe = rawMode === "me" || (rawMode === "auto" && client.hasSessionCookie() && !client.hasAdminToken());
      const prefix = useMe ? "/api/me/items" : "/api/self/items";
      const auth = useMe ? "me" : "self";

      const batchIds = asIntArray(args.ids);
      const batchAction = asStr(args.batchAction);
      if (batchIds.length > 0 && batchAction) {
        return client.request({
          method: "POST",
          path: `${prefix}/batch`,
          auth,
          body: { ids: batchIds, action: batchAction },
        });
      }

      const id = asNum(args.id);
      if (!id || !Number.isSafeInteger(id) || id < 1) {
        throw new RadarApiError(400, "Provide either `id` (for single update) or `ids` + `batchAction` (for batch update).");
      }
      const patch: Record<string, unknown> = {};
      if (asBool(args.starred) !== undefined) patch.starred = asBool(args.starred);
      if (asBool(args.read) !== undefined) patch.read = asBool(args.read);
      if (asBool(args.liked) !== undefined) patch.liked = asBool(args.liked);
      if (asStr(args.status)) patch.status = asStr(args.status);
      return client.request({ method: "PATCH", path: `${prefix}/${id}`, auth, body: patch });
    },
  },

  {
    name: "radar_personal_preferences",
    description:
      "Inspect or tune personal recommendation preferences (Bayesian profile & manual category multipliers) or record exposed item IDs via `/api/self/*` or `/api/me/*`.",
    annotations: { title: "Personal Preference Profile & Exposures", readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["get", "update", "record_exposures"], description: "Operation to perform" },
        mode: { type: "string", enum: ["auto", "self", "me"], description: "Endpoint namespace (default: 'auto')" },
        overrides: { type: "object", description: "Category multiplier map (e.g. {'ai': 1.25, 'game': 0.7}) when action='update'" },
        reset: { type: "boolean", description: "Reset manual category overrides when action='update'" },
        itemIds: { oneOf: [{ type: "array", items: { type: "number" } }, { type: "string" }], description: "Exposed item IDs when action='record_exposures'" },
        exposureSource: { type: "string", description: "Optional exposure source label (e.g. 'web', 'digest')" },
      },
    },
    handler: async (client, args) => {
      const action = asStr(args.action) ?? "get";
      const rawMode = asStr(args.mode) ?? "auto";
      const useMe = rawMode === "me" || (rawMode === "auto" && client.hasSessionCookie() && !client.hasAdminToken());
      const base = useMe ? "/api/me" : "/api/self";
      const auth = useMe ? "me" : "self";

      if (action === "get") return client.request({ path: `${base}/preferences`, auth });
      if (action === "update") {
        return client.request({
          method: "PATCH",
          path: `${base}/preferences`,
          auth,
          body: {
            ...(args.overrides && typeof args.overrides === "object" ? { overrides: args.overrides } : {}),
            ...(asBool(args.reset) !== undefined ? { reset: asBool(args.reset) } : {}),
          },
        });
      }
      const ids = asIntArray(args.itemIds);
      if (!ids.length) throw new RadarApiError(400, "itemIds is required for action='record_exposures'");
      return client.request({
        method: "POST",
        path: `${base}/exposures`,
        auth,
        body: { itemIds: ids, ...(asStr(args.exposureSource) ? { source: asStr(args.exposureSource) } : {}) },
      });
    },
  },

  {
    name: "radar_bot_pull",
    description:
      "Pull push-aligned items (`GET /api/bot/items`) or bound user preference profile (`GET /api/bot/preferences`) using an isolated `RADAR_BOT_TOKEN` (`frbot_...`). Supports incremental `after` ID cursor (`sort='id'`) or `offset` pagination (`sort='score'`).",
    annotations: { title: "Bot Outbound Item Pull & Preferences", readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["items", "preferences"], description: "Fetch bot items or preference profile (default: 'items')" },
        sort: { type: "string", enum: ["id", "score"], description: "Sort mode: 'id' (uses `after` cursor) or 'score' (uses `offset`)" },
        after: { type: "number", description: "Incremental item ID cursor (valid only when sort='id')" },
        offset: { type: "number", description: "Pagination offset (valid only when sort='score')" },
        since: { type: "string", description: "ISO timestamp or relative shorthand ('6h', '24h', '7d')" },
        limit: { type: "number", description: "Max items to pull" },
        personal: { type: "boolean", description: "Apply bound user's personal preference weighting" },
      },
    },
    handler: async (client, args) => {
      const action = asStr(args.action) ?? "items";
      if (action === "preferences") return client.request({ path: "/api/bot/preferences", auth: "bot" });
      const sort = asStr(args.sort) ?? "id";
      return client.request({
        path: "/api/bot/items",
        auth: "bot",
        query: {
          sort,
          after: sort === "id" ? asNum(args.after) : undefined,
          offset: sort === "score" ? asNum(args.offset) : undefined,
          since: resolveSince(asStr(args.since)),
          limit: asNum(args.limit),
          personal: asBool(args.personal),
        },
      });
    },
  },

  {
    name: "radar_bot_feedback",
    description:
      "Report bot push exposures (`POST /api/bot/exposures`) or sync user chat feedback (`POST /api/bot/feedback`: star/unstar/like/unlike/open/hide/restore) using `RADAR_BOT_TOKEN`.",
    annotations: { title: "Bot Exposure & Chat Feedback Sync", readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      required: ["type"],
      properties: {
        type: { type: "string", enum: ["feedback", "exposures"], description: "Sync single-item feedback or batch exposures" },
        itemId: { type: "number", description: "Target item ID when type='feedback'" },
        feedbackAction: {
          type: "string",
          enum: ["star", "unstar", "like", "unlike", "open", "hide", "restore"],
          description: "User interaction when type='feedback'",
        },
        itemIds: { oneOf: [{ type: "array", items: { type: "number" } }, { type: "string" }], description: "Exposed item IDs when type='exposures'" },
        source: { type: "string", description: "Optional exposure kind/source tag (e.g. 'digest', 'instant')" },
      },
    },
    handler: async (client, args) => {
      const type = asStr(args.type);
      if (type === "exposures") {
        const ids = asIntArray(args.itemIds);
        if (!ids.length) throw new RadarApiError(400, "itemIds is required when type='exposures'");
        return client.request({
          method: "POST",
          path: "/api/bot/exposures",
          auth: "bot",
          body: { itemIds: ids, ...(asStr(args.source) ? { source: asStr(args.source) } : {}) },
        });
      }
      const itemId = asNum(args.itemId);
      const action = asStr(args.feedbackAction);
      if (!itemId || !action) throw new RadarApiError(400, "itemId and feedbackAction are required when type='feedback'");
      return client.request({ method: "POST", path: "/api/bot/feedback", auth: "bot", body: { itemId, action } });
    },
  },

  {
    name: "radar_admin_overview",
    adminOnly: true,
    description:
      "Admin diagnostics: fetch the 4-card admin health overview (`/api/admin/overview`) and recent collector execution logs (`/api/runs`). Requires `RADAR_ADMIN_TOKEN`.",
    annotations: { title: "Admin Overview & Collector Runs", readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        includeOverview: { type: "boolean", description: "Include /api/admin/overview (default: true)" },
        includeRuns: { type: "boolean", description: "Include /api/runs collector logs (default: true)" },
        runsLimit: { type: "number", description: "Max collector run rows to return (default: 30)" },
        sourceId: { type: "string", description: "Filter runs by source_id" },
      },
    },
    handler: async (client, args) => {
      const incOv = asBool(args.includeOverview, true) ?? true;
      const incRuns = asBool(args.includeRuns, true) ?? true;
      const runsLimit = Math.min(Math.max(Math.floor(asNum(args.runsLimit) ?? 30), 1), 200);
      const out: Record<string, unknown> = {};
      if (incOv) {
        out.overview = await client.request({ path: "/api/admin/overview", auth: "admin" }).catch(() =>
          client.request({ path: "/api/stats", auth: "admin" }),
        );
      }
      if (incRuns) {
        const runsRes = await client.request<Record<string, unknown>>({
          path: "/api/runs",
          auth: "admin",
          query: { limit: runsLimit, source: asStr(args.sourceId) },
        });
        if (runsRes && Array.isArray(runsRes.runs) && runsRes.runs.length > runsLimit) {
          out.runs = { ...runsRes, runs: runsRes.runs.slice(0, runsLimit) };
        } else {
          out.runs = runsRes;
        }
      }
      return out;
    },
  },

  {
    name: "radar_admin_sources",
    adminOnly: true,
    description:
      "Admin data-source management: trigger immediate collection (`collect`), add custom RSS source (`create`), update source settings/interval/enabled (`update`), or delete custom source (`delete`). Requires `RADAR_ADMIN_TOKEN`.",
    annotations: { title: "Admin Source Management & Collection", readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["collect", "create", "update", "delete"], description: "Source operation" },
        sourceId: { type: "string", description: "Target source ID (required for collect/update/delete)" },
        url: { type: "string", description: "RSS/Atom feed URL when action='create'" },
        name: { type: "string", description: "Display name for custom source" },
        category: { type: "string", description: "Default category key" },
        kind: { type: "string", description: "Default content kind" },
        enabled: { type: "boolean", description: "Enable or pause source" },
        intervalMinutes: { type: "number", description: "Collection interval in minutes" },
        patch: { type: "object", description: "Additional source patch fields when action='update'" },
      },
    },
    handler: async (client, args) => {
      const action = asStr(args.action);
      const sourceId = asStr(args.sourceId);
      if (action === "create") {
        const url = asStr(args.url);
        if (!url) throw new RadarApiError(400, "url is required when action='create'");
        return client.request({
          method: "POST",
          path: "/api/sources",
          auth: "admin",
          body: {
            url,
            ...(asStr(args.name) ? { name: asStr(args.name) } : {}),
            ...(asStr(args.category) ? { category: asStr(args.category) } : {}),
            ...(asStr(args.kind) ? { kind: asStr(args.kind) } : {}),
          },
        });
      }
      if (!sourceId) throw new RadarApiError(400, `sourceId is required for action='${String(action)}'`);
      if (action === "collect") {
        return client.request({ method: "POST", path: `/api/sources/${encodeURIComponent(sourceId)}/collect`, auth: "admin" });
      }
      if (action === "delete") {
        return client.request({ method: "DELETE", path: `/api/sources/${encodeURIComponent(sourceId)}`, auth: "admin" });
      }
      const body: Record<string, unknown> = {
        ...(args.patch && typeof args.patch === "object" ? (args.patch as Record<string, unknown>) : {}),
      };
      if (asBool(args.enabled) !== undefined) body.enabled = asBool(args.enabled);
      if (asStr(args.name)) body.name = asStr(args.name);
      if (asStr(args.category)) body.category = asStr(args.category);
      if (asStr(args.kind)) body.kind = asStr(args.kind);
      if (asNum(args.intervalMinutes) !== undefined) body.intervalMinutes = asNum(args.intervalMinutes);
      return client.request({
        method: "PATCH",
        path: `/api/sources/${encodeURIComponent(sourceId)}`,
        auth: "admin",
        body,
      });
    },
  },

  {
    name: "radar_admin_moderation",
    adminOnly: true,
    description:
      "Admin content governance: moderate item status (`patch_item`, `batch_items`), override item classification (`classify_item`), manage block rules (`list_blocks`, `add_block`, `toggle_block`, `delete_block`), and manage keyword subscriptions (`list_subs`, `add_sub`, `delete_sub`). Requires `RADAR_ADMIN_TOKEN`.",
    annotations: { title: "Admin Moderation, Block Rules & Subscriptions", readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
            "patch_item",
            "batch_items",
            "classify_item",
            "list_blocks",
            "add_block",
            "toggle_block",
            "delete_block",
            "list_subs",
            "add_sub",
            "delete_sub",
          ],
        },
        id: { type: "number", description: "Target item ID, block-rule ID, or subscription ID" },
        ids: { oneOf: [{ type: "array", items: { type: "number" } }, { type: "string" }], description: "Batch item IDs" },
        batchAction: { type: "string", description: "Batch action (e.g. 'read', 'ignore', 'restore', 'expire')" },
        status: { type: "string", enum: ["active", "ignored", "expired", "review"], description: "New site item status" },
        category: { type: "string", description: "Classification category override" },
        kind: { type: "string", description: "Classification kind override" },
        obtain: { type: "string", description: "Classification obtain override" },
        pattern: { type: "string", description: "Keyword or regex pattern for add_block" },
        isRegex: { type: "boolean", description: "Whether block rule pattern is a regex" },
        enabled: { type: "boolean", description: "Enable/disable block rule" },
        keyword: { type: "string", description: "Subscription keyword for add_sub" },
      },
    },
    handler: async (client, args) => {
      const action = asStr(args.action);
      const id = asNum(args.id);
      switch (action) {
        case "patch_item": {
          if (!id) throw new RadarApiError(400, "id is required");
          return client.request({
            method: "PATCH",
            path: `/api/items/${id}`,
            auth: "admin",
            body: { ...(asStr(args.status) ? { status: asStr(args.status) } : {}) },
          });
        }
        case "batch_items": {
          const ids = asIntArray(args.ids);
          const ba = asStr(args.batchAction);
          if (!ids.length || !ba) throw new RadarApiError(400, "ids and batchAction are required");
          return client.request({ method: "POST", path: "/api/items/batch", auth: "admin", body: { ids, action: ba } });
        }
        case "classify_item": {
          if (!id) throw new RadarApiError(400, "id is required");
          return client.request({
            method: "PATCH",
            path: `/api/admin/items/${id}/classification`,
            auth: "admin",
            body: {
              ...(asStr(args.category) ? { category: asStr(args.category) } : {}),
              ...(asStr(args.kind) ? { kind: asStr(args.kind) } : {}),
              ...(asStr(args.obtain) ? { obtain: asStr(args.obtain) } : {}),
            },
          });
        }
        case "list_blocks":
          return client.request({ path: "/api/block-rules", auth: "admin" });
        case "add_block": {
          const pattern = asStr(args.pattern);
          if (!pattern) throw new RadarApiError(400, "pattern is required");
          return client.request({
            method: "POST",
            path: "/api/block-rules",
            auth: "admin",
            body: { pattern, isRegex: asBool(args.isRegex, false) ?? false },
          });
        }
        case "toggle_block": {
          if (!id) throw new RadarApiError(400, "id is required");
          return client.request({
            method: "PATCH",
            path: `/api/block-rules/${id}`,
            auth: "admin",
            body: { enabled: asBool(args.enabled, true) },
          });
        }
        case "delete_block": {
          if (!id) throw new RadarApiError(400, "id is required");
          return client.request({ method: "DELETE", path: `/api/block-rules/${id}`, auth: "admin" });
        }
        case "list_subs":
          return client.request({ path: "/api/subscriptions", auth: "admin" });
        case "add_sub": {
          const keyword = asStr(args.keyword);
          if (!keyword) throw new RadarApiError(400, "keyword is required");
          return client.request({ method: "POST", path: "/api/subscriptions", auth: "admin", body: { keyword } });
        }
        case "delete_sub": {
          if (!id) throw new RadarApiError(400, "id is required");
          return client.request({ method: "DELETE", path: `/api/subscriptions/${id}`, auth: "admin" });
        }
        default:
          throw new RadarApiError(400, `Unsupported action: ${String(action)}`);
      }
    },
  },

  {
    name: "radar_admin_ai",
    adminOnly: true,
    description:
      "Admin AI & classification engine controls: inspect AI settings & live queue (`status`), test LLM connectivity (`test`), run AI backfill (`backfill`), reclassify items (`reclassify`), run AI semantic dedup (`dedup`), or read/run classification audit (`classification_status`, `classification_audit`). Requires `RADAR_ADMIN_TOKEN`.",
    annotations: { title: "Admin AI Grading & Classification Controls", readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["status", "test", "backfill", "reclassify", "dedup", "classification_status", "classification_audit"],
        },
        limit: { type: "number", description: "Optional batch limit for backfill/reclassify/dedup" },
        mode: { type: "string", description: "Optional backfill mode (e.g. 'unreviewed', 'failed', 'all')" },
      },
    },
    handler: async (client, args) => {
      const action = asStr(args.action) ?? "status";
      if (action === "status") {
        const [ai, live] = await Promise.all([
          client.request({ path: "/api/ai", auth: "admin" }),
          client.request({ path: "/api/ai/live", auth: "admin" }).catch(() => null),
        ]);
        return { ai, live };
      }
      if (action === "test") return client.request({ method: "POST", path: "/api/ai/test", auth: "admin", body: {} });
      if (action === "backfill") {
        return client.request({
          method: "POST",
          path: "/api/ai/backfill",
          auth: "admin",
          body: { ...(asNum(args.limit) ? { limit: asNum(args.limit) } : {}), ...(asStr(args.mode) ? { mode: asStr(args.mode) } : {}) },
        });
      }
      if (action === "reclassify") {
        return client.request({
          method: "POST",
          path: "/api/ai/reclassify",
          auth: "admin",
          body: { ...(asNum(args.limit) ? { limit: asNum(args.limit) } : {}) },
        });
      }
      if (action === "dedup") {
        return client.request({
          method: "POST",
          path: "/api/ai/dedup",
          auth: "admin",
          body: { ...(asNum(args.limit) ? { limit: asNum(args.limit) } : {}) },
        });
      }
      if (action === "classification_status") return client.request({ path: "/api/admin/classification", auth: "admin" });
      return client.request({ method: "POST", path: "/api/admin/classification/audit", auth: "admin", body: {} });
    },
  },

  {
    name: "radar_admin_push_and_digests",
    adminOnly: true,
    description:
      "Admin push & digest operations: view push settings/preview/logs (`status`, `preview`, `logs`), flush pending push queue (`flush`), send test push (`test`), or generate daily/weekly digests (`run_daily_digest`, `run_weekly_digest`). Requires `RADAR_ADMIN_TOKEN`.",
    annotations: { title: "Admin Push & Digest Triggers", readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["status", "preview", "logs", "flush", "test", "run_daily_digest", "run_weekly_digest"],
        },
      },
    },
    handler: async (client, args) => {
      const action = asStr(args.action) ?? "status";
      switch (action) {
        case "status":
          return client.request({ path: "/api/push", auth: "admin" });
        case "preview":
          return client.request({ path: "/api/push/preview", auth: "admin" });
        case "logs":
          return client.request({ path: "/api/push/log", auth: "admin" });
        case "flush":
          return client.request({ method: "POST", path: "/api/push/flush", auth: "admin", body: {} });
        case "test":
          return client.request({ method: "POST", path: "/api/push/test", auth: "admin", body: {} });
        case "run_daily_digest":
          return client.request({ method: "POST", path: "/api/digests/run", auth: "admin", body: {} });
        case "run_weekly_digest":
          return client.request({ method: "POST", path: "/api/digests/weekly", auth: "admin", body: {} });
        default:
          throw new RadarApiError(400, `Unsupported action: ${action}`);
      }
    },
  },

  {
    name: "radar_admin_retention_and_bots",
    adminOnly: true,
    description:
      "Admin data retention & Bot token lifecycle: get/update/preview/run retention cleanup, list/restore soft-deleted items, and list/create/bind/rotate/revoke personal Bot tokens (`/api/admin/bot-tokens*`). Requires `RADAR_ADMIN_TOKEN`.",
    annotations: { title: "Admin Retention & Bot Tokens", readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
            "retention_get",
            "retention_update",
            "retention_preview",
            "retention_run",
            "soft_deleted_list",
            "soft_deleted_restore",
            "bot_list",
            "bot_create",
            "bot_bind_user",
            "bot_rotate",
            "bot_revoke",
          ],
        },
        retentionPatch: { type: "object", description: "Retention policy fields when action='retention_update'" },
        itemIds: { oneOf: [{ type: "array", items: { type: "number" } }, { type: "string" }], description: "Item IDs to restore" },
        botId: { type: "number", description: "Bot token numeric ID for bind/rotate/revoke" },
        botName: { type: "string", description: "Name for new bot token when action='bot_create'" },
        userId: { type: ["number", "null"], description: "User ID (or null) for bot_create / bot_bind_user" },
      },
    },
    handler: async (client, args) => {
      const action = asStr(args.action);
      switch (action) {
        case "retention_get":
          return client.request({ path: "/api/retention", auth: "admin" });
        case "retention_update":
          return client.request({ method: "PATCH", path: "/api/retention", auth: "admin", body: args.retentionPatch ?? {} });
        case "retention_preview":
          return client.request({ method: "POST", path: "/api/retention/preview", auth: "admin", body: {} });
        case "retention_run":
          return client.request({ method: "POST", path: "/api/retention/run", auth: "admin", body: {} });
        case "soft_deleted_list":
          return client.request({ path: "/api/retention/soft-deleted", auth: "admin" });
        case "soft_deleted_restore": {
          const ids = asIntArray(args.itemIds);
          if (!ids.length) throw new RadarApiError(400, "itemIds is required for soft_deleted_restore");
          return client.request({ method: "POST", path: "/api/retention/restore", auth: "admin", body: { ids } });
        }
        case "bot_list":
          return client.request({ path: "/api/admin/bot-tokens", auth: "admin" });
        case "bot_create": {
          const name = asStr(args.botName);
          if (!name) throw new RadarApiError(400, "botName is required for bot_create");
          return client.request({
            method: "POST",
            path: "/api/admin/bot-tokens",
            auth: "admin",
            body: { name, ...(args.userId !== undefined ? { userId: args.userId } : {}) },
          });
        }
        case "bot_bind_user": {
          const botId = asNum(args.botId);
          if (!botId) throw new RadarApiError(400, "botId is required");
          return client.request({
            method: "PATCH",
            path: `/api/admin/bot-tokens/${botId}`,
            auth: "admin",
            body: { userId: args.userId ?? null },
          });
        }
        case "bot_rotate": {
          const botId = asNum(args.botId);
          if (!botId) throw new RadarApiError(400, "botId is required");
          return client.request({ method: "POST", path: `/api/admin/bot-tokens/${botId}/rotate`, auth: "admin", body: {} });
        }
        case "bot_revoke": {
          const botId = asNum(args.botId);
          if (!botId) throw new RadarApiError(400, "botId is required");
          return client.request({ method: "POST", path: `/api/admin/bot-tokens/${botId}/revoke`, auth: "admin", body: {} });
        }
        default:
          throw new RadarApiError(400, `Unsupported action: ${String(action)}`);
      }
    },
  },
];

export const RADAR_RESOURCES: readonly McpResourceDefinition[] = [
  {
    uri: "radar://stats",
    name: "Resource Radar Live Statistics",
    description: "Real-time active item totals, 24h velocity, AI review stats, and price distribution.",
    mimeType: "application/json",
    read: (client) => client.request({ path: "/api/stats" }),
  },
  {
    uri: "radar://taxonomy",
    name: "Resource Radar Taxonomy & Channels",
    description: "Canonical category keys, content kinds, obtain modes, and preset channels.",
    mimeType: "application/json",
    read: (client) => client.request({ path: "/api/taxonomy" }),
  },
  {
    uri: "radar://hot",
    name: "Resource Radar 24h Hot Clusters",
    description: "Multi-source trending topic clusters over the past 24 hours.",
    mimeType: "application/json",
    read: (client) => client.request({ path: "/api/hot", query: { hours: 24 } }),
  },
  {
    uri: "radar://digests/latest",
    name: "Resource Radar Latest Digest",
    description: "Most recent daily or weekly curated digest archive.",
    mimeType: "application/json",
    read: async (client) => {
      const list = await client.request<{ digests?: Array<{ date?: string }> }>({ path: "/api/digests" });
      const latest = list?.digests?.[0]?.date;
      if (!latest) return { digests: [] };
      return client.request({ path: `/api/digests/${encodeURIComponent(latest)}` });
    },
  },
];

export const RADAR_PROMPTS: readonly McpPromptDefinition[] = [
  {
    name: "daily-radar-brief",
    description: "Synthesize a high-signal daily brief of top freebies, open-source releases, and hot clusters.",
    arguments: [
      { name: "categories", description: "Optional comma-separated categories (e.g. 'ai,opensource,dev,cloud')", required: false },
      { name: "hours", description: "Lookback window in hours (default: 24)", required: false },
    ],
    render: (args) => {
      const cats = args.categories || "ai,opensource,dev,cloud,software";
      const hrs = args.hours || "24";
      return {
        description: `Resource Radar ${hrs}h intelligence brief (${cats})`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Use \`radar_hot_clusters\` (hours=${hrs}) and \`radar_search_items\` (category="${cats}", since="${hrs}h", sort="score", hideRejected=true, limit=30) to compile a concise, deduplicated intelligence brief grouped into: (1) Breaking Hot Clusters, (2) Top Freebies & Deals (noting any expiration or codes), and (3) Notable Open-Source / Tech Releases. Include item IDs and direct links.`,
            },
          },
        ],
      };
    },
  },
  {
    name: "topic-deep-scout",
    description: "Cross-check internal 7-day radar items and federated external search providers on a specific topic.",
    arguments: [{ name: "topic", description: "Topic, product, or keyword to scout", required: true }],
    render: (args) => {
      const topic = args.topic || "AI Agent";
      return {
        description: `Deep scout on "${topic}" across Resource Radar & external providers`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Scout "${topic}" thoroughly across Resource Radar: (1) call \`radar_search_items\` with search="${topic}", since="7d", sort="score", merge=false, limit=40; (2) call \`radar_external_search\` with action="list_providers" and, if providers are enabled, search="${topic}"; (3) call \`radar_get_item\` on the top 3 highest-scoring hits to inspect full details and related duplicates. Present ranked findings with quality scores, timestamps, and URLs.`,
            },
          },
        ],
      };
    },
  },
];

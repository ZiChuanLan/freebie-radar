/**
 * Resource Radar (资源雷达) MCP HTTP & SSE Client.
 *
 * Enforces strict credential isolation aligned with `src/server/routes/manifest.ts`:
 *   - `botToken` (`frbot_...`) -> sent ONLY to `/api/bot/*`
 *   - `adminToken` (`ADMIN_TOKEN`) -> sent ONLY when `auth === "admin"` (or `useAdminOnPublic === true`)
 *   - `sessionCookie` (`radar_session`) -> sent on `/api/me/*` and optional authenticated reads
 *   - `siteFeedToken` -> attached as `token` query param on `/api/rss` when configured
 */

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type RadarClientOptions = {
  baseUrl?: string;
  adminToken?: string;
  botToken?: string;
  sessionCookie?: string;
  siteFeedToken?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
};

export type AuthScope = "public" | "self" | "me" | "bot" | "admin";

export type RequestSpec = {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  auth?: AuthScope;
  /** Allow sending ADMIN_TOKEN on dual-mode read endpoints like /api/items or /api/sources when explicitly requested */
  useAdminOnPublic?: boolean;
};

const RELATIVE_TIME_RE = /^(\d+(?:\.\d+)?)\s*(m|min|mins|h|hr|hrs|d|day|days|w|wk|wks)$/i;

/**
 * Resolves relative duration strings (e.g. `"6h"`, `"24h"`, `"7d"`, `"30m"`) into ISO-8601 UTC timestamps,
 * while passing explicit ISO dates (`YYYY-MM-DD...`) through unchanged.
 */
export function resolveSince(raw: string | undefined, nowMs = Date.now()): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const m = RELATIVE_TIME_RE.exec(trimmed);
  if (!m) return trimmed;
  const amount = Number(m[1]);
  const unit = (m[2] ?? "h").toLowerCase();
  if (!Number.isFinite(amount) || amount <= 0) return trimmed;
  const mult =
    unit.startsWith("m")
      ? 60_000
      : unit.startsWith("h")
        ? 3_600_000
        : unit.startsWith("w")
          ? 7 * 86_400_000
          : 86_400_000;
  return new Date(nowMs - Math.round(amount * mult)).toISOString();
}

export type CompactItem = {
  id: unknown;
  title: unknown;
  url: unknown;
  category: unknown;
  kind: unknown;
  score: unknown;
  personalScore?: unknown;
  obtain?: unknown;
  isFree?: boolean;
  price?: unknown;
  currency?: unknown;
  codes?: unknown;
  tags?: unknown;
  summary?: string;
  sourceId?: unknown;
  publishedAt?: unknown;
  expiresAt?: unknown;
  dupCount?: unknown;
  starred?: boolean;
  liked?: boolean;
  read?: boolean;
  status?: unknown;
};

/**
 * Projects a raw item record into a compact, token-efficient representation for LLM context windows.
 */
export function compactItem(raw: unknown, summaryMaxChars = 240): CompactItem | unknown {
  if (!raw || typeof raw !== "object") return raw;
  const r = raw as Record<string, unknown>;
  const rawSummary = typeof r.summary === "string" ? r.summary.replace(/\s+/g, " ").trim() : "";
  const summary =
    summaryMaxChars > 0 && rawSummary.length > summaryMaxChars
      ? `${rawSummary.slice(0, summaryMaxChars)}…`
      : rawSummary;

  const out: CompactItem = {
    id: r.id,
    title: r.title,
    url: r.url,
    category: r.category ?? null,
    kind: r.kind ?? null,
    score: r.score ?? null,
  };
  if (r.personalScore !== undefined && r.personalScore !== r.score) out.personalScore = r.personalScore;
  if (r.obtain) out.obtain = r.obtain;
  if (r.is_free !== undefined || r.isFree !== undefined) out.isFree = Boolean(r.isFree ?? r.is_free);
  if (r.price !== null && r.price !== undefined) out.price = r.price;
  if (r.currency) out.currency = r.currency;
  if (Array.isArray(r.codes) && r.codes.length > 0) out.codes = r.codes;
  if (Array.isArray(r.tags) && r.tags.length > 0) out.tags = r.tags;
  if (summary) out.summary = summary;
  const src = r.sourceId ?? r.source_id;
  if (src) out.sourceId = src;
  const pub = r.publishedAt ?? r.published_at ?? r.firstSeenAt ?? r.first_seen_at;
  if (pub) out.publishedAt = pub;
  const exp = r.expiresAt ?? r.expires_at;
  if (exp) out.expiresAt = exp;
  if (typeof r.dupCount === "number" && r.dupCount > 1) out.dupCount = r.dupCount;
  if (r.starred) out.starred = true;
  if (r.liked) out.liked = true;
  if (r.read) out.read = true;
  if (r.status && r.status !== "active") out.status = r.status;
  return out;
}

export class RadarApiError extends Error {
  readonly status: number;
  readonly details: unknown;

  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.name = "RadarApiError";
    this.status = status;
    this.details = details;
  }
}

export class RadarClient {
  readonly baseUrl: string;
  private readonly adminToken: string;
  private readonly botToken: string;
  private readonly sessionCookie: string;
  private readonly siteFeedToken: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(opts: RadarClientOptions = {}) {
    const rawBase = (opts.baseUrl ?? process.env.RADAR_BASE_URL ?? "http://127.0.0.1:8788").trim();
    this.baseUrl = rawBase.replace(/\/+$/, "");
    this.adminToken = (opts.adminToken ?? process.env.RADAR_ADMIN_TOKEN ?? process.env.ADMIN_TOKEN ?? "").trim();
    this.botToken = (opts.botToken ?? process.env.RADAR_BOT_TOKEN ?? "").trim();
    this.sessionCookie = (opts.sessionCookie ?? process.env.RADAR_SESSION_COOKIE ?? "").trim();
    this.siteFeedToken = (opts.siteFeedToken ?? process.env.RADAR_SITE_FEED_TOKEN ?? "").trim();
    this.timeoutMs = opts.timeoutMs ?? Number(process.env.RADAR_MCP_TIMEOUT_MS ?? 30_000);
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  }

  hasAdminToken(): boolean {
    return this.adminToken.length > 0;
  }

  hasBotToken(): boolean {
    return this.botToken.length > 0;
  }

  hasSessionCookie(): boolean {
    return this.sessionCookie.length > 0;
  }

  private buildUrl(path: string, query?: RequestSpec["query"]): URL {
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    const url = new URL(`${this.baseUrl}${normalizedPath}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null || v === "") continue;
        url.searchParams.set(k, typeof v === "boolean" ? (v ? "1" : "0") : String(v));
      }
    }
    if (normalizedPath === "/api/rss" && this.siteFeedToken && !url.searchParams.has("token")) {
      url.searchParams.set("token", this.siteFeedToken);
    }
    return url;
  }

  private buildHeaders(auth: AuthScope, hasBody: boolean, useAdminOnPublic = false): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": "ResourceRadar-MCP/1.0",
    };
    if (hasBody) headers["Content-Type"] = "application/json";

    if (auth === "bot") {
      if (!this.botToken) {
        throw new RadarApiError(
          401,
          "RADAR_BOT_TOKEN (frbot_...) is not configured. Issue a bot token in Resource Radar before calling /api/bot/* tools.",
        );
      }
      headers.Authorization = `Bearer ${this.botToken}`;
      return headers;
    }

    if (auth === "admin") {
      if (!this.adminToken) {
        throw new RadarApiError(
          401,
          "RADAR_ADMIN_TOKEN is not configured. Set RADAR_ADMIN_TOKEN to invoke admin management tools.",
        );
      }
      headers.Authorization = `Bearer ${this.adminToken}`;
      return headers;
    }

    if (auth === "me") {
      if (!this.sessionCookie) {
        throw new RadarApiError(
          401,
          "RADAR_SESSION_COOKIE (radar_session) is not configured for /api/me/* personal endpoints.",
        );
      }
      headers.Cookie = this.sessionCookie.includes("=")
        ? this.sessionCookie
        : `radar_session=${this.sessionCookie}`;
      return headers;
    }

    if (auth === "self") {
      if (this.adminToken) {
        headers.Authorization = `Bearer ${this.adminToken}`;
      } else if (this.sessionCookie) {
        headers.Cookie = this.sessionCookie.includes("=")
          ? this.sessionCookie
          : `radar_session=${this.sessionCookie}`;
      }
      return headers;
    }

    if (useAdminOnPublic && this.adminToken) {
      headers.Authorization = `Bearer ${this.adminToken}`;
    } else if (this.sessionCookie) {
      headers.Cookie = this.sessionCookie.includes("=")
        ? this.sessionCookie
        : `radar_session=${this.sessionCookie}`;
    }
    return headers;
  }

  async request<T = unknown>(spec: RequestSpec): Promise<T> {
    const method = spec.method ?? "GET";
    const auth = spec.auth ?? "public";
    const url = this.buildUrl(spec.path, spec.query);
    const hasBody = spec.body !== undefined && method !== "GET";
    const headers = this.buildHeaders(auth, hasBody, spec.useAdminOnPublic);

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const resp = await this.fetchImpl(url, {
        method,
        headers,
        body: hasBody ? JSON.stringify(spec.body) : undefined,
        signal: ac.signal,
      });
      const ct = resp.headers.get("content-type") ?? "";
      const rawText = await resp.text();
      let parsed: unknown = rawText;
      if (ct.includes("application/json") || rawText.startsWith("{") || rawText.startsWith("[")) {
        try {
          parsed = rawText ? JSON.parse(rawText) : {};
        } catch {
          parsed = rawText;
        }
      }
      if (!resp.ok) {
        const errMsg =
          parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
            ? String((parsed as { error: string }).error)
            : `HTTP ${resp.status} on ${method} ${spec.path}`;
        throw new RadarApiError(resp.status, errMsg, parsed);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async searchExternalSse(params: {
    query: string;
    providers?: string;
    refresh?: boolean;
    limit?: number;
  }): Promise<{
    query: string;
    eventsReceived: number;
    providers: Record<string, { status: string; count: number; error?: string }>;
    items: unknown[];
    errors: string[];
  }> {
    const url = this.buildUrl("/api/external/search", {
      q: params.query,
      providers: params.providers,
      refresh: params.refresh ? "1" : undefined,
    });
    const headers = this.buildHeaders("public", false);
    headers.Accept = "text/event-stream";

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.max(this.timeoutMs, 46_000));
    timer.unref?.();
    try {
      const resp = await this.fetchImpl(url, { method: "GET", headers, signal: ac.signal });
      const raw = await resp.text();
      if (!resp.ok) {
        let parsed: unknown = raw;
        try {
          parsed = JSON.parse(raw);
        } catch {
          /* ignore */
        }
        const msg =
          parsed && typeof parsed === "object" && "error" in parsed
            ? String((parsed as { error: unknown }).error)
            : `HTTP ${resp.status} on GET /api/external/search`;
        throw new RadarApiError(resp.status, msg, parsed);
      }

      const providers: Record<string, { status: string; count: number; error?: string }> = {};
      const items: unknown[] = [];
      const errors: string[] = [];
      let eventsReceived = 0;
      const cap = Math.min(Math.max(params.limit ?? 50, 1), 200);

      let currentEvent = "message";
      for (const line of raw.split(/\r?\n/)) {
        if (!line) {
          currentEvent = "message";
          continue;
        }
        if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim();
          continue;
        }
        if (!line.startsWith("data:")) continue;
        const dataStr = line.slice(5).trim();
        if (!dataStr) continue;
        eventsReceived += 1;
        try {
          const ev = JSON.parse(dataStr) as Record<string, unknown>;
          if (currentEvent === "error" || (typeof ev.error === "string" && !ev.provider && !ev.providerId)) {
            errors.push(String(ev.error ?? dataStr));
            continue;
          }
          const pid = String(ev.providerId ?? ev.provider ?? "unknown");
          const evItems = Array.isArray(ev.items)
            ? ev.items
            : Array.isArray(ev.results)
              ? ev.results
              : ev.item
                ? [ev.item]
                : [];
          if (evItems.length > 0) {
            for (const it of evItems) {
              if (items.length < cap) items.push(it);
            }
          }
          const prev = providers[pid] ?? { status: "ok", count: 0 };
          providers[pid] = {
            status: typeof ev.error === "string" ? "error" : String(ev.type ?? ev.status ?? prev.status),
            count: prev.count + evItems.length,
            ...(typeof ev.error === "string" ? { error: ev.error } : prev.error ? { error: prev.error } : {}),
          };
        } catch {
          /* ignore malformed SSE chunk */
        }
      }

      return { query: params.query, eventsReceived, providers, items, errors };
    } finally {
      clearTimeout(timer);
    }
  }
}

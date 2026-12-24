# Resource Radar MCP Server (`mcp/`)

Model Context Protocol (MCP) server for **Resource Radar (`资源雷达`)**, enabling AI assistants and coding agents (Claude Desktop, Claude Code, Cursor, Codex, Gemini CLI, OpenCode, Cherry Studio, MCPHub, Zed) to query, filter, triage, and administer a self-hosted or public Resource Radar instance with high token efficiency.

## Highlights

- **Zero Extra Dependencies**: Pure TypeScript ESM built on Node.js `>=22.5` (`tsx`), keeping `pnpm install --frozen-lockfile` untouched.
- **Complete 18-Tool + 4-Resource + 2-Prompt Coverage**:
  - **Discovery & Search (8 tools)**: `radar_overview`, `radar_search_items`, `radar_get_item` (with `/related` cluster merge), `radar_hot_clusters`, `radar_digests`, `radar_sources` (with `/api/source-quality`), `radar_external_search` (auto-aggregates SSE stream into JSON), `radar_export_items`.
  - **Personal Triage & Preferences (2 tools)**: `radar_personal_item_state`, `radar_personal_preferences` (`/api/self/*` & `/api/me/*`).
  - **Personal Bot Outbound Contract (2 tools)**: `radar_bot_pull`, `radar_bot_feedback` (`/api/bot/*`).
  - **Site Governance & Admin (6 tools)**: `radar_admin_overview`, `radar_admin_sources`, `radar_admin_moderation`, `radar_admin_ai`, `radar_admin_push_and_digests`, `radar_admin_retention_and_bots`.
- **Strict Credential Isolation** (matching `src/server/routes/manifest.ts`):
  - `RADAR_BOT_TOKEN` (`frbot_...`) is sent **only** to `/api/bot/*`.
  - `RADAR_ADMIN_TOKEN` is sent **only** to admin-scoped endpoints (or when `adminView: true` is explicitly requested).
  - `RADAR_SESSION_COOKIE` (`radar_session`) is sent on `/api/me/*` and authenticated reads.
- **Token-Efficient AI Ergonomics**:
  - Relative `since` shorthands (`"30m"`, `"6h"`, `"24h"`, `"3d"`, `"7d"`) automatically resolve to ISO-8601 UTC timestamps.
  - `compact: true` (default) projects items to high-signal fields and caps summaries (`summaryMaxChars: 240`), reducing context token usage by ~70%.
  - `--read-only` (`RADAR_MCP_READONLY=1`) and `--no-admin-tools` (`RADAR_MCP_ADMIN_TOOLS=0`) flags lock down exposed tool surfaces when needed.
- **Dual Transport**:
  - **Stdio** (default): auto-detects MCP newline-delimited JSON-RPC 2.0 and `Content-Length` framing.
  - **Streamable HTTP** (`--http --host 127.0.0.1 --port 8789`): exposes `POST /mcp` and `GET /health` (enforces `RADAR_MCP_BEARER_TOKEN` if bound to non-loopback interfaces).

## Quick Start

### 1. Stdio Configuration (Claude Code / Claude Desktop / Cursor / Codex / Gemini)

```json
{
  "mcpServers": {
    "resource-radar": {
      "command": "pnpm",
      "args": ["--dir", "/path/to/freebie-radar", "run", "mcp"],
      "env": {
        "RADAR_BASE_URL": "http://127.0.0.1:8788",
        "RADAR_ADMIN_TOKEN": "",
        "RADAR_BOT_TOKEN": ""
      }
    }
  }
}
```

### 2. Streamable HTTP Mode

```bash
RADAR_BASE_URL=http://127.0.0.1:8788 pnpm run mcp -- --http --host 127.0.0.1 --port 8789
```

### 3. Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `RADAR_BASE_URL` | `http://127.0.0.1:8788` | Target Resource Radar base URL |
| `RADAR_ADMIN_TOKEN` | _(empty)_ | Optional `ADMIN_TOKEN` for admin tools & self-host `/api/self/*` |
| `RADAR_BOT_TOKEN` | _(empty)_ | Optional `frbot_...` token dedicated exclusively to `/api/bot/*` |
| `RADAR_SESSION_COOKIE` | _(empty)_ | Optional `radar_session` cookie value for `/api/me/*` |
| `RADAR_SITE_FEED_TOKEN` | _(empty)_ | Optional feed token when `LOGIN_REQUIRED=1` |
| `RADAR_MCP_READONLY` | `0` | Set to `1` to expose strictly read-only tools |
| `RADAR_MCP_ADMIN_TOOLS` | `1` | Set to `0` to hide `radar_admin_*` tools from `tools/list` |
| `RADAR_MCP_TRANSPORT` | `stdio` | `stdio` or `http` |
| `RADAR_MCP_HOST` / `RADAR_MCP_PORT` | `127.0.0.1` / `8789` | Listen address in `http` mode |
| `RADAR_MCP_BEARER_TOKEN` | _(empty)_ | Inbound bearer token (required when binding HTTP to non-loopback) |

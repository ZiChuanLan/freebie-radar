# MCP 服务接入（AI Agent 原生调用）

仓库内置零额外依赖的 **Model Context Protocol (MCP)** 服务端（位于 `mcp/` 目录），让 Claude Code、Claude Desktop、Cursor、Codex、Gemini CLI、OpenCode、Cherry Studio、MCPHub 等 AI 客户端无需手写 HTTP 脚本即可直接检索热点、按分类与评分筛选条目、聚合外部检索 SSE 流、同步个人或 Bot 反馈，以及在授权下执行站点运维。

## 设计边界与凭据隔离

MCP 服务不直连底层 SQLite 文件，而是严格复用站点 HTTP 契约（见 `src/server/routes/manifest.ts`），保证可见性、屏蔽词、去重窗口、限流与软删不变量与网页端 100% 一致：

1. **凭据按域隔离**：
   - `RADAR_BOT_TOKEN`（`frbot_...`）**仅**发往 `/api/bot/*`，绝不附带到公开或管理路由；
   - `RADAR_ADMIN_TOKEN` **仅**发往管理动作（或显式传入 `adminView: true` 的巡检请求）；
   - `RADAR_SESSION_COOKIE`（`radar_session`）用于公开站登录态 `/api/me/*` 个人接口。
2. **上下文 Token 压缩与 AI 友好参数**：
   - `since` 同时支持 ISO 时间戳与相对简写（如 `"30m"`、`"6h"`、`"24h"`、`"3d"`、`"7d"`）；
   - `radar_search_items` 与 `radar_digests` 默认开启 `compact: true`（裁剪冗余列并将摘要截断至 `240` 字，节省约 70% 上下文开销；传 `compact: false` 可取完整字段）；
   - `radar_external_search` 自动消费 `/api/external/search` 的 SSE 事件流并聚合成单次 JSON 返回。
3. **只读与最小权限开关**：
   - 传 `--read-only`（或 `RADAR_MCP_READONLY=1`）仅暴露 `readOnlyHint: true` 的只读工具；
   - 传 `--no-admin-tools`（或 `RADAR_MCP_ADMIN_TOOLS=0`）从工具列表中隐藏全部 `radar_admin_*` 管理工具。

## 快速接入

### Stdio 模式（推荐本地 AI 客户端）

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

### Streamable HTTP 模式（容器或网关接入）

```bash
RADAR_BASE_URL=http://127.0.0.1:8788 pnpm run mcp -- --http --host 127.0.0.1 --port 8789
```

- JSON-RPC 入口：`POST http://127.0.0.1:8789/mcp`
- 健康检查：`GET http://127.0.0.1:8789/health`
- 非回环地址监听（如 `0.0.0.0`）时强制要求配置 `RADAR_MCP_BEARER_TOKEN`，未配置将拒绝启动以防凭据裸奔。

## 工具清单（共 18 个 Tools + 4 个 Resources + 2 个 Prompts）

| 分组 | 工具名 | 对应接口与核心用途 |
| --- | --- | --- |
| **公开检索与洞察** | `radar_overview` | 一次拉取 `/api/stats`、`/api/taxonomy`（分类/频道/获取方式）与 `/api/site/bootstrap` |
| **公开检索与洞察** | `radar_search_items` | 全参数检索 `/api/items`（分类/反向排除/类型/评分/时效/免费/兑换码/语言/去重合并） |
| **公开检索与洞察** | `radar_get_item` | 单条详情 `/api/items/:id` + 同簇关联报道 `/api/items/:id/related` 合并读取 |
| **公开检索与洞察** | `radar_hot_clusters` | 热点聚类报告 `/api/hot`（支持窗口小时数与范围过滤） |
| **公开检索与洞察** | `radar_digests` | 列出日报/周报归档 `/api/digests` 或按日期/`latest` 读取完整归档 |
| **公开检索与洞察** | `radar_sources` | 数据源目录 `/api/sources` + 来源产出质量报告 `/api/source-quality` |
| **公开检索与洞察** | `radar_external_search` | 列出外部检索源或自动聚合 `/api/external/search` SSE 结果 |
| **公开检索与洞察** | `radar_export_items` | 按过滤条件导出 JSON / CSV（`/api/export`） |
| **个人分诊与偏好** | `radar_personal_item_state` | 单条或批量收藏/已读/点赞/隐藏/恢复（自动适配 `/api/self/*` 与 `/api/me/*`） |
| **个人分诊与偏好** | `radar_personal_preferences` | 查询/微调个人分类偏好倍率或上报曝光 ID |
| **个人 Bot 通道** | `radar_bot_pull` | 独立 `frbot_...` 凭据拉取 `/api/bot/items`（支持 `after` 增量游标）与偏好画像 |
| **个人 Bot 通道** | `radar_bot_feedback` | 上报 Bot 曝光 `/api/bot/exposures` 或同步聊天内互动反馈 `/api/bot/feedback` |
| **站点管理（需 `ADMIN_TOKEN`）** | `radar_admin_overview` | 管理台 4 卡概览 `/api/admin/overview` 与采集运行日志 `/api/runs` |
| **站点管理（需 `ADMIN_TOKEN`）** | `radar_admin_sources` | 手动触发单源采集、新增自定义 RSS、修改间隔/启停或删除自定义源 |
| **站点管理（需 `ADMIN_TOKEN`）** | `radar_admin_moderation` | 条目站点状态修改、人工重分类、屏蔽词 CRUD 与关注词 CRUD |
| **站点管理（需 `ADMIN_TOKEN`）** | `radar_admin_ai` | AI 审核状态与实时队列、连通测试、回填/重分类/语义去重与分类抽样审计 |
| **站点管理（需 `ADMIN_TOKEN`）** | `radar_admin_push_and_digests` | 推送预览/记录/刷新队列/测试推送，以及手动生成日报与周报 |
| **站点管理（需 `ADMIN_TOKEN`）** | `radar_admin_retention_and_bots` | 留存清理预览/执行、软删列表与恢复，以及个人 Bot Token 签发/绑定/轮换/撤销 |

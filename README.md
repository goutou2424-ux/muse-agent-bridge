# Muse Agent Bridge

**零第三方 npm 依赖**的轻量级 AI Agent 桥接与共享记忆骨架：把远端 / 本地 CLI Agent（当前默认适配 Antigravity CLI `agy`，后续可扩展 Codex / Claude Code 等）封装为带鉴权的 HTTP 服务，打通 **Meta Muse 等前端助手 + 共享 MCP 长期记忆 + 低成本异步自动蒸馏 + 任务断点续跑账本（Task Ledger）**。

---

## 核心特性

- **零依赖纯 Node.js（Node 18+）**：只用内置模块，直接 `node src/bridge.js` 启动，无 `node_modules` 负担。
- **常驻热会话（Warm Chat Worker）**：按 `channel` 复用 `stream-json` 长连接会话，减少冷启动耗时；空闲超时自动回收。
- **长任务串行队列 + 超时熔断**：`/run` 支持后台执行、排队、进程组超时强杀（`SIGTERM -> SIGKILL`）与持久化作业状态。
- **Task Ledger 断点续跑**：自带 `src/ledger-cli.js`，支持按 `task_key` 记录步骤状态、产物路径与幂等策略（`safe_retry` / `verify_before_retry` / `once_only`），中断后可安全 `resume`。
- **共享长期记忆（MCP Memory 兼容）**：直接读写 `@modelcontextprotocol/server-memory` 的 JSONL 图谱，提供 `/memory` 查询与写入接口，多端 Agent 共用同一份知识图谱。
- **低成本自动记忆蒸馏**：会话 `reset`、空闲回收或每日 Cron 兜底时，自动把近期 `/chat` 对话交给任意 OpenAI 兼容小模型提炼成精炼事实写入记忆图谱，自带敏感信息过滤（API Key / 密码 / 验证码 / 银行卡号）与 Outbox 通知。
- **Outbox 长轮询通知**：支持 `GET /outbox?since=0&wait=30` 长轮询与 `POST /notify` 推送，方便手机端 / Muse 等客户端零轮询压力同步状态与记忆变更。

---

## 架构概览

```text
+--------------------+         HTTP (X-Token / Tailscale)         +-----------------------------+
|  Meta Muse / App   | <----------------------------------------> |      src/bridge.js          |
|  or Custom Client  |   /chat  /run  /upload  /memory  /outbox   |  - Warm Stream Sessions     |
+--------------------+                                            |  - Serial Job Queue         |
                                                                  |  - Task Ledger Injector     |
                                                                  |  - Outbox Long-Poll         |
                                                                  +--------------+--------------+
                                                                                 |
                                           +-------------------------------------+----------------------------------+
                                           |                                     |                                  |
                                           v                                     v                                  v
                               +-----------------------+             +-----------------------+          +-----------------------+
                               |   CLI Agent (agy)     |             |   data/memory.json    |          |    src/distill.js     |
                               |  + MCP memory / CDP   | <---------> |  (MCP JSONL Graph)    | <------- | OpenAI-compatible LLM |
                               +-----------------------+             +-----------------------+          | (reset / idle / cron) |
                                                                                                        +-----------------------+
```

---

## 快速开始

### 1. 准备配置

```bash
cp .env.example .env
```

编辑 `.env`，至少设置强随机 `BRIDGE_TOKEN`（可使用 `openssl rand -hex 24` 生成）：

```env
BRIDGE_HOST=127.0.0.1
BRIDGE_PORT=8787
BRIDGE_TOKEN=your-strong-random-token
```

### 2. 启动桥接服务

```bash
npm start
# 或直接运行
node src/bridge.js
```

验证健康检查（`/health` 免鉴权）：

```bash
curl http://127.0.0.1:8787/health
```

### 3. 初始化共享记忆并测试蒸馏（可选）

先通过 API 创建一个初始实体（或让 MCP `memory` 工具写入）：

```bash
curl -X POST http://127.0.0.1:8787/memory/observe \
  -H "X-Token: $BRIDGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"entityName":"User_Preferences","entityType":"Profile","observations":["2026-01-01: Prefers concise replies"]}'
```

在 `.env` 中填入 `DISTILL_API_BASE`、`DISTILL_API_KEY`、`DISTILL_MODEL` 后，可先用 dry-run 验证蒸馏：

```bash
npm run distill:dry
```

### 4. 生产部署（systemd + cron）

- systemd 服务模板见 [`examples/systemd/muse-agent-bridge.service.example`](examples/systemd/muse-agent-bridge.service.example)
- 每日兜底蒸馏定时任务见 [`examples/crontab.example`](examples/crontab.example)
- MCP 配置参考见 [`examples/mcp_config.example.json`](examples/mcp_config.example.json)

---

## 核心 HTTP 接口

除 `GET /health` 外，所有接口均需在请求头携带 `X-Token: <BRIDGE_TOKEN>` 或 `Authorization: Bearer <BRIDGE_TOKEN>`。

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /health` | 节点健康状态与可选 Chrome CDP 探测 |
| `POST /chat` | 交互式对话（支持 `channel` 热会话、`files` 附件、`model`/`effort`、`reset`） |
| `GET /chat/session?channel=...` | 查看当前频道会话状态 |
| `POST /chat/reset` | 重置指定频道热会话（同时触发异步记忆蒸馏） |
| `POST /run` | 提交长任务（支持 `task_key` / `resume` 结合 Ledger 断点续跑） |
| `GET /jobs` / `GET /jobs/:id` | 查询作业列表或单个作业详情 |
| `GET /queue` | 查看当前运行中与排队中的任务 |
| `POST /upload` / `GET /uploads/:name` | Base64 文件/图片上传与回读 |
| `GET /ledgers` / `GET /ledgers/:task_key` / `POST /ledgers/:task_key` | 查看或更新任务账本 |
| `GET /memory?q=...` | 检索共享记忆图谱 |
| `POST /memory/observe` / `POST /memory/relation` | 写入记忆观察或实体关系 |
| `POST /memory/distill` | 手动触发一次记忆蒸馏（支持 `{"dryRun": true, "lookbackHours": 24}`） |
| `GET /outbox?since=0&wait=30` | 长轮询拉取通知消息 |
| `POST /notify` | 推送通知到 Outbox（也可直接调用 `./scripts/notify.sh`） |
| `GET /models` / `GET /quota` / `GET /usage` | 查询后端模型列表与配额状态 |

---

## 安全建议

- **严禁将 `.env` 或 `data/` 提交到公开仓库**（已在 `.gitignore` 默认忽略）。
- 建议仅监听 `127.0.0.1` 或 **Tailscale / WireGuard 内网 IP**，不要直接暴露到公网无 HTTPS 端口。
- `src/distill.js` 内置了针对 API Key、密码、验证码、卡号的基础正则拦截，但仍建议在系统提示词中明确禁止记忆敏感凭证。

---

## License

[MIT](LICENSE)

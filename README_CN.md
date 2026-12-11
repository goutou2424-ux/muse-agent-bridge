<div align="center">

# Muse Agent Bridge

**零第三方 npm 依赖的 CLI AI Agent HTTP 桥接、任务账本与自动蒸馏共享记忆底座。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)](package.json)
[![Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen.svg)](package.json)
[![GitHub Stars](https://img.shields.io/github/stars/goutou2424-ux/muse-agent-bridge?style=social)](https://github.com/goutou2424-ux/muse-agent-bridge/stargazers)

[English](README.md) | **简体中文**

</div>

---

## 为什么做 `muse-agent-bridge`？

大多数终端 AI Agent（Antigravity CLI、Claude Code、Codex CLI）都困在本地终端的孤立会话里；而现有的 AI 记忆框架往往要拉起 Docker + Neo4j / PostgreSQL / 向量库，部署非常重。

`muse-agent-bridge` 用**单进程、零 npm 依赖**的纯 Node.js 解决这两个痛点，把你的 CLI Agent 变成带共享长期记忆和断点续跑能力的跨端服务：

| 方案 | 依赖与部署 | 跨端桥接 | 断点续跑 (Ledger) | 自动记忆蒸馏 |
| :--- | :--- | :---: | :---: | :---: |
| Mem0 / Graphiti / OpenMemory | 需 Docker + 图/向量数据库 | ❌ | ❌ | ✅ |
| 纯 Telegram CLI 桥接工具 | 绑定 Telegram / tmux | ✅（仅 Telegram） | ❌ | ❌ |
| **`muse-agent-bridge`** | **纯 Node 18+，0 依赖** | ✅（**通用 HTTP + Outbox 长轮询**） | ✅（**步骤级幂等保护**） | ✅（**任意便宜 OpenAI 兼容小模型**） |

---

## 架构概览

```mermaid
flowchart LR
    Client["手机 / 前端助手\n(Meta Muse / App / 脚本)"] <-->|"HTTP (X-Token / Tailscale)\n/chat /run /memory /outbox"| Bridge["src/bridge.js\n• 热会话保活\n• 串行队列与超时熔断\n• Task Ledger 注入\n• Outbox 长轮询"]
    Bridge <--> Agent["CLI Agent (agy)\n+ MCP 工具 / CDP"]
    Bridge <--> Memory[("data/memory.json\n(MCP 记忆图谱 JSONL)")]
    Agent <--> Memory
    Bridge -->|"会话 reset / 空闲 / cron"| Distill["src/distill.js\n(低成本 OpenAI 兼容小模型)"]
    Distill -->|"去重 + 敏感信息拦截"| Memory
    Distill -->|"推送同步通知"| Bridge
```

---

## 核心特性

- **零第三方依赖**：纯 Node.js 18+ 内置模块实现，无需 `npm install`，30 秒即可启动。
- **常驻热会话（Warm Stream Sessions）**：按 `channel` 复用 `stream-json` 长连接，大幅降低冷启动延迟，空闲超时自动回收。
- **Task Ledger 断点续跑（`src/ledger-cli.js`）**：按 `task_key` 记录步骤状态、产物与幂等规则（`safe_retry` / `verify_before_retry` / `once_only`），长任务中断后可安全 `resume`，防止重复执行发帖/提交等非幂等操作。
- **共享 MCP 长期记忆**：直接读写 `@modelcontextprotocol/server-memory` 的 JSONL 图谱，让手机端助手（如 Meta Muse）与云端/本机 CLI Agent 共用同一份记忆。
- **低成本自动记忆蒸馏（`src/distill.js`）**：会话 `reset`、空闲回收或每日 Cron 兜底时，自动调用任意便宜的 OpenAI 兼容小模型提炼长期事实写入图谱，内置 API Key / 密码 / 验证码 / 银行卡号正则拦截。
- **Outbox 长轮询通知**：支持 `POST /notify`（或 `./scripts/notify.sh`）推消息，客户端用 `GET /outbox?since=0&wait=30` 零压力实时同步。

---

## 30 秒快速开始

```bash
git clone https://github.com/goutou2424-ux/muse-agent-bridge.git
cd muse-agent-bridge
cp .env.example .env
```

编辑 `.env`，设置强随机 `BRIDGE_TOKEN`（可用 `openssl rand -hex 24` 生成），然后启动：

```bash
npm start
```

验证服务状态（`/health` 免鉴权）：

```bash
curl http://127.0.0.1:8787/health
```

写入一条初始记忆并测试自动蒸馏（`dry-run`）：

```bash
curl -X POST http://127.0.0.1:8787/memory/observe \
  -H "X-Token: $BRIDGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"entityName":"User_Preferences","entityType":"Profile","observations":["2026-01-01: Prefers concise answers"]}'

npm run distill:dry
```

---

## HTTP 接口一览

<details>
<summary>点击展开全部接口（除 <code>/health</code> 外均需携带 <code>X-Token</code> 或 <code>Authorization: Bearer</code>）</summary>

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /health` | 节点健康状态与可选 Chrome CDP 探测 |
| `POST /chat` | 交互式对话（支持 `channel` 热会话、`files` 附件、`model`/`effort`、`reset`） |
| `GET /chat/session?channel=...` | 查看当前频道热会话状态 |
| `POST /chat/reset` | 重置频道热会话（同时触发异步记忆蒸馏） |
| `POST /run` | 提交长任务（支持 `task_key` / `resume` 结合 Ledger 断点续跑） |
| `GET /jobs` / `GET /jobs/:id` | 查询作业列表或单个作业详情 |
| `GET /queue` | 查看当前运行中与排队中的任务 |
| `POST /upload` / `GET /uploads/:name` | Base64 文件/图片上传与回读 |
| `GET /ledgers` / `GET /ledgers/:task_key` / `POST /ledgers/:task_key` | 查看或更新任务账本 |
| `GET /memory?q=...` | 检索共享记忆图谱 |
| `POST /memory/observe` / `POST /memory/relation` | 写入记忆观察或实体关系 |
| `POST /memory/distill` | 手动触发一次记忆蒸馏（支持 `{"dryRun": true, "lookbackHours": 24}`） |
| `GET /outbox?since=0&wait=30` | 长轮询拉取通知消息 |
| `POST /notify` | 推送通知到 Outbox（命令行快捷脚本：`./scripts/notify.sh`） |
| `GET /models` / `GET /quota` / `GET /usage` | 查询后端模型列表与配额状态 |

</details>

---

## 生产部署与安全建议

- **部署模板**：[systemd 服务模板](examples/systemd/muse-agent-bridge.service.example) · [每日兜底蒸馏 Cron](examples/crontab.example) · [MCP 配置参考](examples/mcp_config.example.json)
- **网络隔离**：建议仅将 `BRIDGE_HOST` 绑定到 `127.0.0.1` 或 **Tailscale / WireGuard 内网 IP**，不要直接把明文 HTTP 暴露在公网。
- **密钥保护**：`.env` 与 `data/` 默认在 `.gitignore` 中忽略；未配置 `BRIDGE_TOKEN` 时服务会自动拒绝启动。

---

## v0.2.0 新特性

- **可插拔多后端适配（`src/adapters/index.js`）**：支持 Antigravity CLI（`agy`）、**OpenAI Codex CLI**（`codex`）与 **Claude Code**（`claude-code`），可通过 `AGENT_BACKEND` 全局指定或在 `POST /chat` / `POST /run` 中按请求传 `"backend"` 动态切换；`GET /backends` 可实时查看各 CLI 安装与版本状态。
- **实时 SSE 流式推送**：`POST /chat` 传入 `"stream": true` 或订阅 `GET /jobs/:id/stream`，实时接收 `init`、`progress`、`delta`、`done` 事件，并内置 403/限流/超时可读错误兜底。
- **零依赖轻量 Web 控制台（`GET /ui`）**：无需前端构建，单页查看后端状态、直接发起 SSE 对话、浏览 Jobs / Outbox 与检索共享 MCP 记忆图谱。
- **多端对话记忆蒸馏**：在 `.env` 配置 `TRANSCRIPT_DIRS` 即可自动扫描多端同步的 `transcript.jsonl` 并去重蒸馏进共享记忆。
- **Docker 一键部署**：附带 `Dockerfile` 与 `docker-compose.yml`，`cp .env.example .env（先在 .env 填入强随机 BRIDGE_TOKEN）后执行 docker compose up -d` 即可启动（默认仅绑定 `127.0.0.1` 防绕过宿主机防火墙；注意基础镜像不含 `agy`/`codex`/`claude` 二进制，如需在容器内调用 CLI 后端请自定义镜像或挂载宿主机二进制与认证目录）。

---

## Roadmap

- [x] Antigravity CLI (`agy`) 热会话桥接与串行任务队列
- [x] 步骤级 Task Ledger（`ledger-cli.js`）与幂等保护
- [x] 共享 MCP 记忆图谱 + OpenAI 兼容自动蒸馏
- [x] 可插拔后端适配：**OpenAI Codex CLI** 与 **Claude Code**（`GET /backends`，请求支持 `backend: "agy" | "codex" | "claude-code"`）
- [x] 实时 **SSE 流式进度**（`POST /chat` 支持 `stream: true`，新增 `GET /jobs/:id/stream`）与可读错误兜底回显
- [x] 多端 `transcript.jsonl` 记忆自动蒸馏（`TRANSCRIPT_DIRS`）
- [x] 零依赖轻量 **Web 控制台**（`GET /ui`：后端状态、SSE 实时对话、Jobs、Outbox、记忆图谱检索）
- [x] 开箱即用 `Dockerfile` 与一键 `docker compose up -d` 部署

---

## License

[MIT](LICENSE)

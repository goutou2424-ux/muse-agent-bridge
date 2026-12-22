<div align="center">

# Muse Agent Bridge

**让 Meta Muse 远程操控你电脑上的顶级 CLI AI Agent（Antigravity、Codex CLI、Claude Code），并双向共享自动整理的长期记忆——没有 Muse 也能直接用内置双语 Web 控制台。纯 Node.js，0 npm 依赖。**

[![Release](https://img.shields.io/github/v/release/goutou2424-ux/muse-agent-bridge?color=2563eb)](https://github.com/goutou2424-ux/muse-agent-bridge/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)](package.json)
[![Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen.svg)](package.json)
[![Tests](https://img.shields.io/badge/Tests-71%20passing-22c55e.svg)](package.json)

[![支持系统](https://img.shields.io/badge/支持系统-macOS%20%7C%20Linux%20%7C%20Windows-64748b.svg)](#30-秒快速上手)
[![支持AI](https://img.shields.io/badge/支持-Meta%20Muse%20%7C%20Claude%20Code%20%7C%20Codex%20%7C%20Antigravity-7c3aed.svg)](docs/meta-muse-guide-cn.md)
[![GitHub Stars](https://img.shields.io/github/stars/goutou2424-ux/muse-agent-bridge?style=social)](https://github.com/goutou2424-ux/muse-agent-bridge/stargazers)

[English](README.md) | **简体中文** | [Meta Muse 接入保姆级教程](docs/meta-muse-guide-cn.md) | [Skill 模板](examples/meta-muse-skill.md) | [更新日志](CHANGELOG.md)

</div>

---

## 界面预览

<p align="center">
  <img src="docs/images/ui-console-dark.png" alt="Muse Agent Bridge v0.5.0 Web 控制台（深色玻璃模式）" width="100%" />
</p>
<p align="center">
  <img src="docs/images/ui-memory-light.png" alt="共享 MCP 记忆图谱（暖纸浅色模式）" width="69%" valign="top" />
  <img src="docs/images/ui-mobile-light.png" alt="移动端上下文与配额底部抽屉（暖纸浅色模式）" width="28%" valign="top" />
</p>

---

## 它能帮你做什么？（大白话版）

1. **手机里用 Meta Muse 指挥电脑上的 AI 干活** *（👉 [5 分钟保姆级教程](docs/meta-muse-guide-cn.md) · [复制即用 Skill 模板](examples/meta-muse-skill.md)）*：
   出门在外跟手机里的 **Meta Muse** 说一句需求，它就能远程把写代码、查日志、修 Bug、跑测试这些重活交给家里电脑或服务器上的 **Codex / Claude Code / Antigravity**，做完自动把结果发回手机。
2. **手机和电脑共用一个“大脑”，不用反复交代背景**：
   电脑上聊过的项目配置、踩过的坑，系统会自动整理进同一份共享记忆文件，每天晚上还会自动帮你去重归档并留好备份；手机上问 Meta Muse 时它直接就知道最新情况，而且不需要装 Docker 或数据库。
3. **没有 Meta Muse 也能直接用**：
   自带一个打开就能用的中英双语网页控制台，电脑和手机浏览器都能直接聊、切不同 AI、同时让两个 AI 对比回答、看思考进度和剩余额度。

### 两种部署方式任选

| 方式 | 适合谁 | 说明 |
| :--- | :--- | :--- |
| **本地电脑直装（零成本）** | 想先免费体验、平时电脑常开的人 | 直接装在自己的 **macOS / Windows / Linux** 电脑上 + 免费 Tailscale，电脑开着手机就能连 |
| **云服务器 / 小主机（24 小时在线）** | 想电脑关机合盖也能随时手机派活、自动后台整理记忆 | 装在任意 Linux 云服务器、家里旧笔记本、Mac mini 或 NAS 上，支持 `systemd` 与 Docker Compose |

---

## 为什么做 `muse-agent-bridge`？

常见的终端 AI Agent（**Antigravity CLI**、**OpenAI Codex CLI**、**Claude Code**）通常局限在各自本地终端里，会话彼此孤立；而市面上现成的记忆框架往往要拉一整套 Docker + 向量/图数据库。

`muse-agent-bridge` 采用 **单进程、零 npm 依赖** 的纯 Node.js 架构，把本机 CLI Agent 变成带 Web 控制台、断点续跑与共享长期记忆的 HTTP/SSE 服务：

| 方案 | 依赖与基础设施 | 多后端与 Web UI | 断点安全续跑（账本） | 自动记忆蒸馏 |
| :--- | :--- | :---: | :---: | :---: |
| Mem0 / Graphiti / OpenMemory | Docker + 向量/图数据库 | ❌ | ❌ | ✅ |
| 仅限 Telegram 的 CLI 桥 | 强绑定 Telegram / tmux | ❌ | ❌ | ❌ |
| **`muse-agent-bridge`** | **纯 Node 18+，0 依赖** | ✅ (**`agy` / `codex` / `claude-code` + `/ui`**) | ✅ (**步骤级幂等保护**) | ✅ (**任意低价 OpenAI 兼容模型**) |

---

## 系统架构

```mermaid
flowchart LR
    Client["Meta Muse（手机端总指挥）<br/>Web 控制台 (/ui) · 自动化脚本"] <-->|"HTTP + SSE (X-Token / Tailscale)<br/>/chat /run /memory /jobs /outbox"| Bridge["src/bridge.js<br/>• 常驻热会话<br/>• 串行队列与任务取消<br/>• 任务账本与附件上传"]
    Bridge <--> Adapters["src/adapters/<br/>Antigravity · Codex · Claude Code"]
    Bridge <--> Memory[("data/memory.json<br/>(MCP Memory JSONL)")]
    Adapters <--> Memory
    Bridge -->|"重置 / 空闲 / 定时"| Distill["src/distill.js + src/dream.js<br/>(二阶段核查蒸馏 V2 + 夜间梦境整理)"]
    Distill -->|"统一文件锁 + 隐私脱敏 + WAL"| Memory
    Distill -->|"推送通知"| Bridge
```

---

## 核心特性

- **零 npm 依赖 + 71 项内置自动化测试**：纯 Node.js 18+ 内置模块运行，模块化 `src/bridge/` 架构并自带 `node:test` 单元与 HTTP/SSE 集成测试（`npm test`）。
- **可插拔多 CLI 后端（`src/adapters/`）**：同时支持 **Antigravity (`agy`)**、**OpenAI Codex CLI (`codex`)** 与 **Claude Code (`claude-code`)**，可按请求或直接在网页端切换（`GET /backends`）。
- **内置中英双语 Web 控制台（`GET /ui`，v0.5.0）**：支持**深色玻璃 / 暖纸浅色**双主题、桌面悬浮弹层与手机全宽底部抽屉自适应的**上下文与 3 列横排配额面板**、实时流光思考胶囊与无框执行时间线、红绿 `diff` 代码块高亮、时间分组侧栏（行内重命名与删除撤销）、`Ctrl+K` 快捷搜索、`@memory` 引用、`/compare` 并行多模型对比、追问排队、刷新自动续流、附件预览与一键蒸馏。
- **常驻热会话与安全取消**：按频道复用常驻进程减少冷启动延迟，空闲自动回收，支持 `POST /jobs/:id/cancel` 随时中止任务。
- **任务账本与防重续跑（`src/ledger-cli.js`）**：记录步骤状态、产物与幂等策略（`safe_retry` / `verify_before_retry` / `once_only`），长任务中断后可安全续跑。
- **共享 MCP 记忆图谱**：在跨进程文件锁保护下直接读写 `@modelcontextprotocol/server-memory` JSONL 文件，让手机端、网页端和终端 Agent 共用同一份长期记忆。
- **低成本自动记忆蒸馏 V2 与夜间梦境整理（`src/distill.js`、`src/dream.js`、`src/memory-privacy.js`）**：
  - 支持桥接对话、多设备 `transcript.jsonl`（`TRANSCRIPT_DIRS`）以及可选开启的 **Codex CLI 会话蒸馏**（`CODEX_DISTILL_ENABLED=true`），支持**主备模型自动容灾**（`DISTILL_FALLBACK_*`）、瞬时配额/例行打卡噪音过滤以及可选**二阶段事实核查**（`DISTILL_VERIFY=true`）。
  - **夜间梦境整理（`npm run dream` / `POST /memory/dream`）**：定期安全去重、合并压缩与归档至 `memory-archive.jsonl`，内置保真护栏（保留 IP/端口/路径/版本号/未来日期/踩坑教训）、写前自动备份与 WAL 崩溃恢复，并共用统一的 `MEMORY_FILE` 跨进程写锁。
  - 内置出站前隐私脱敏、可配置的 `MEMORY_PROTECTED_ENTITIES` 受保护实体、置顶敏感条保护与全链路防符号链接穿越（`lstat` + `realpath` + `O_NOFOLLOW`）。
- **Outbox 长轮询通知**：通过 `POST /notify`（或 `scripts/notify.sh`）推送结果，客户端用 `GET /outbox?since=0&wait=30` 低开销拉取。

---

## 30 秒快速上手

```bash
git clone https://github.com/goutou2424-ux/muse-agent-bridge.git
cd muse-agent-bridge
cp .env.example .env
# 编辑 .env：填入强随机 BRIDGE_TOKEN（如 `openssl rand -hex 24`），
# 选择默认 AGENT_BACKEND（agy | codex | claude-code），按需填入 DISTILL_API_KEY
npm start
```

浏览器打开 **`http://127.0.0.1:8787/ui`**，填入 `BRIDGE_TOKEN` 点击连接即可使用。

常用接口自检：

```bash
# 1. 健康检查与可用 CLI 后端
curl http://127.0.0.1:8787/health
curl -H "X-Token: $BRIDGE_TOKEN" http://127.0.0.1:8787/backends

# 2. 向共享 MCP 记忆写入一条记录
curl -X POST http://127.0.0.1:8787/memory/observe \
  -H "X-Token: $BRIDGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"entityName":"User_Profile","entityType":"Person","observations":["2026-12-12：回复保持简洁，先给结论再给依据。"]}'

# 3. 本地试跑一次记忆蒸馏（不写盘）
npm run distill:dry
```

### Docker Compose 启动

```bash
cp .env.example .env
# 先在 .env 中设置强随机 BRIDGE_TOKEN
docker compose up -d
```

> 默认仅绑定 `127.0.0.1:8787` 并使用命名卷持久化数据。基础 Node 镜像不含 `agy`/`codex`/`claude` 二进制，如需在容器内调用 CLI 后端请挂载宿主机二进制与认证目录，或扩展 `Dockerfile`。

---

## 可选：开启 Codex CLI 会话自动蒸馏

在 `.env` 中显式启用（默认关闭，防止升级后意外导出历史会话）：

```env
CODEX_DISTILL_ENABLED=true
# CODEX_SESSIONS_DIR=~/.codex/sessions
# CODEX_DISTILL_SINCE=2026-12-12T00:00:00Z
```

支持手动执行或配置定时巡检：

```bash
# 手动单独蒸馏 Codex 会话
node src/distill.js --codex-only

# crontab 示例：每 30 分钟巡检一次（无新会话时秒退、零模型调用）
*/30 * * * * /usr/bin/node /path/to/muse-agent-bridge/src/distill.js --codex-only >> /path/to/distill.log 2>&1
```

---

<details>
<summary><b>HTTP 接口参考（点击展开）</b></summary>

除 `/health` 和 `/ui` 外，其余接口均需携带 `X-Token: <BRIDGE_TOKEN>` 或 `Authorization: Bearer <BRIDGE_TOKEN>`。

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` | `/ui` | 内置中英双语 Web 控制台 |
| `GET` | `/health` | 节点健康状态、队列概览、可选 Chrome CDP 状态 |
| `GET` | `/backends` | 查询可用 CLI 后端（`agy`、`codex`、`claude-code`） |
| `GET` | `/models` | 查询当前后端可用模型列表 |
| `GET` | `/quota`、`/usage` | 读取缓存的 Agent 额度与用量状态 |
| `POST` | `/chat` | 连续对话（常驻热进程、支持 SSE 流式进度与附件） |
| `GET` | `/chat/session` | 查看各频道热会话状态 |
| `POST` | `/chat/reset` | 重置热会话并触发自动记忆蒸馏 |
| `POST` | `/run` | 提交异步后台任务（支持 `task_key` 与账本断点续跑） |
| `GET` | `/jobs`、`/jobs/:id` | 查询任务列表或单个任务详情 |
| `GET` | `/jobs/:id/stream` | 订阅任务实时 SSE 事件流 |
| `POST` | `/jobs/:id/cancel` | 取消排队中或运行中的任务 |
| `GET` | `/queue` | 查看当前串行/并行队列状态 |
| `POST` | `/upload` | 上传 `/chat` 附件 |
| `GET` | `/uploads/:name` | 下载已上传附件（防符号链接穿越） |
| `GET` | `/memory?q=` | 检索共享 MCP 记忆图谱 |
| `POST` | `/memory/observe` | 向指定实体追加观察记录 |
| `POST` | `/memory/relation` | 新增实体间关系 |
| `POST` | `/memory/distill` | 触发记忆蒸馏（支持 `dryRun`、`lookbackHours`、`codexOnly`、`includeCodex`） |
| `POST` | `/memory/dream` | 触发记忆梦境整理与归档（支持 `dryRun`、`callApi`、`force`、`entity`） |
| `GET` | `/ledgers`、`/ledgers/:key` | 查看任务账本 |
| `POST`/`PATCH` | `/ledgers/:key` | 创建或更新任务账本步骤 |
| `POST` | `/notify` | 向 Outbox 写入通知消息 |
| `GET` | `/outbox?since=0&wait=30` | 长轮询拉取通知 |

</details>

---

## 安全建议

- **网络隔离**：`BRIDGE_HOST` 仅绑定 `127.0.0.1` 或 **Tailscale / WireGuard 内网 IP**，不要直接将明文 HTTP 暴露在公网。
- **密钥管理**：`.env` 已在 `.gitignore` 中排除，请使用强随机 `BRIDGE_TOKEN`，二次开发提交前建议跑 `gitleaks` 校验。
- **蒸馏安全边界**：常规与 Codex 蒸馏均在子进程剥离敏感环境变量、防符号链接穿越，并拦截 API Key、密码、验证码、URL 凭证及明确拒录的对话。

---

## 开源协议

[MIT](LICENSE)

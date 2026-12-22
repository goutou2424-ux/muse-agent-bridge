# Meta Muse 接入保姆级教程

用手机上的 **Meta Muse** 当总指挥，通过内网（Tailscale / WireGuard）远程操控家里电脑或服务器上的 **Antigravity (`agy`)**、**OpenAI Codex CLI (`codex`)** 和 **Claude Code (`claude-code`)**，并让它们与 Muse **双向共享同一份长期记忆**。

> **两种部署方式任选**：
> - **本地电脑版（零成本）**：直接装在自己日常用的 **macOS / Windows / Linux** 电脑上 + 免费 Tailscale，电脑开着手机就能连。
> - **云服务器 / 小主机版（24 小时在线）**：装在 Linux 云服务器、家里旧笔记本、Mac mini 或 NAS 上，电脑关机合盖也能随时手机派活、凌晨自动整理记忆。
>
> **没有 Meta Muse 也能直接用**：启动服务后打开 `http://127.0.0.1:8787/ui` 即可使用内置中英双语 Web 控制台。

---

## 这套架构能干什么？

```mermaid
flowchart LR
    Muse["📱 Meta Muse（手机端总指挥）<br/>语音/文字派活 · 查进度 · 读共享记忆"] <-->|"Tailscale 内网 HTTP/SSE<br/>X-Token 鉴权"| Bridge["🖥️ Muse Agent Bridge（电脑/服务器）<br/>常驻热会话 · 任务队列 · 断点账本"]
    Bridge <--> Agents["🤖 本机最强 CLI Agent 军团<br/>Antigravity · Codex CLI · Claude Code"]
    Bridge <--> Mem[("🧠 共享记忆 data/memory.json<br/>自动蒸馏 V2 + 夜间梦境归档")]
    Bridge -->|"任务完成主动推送 /outbox"| Muse
```

- **手机一句话派重活**：出门在外跟 Meta Muse 说一句“让电脑上的 Codex 帮我修一下登录页报错并跑单测”，重活全在电脑本机跑，不卡手机、不烧 Muse 自己的重任务额度。
- **多 AI 随时切换**：同一个桥接服务背后可以同时挂 `agy`、`codex`、`claude-code`，想写大段代码切 Codex/Claude Code，想查复杂流程切 Antigravity。
- **跨设备共享长期记忆**：你在电脑上写代码踩过的坑、项目配置和个人习惯，会被 `src/distill.js` 自动蒸馏进 `memory.json`，晚上由 `src/dream.js` 自动去重归档；手机上的 Meta Muse 直接拉取 `GET /memory` 就能知道最新上下文，不用反复贴背景。
- **干完主动回传**：长任务走异步 `/run` + 任务账本（断电可断点续跑），完成后通过 `/outbox` 推给 Muse。

---

## 第 1 步：在电脑或服务器上启动桥接服务

环境要求：**Node.js 18+**（零 npm 依赖，无需 Docker 或数据库），并至少安装了一个 CLI Agent（`agy` / `codex` / `claude`）。

```bash
git clone https://github.com/goutou2424-ux/muse-agent-bridge.git
cd muse-agent-bridge
cp .env.example .env
```

生成一个强随机 Token：

```bash
openssl rand -hex 24
```

编辑 `.env`，关键配置如下：

```env
# 强烈建议只绑定本机或 Tailscale 内网 IP（切勿直接裸奔公网 HTTP）
BRIDGE_HOST=100.x.y.z
BRIDGE_PORT=8787
BRIDGE_TOKEN=<填入上面生成的随机Token>
NODE_NAME=my-workstation

# 默认后端：agy | codex | claude-code
AGENT_BACKEND=claude-code
AGY_WORKDIR=/path/to/your/workspace

# 可选：开启自动记忆蒸馏与夜间梦境整理（任意低价 OpenAI 兼容 API）
DISTILL_API_BASE=https://api.openai.com/v1
DISTILL_API_KEY=<你的低价模型API_KEY>
DISTILL_MODEL=gpt-4o-mini
DISTILL_VERIFY=true
```

启动并验证：

```bash
npm start
# 新开终端自检：
curl http://100.x.y.z:8787/health
curl -H "X-Token: <你的Token>" http://100.x.y.z:8787/backends
```

浏览器访问 `http://100.x.y.z:8787/ui` 也能同时看到自带的 Web 控制台。

---

## 第 2 步：配置内网互通（推荐 Tailscale）

1. 在运行桥接服务的电脑/服务器，以及你的手机上分别安装并登录同一个 [Tailscale](https://tailscale.com/) 账号。
2. 查看电脑的 Tailscale IP（形如 `100.x.y.z`），填进 `.env` 的 `BRIDGE_HOST`。
3. 确认手机浏览器能打开 `http://100.x.y.z:8787/health` 并返回 `{"ok": true, ...}`。

> 安全提示：不要用公网端口映射直接暴露明文 HTTP；如果确实需要域名访问，请套一层 HTTPS 反向代理（如 Caddy / Nginx）并保持强随机 `BRIDGE_TOKEN`。

---

## 第 3 步：把桥接能力交给 Meta Muse

我们准备了一份开箱即用、完全脱敏的通用 Skill 模板：👉 [examples/meta-muse-skill.md](../examples/meta-muse-skill.md)。

将模板中的 3 个占位符替换成你自己的值，放到 Meta Muse 的 Skill / 自定义指令目录中：

- `<TAILSCALE_IP>` → 你电脑的 Tailscale IP（如 `100.x.y.z`）
- `<BRIDGE_PORT>` → 默认 `8787`
- `<BRIDGE_TOKEN>` → `.env` 中设置的强随机 Token

配好后，Meta Muse 就具备了以下 4 项核心能力：

| 你对 Meta Muse 说的话 | Muse 背后调用的接口 | 实际效果 |
| :--- | :--- | :--- |
| “帮我看看家里电脑挂了哪些 AI 后端和剩余额度” | `GET /backends` + `GET /quota` | 立刻返回本机可用的 `agy`/`codex`/`claude-code` 与额度 |
| “让 Codex 去检查下 `my-app` 的报错并修好” | `POST /chat` (`backend: "codex"`) | 复用热会话直接在电脑工作区排障修改并返回结果 |
| “在后台跑一套完整的重构和测试，做完喊我” | `POST /run` (`task_key: "..."`) | 异步队列执行 + 账本防重，做完通过 `GET /outbox` 回传 |
| “把咱们刚定下的部署方案记住 / 查一下我之前的服务器配置” | `POST /memory/observe` / `GET /memory?q=...` | 与电脑上的所有 CLI Agent 双向共享同一份 `memory.json` |

---

## 第 4 步：开启共享记忆自动蒸馏与夜间整理（可选）

### 1. 让电脑上的 CLI Agent 也共用这份记忆
如果你在电脑上使用 MCP Memory（`@modelcontextprotocol/server-memory`），把 MCP 配置里的 `MEMORY_FILE_PATH` 指向同一个 `data/memory.json` 即可实现**三端（Meta Muse + Web 控制台 + 终端 CLI Agent）共用一份记忆图谱**。

### 2. 自动蒸馏与夜间梦境整理
先本地试跑预览（**0 模型调用、不写盘**）：

```bash
npm run distill:dry
npm run dream:dry
```

确认无误后可配进 `crontab`（全自动后台运行）：

```cron
# 每 30 分钟增量蒸馏最近对话（无新对话时秒退，零消耗）
*/30 * * * * cd /path/to/muse-agent-bridge && /usr/bin/node src/distill.js >> /tmp/muse-distill.log 2>&1

# 每天凌晨 04:00 执行一次崩溃安全的夜间记忆去重与归档（自动保留 30 份备份）
0 4 * * * cd /path/to/muse-agent-bridge && /usr/bin/node src/dream.js >> /tmp/muse-dream.log 2>&1
```

---

## 常见问题

**Q：没有 Meta Muse 也能用吗？**  
完全可以。直接访问 `http://127.0.0.1:8787/ui` 就是完整的双语 Web 控制台（支持深浅双主题、手机底部抽屉、`/compare` 多模型并行对比、流式思考时间线、记忆面板）。

**Q：记忆会不会泄露我的密码、API Key 或隐私对话？**  
不会。`src/memory-privacy.js` 在发往任何外部蒸馏/整理模型前会自动脱敏并拦截 API Key、Basic/Bearer 凭证、私钥、密码、验证码、银行卡号，以及包含“不要记录 / 请勿记录 / do not save”的对话；还可通过 `.env` 里的 `MEMORY_PROTECTED_ENTITIES` 锁定特定敏感实体禁止自动改写。

**Q：万一夜间整理写到一半断电怎么办？**  
`src/dream.js` 采用事务型 WAL（`dream-pending.json`）+ 写前自动备份（保留 30 份）+ 跨进程文件锁；即使重命名瞬间断电，下次读写也会自动按 `sha256` 哈希恢复归档与状态，不会损坏主记忆。

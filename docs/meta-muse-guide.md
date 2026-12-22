# Meta Muse Integration Guide

Use **Meta Muse** on your phone as a lightweight commander to remotely control desktop CLI AI agents (**Antigravity `agy`**, **OpenAI Codex CLI `codex`**, and **Claude Code `claude-code`**) over your private network, while sharing a single auto-maintained long-term memory graph.

> **Two ways to host it:**
> - **Your own PC ($0 cost)**: Run directly on your **macOS / Windows / Linux** machine with free Tailscale (accessible from your phone whenever your PC is awake).
> - **Cloud VPS / always-on mini PC (24/7)**: Run on any Linux VPS, Mac mini, old laptop, or NAS so mobile dispatch and nightly memory dreaming keep working even when your laptop is closed.
>
> **Works standalone too:** Don't use Meta Muse? Open `http://127.0.0.1:8787/ui` for the built-in bilingual Web Console with full mobile support.

---

## How It Works

```mermaid
flowchart LR
    Muse["📱 Meta Muse (Mobile Commander)<br/>Voice / Chat · Status · Shared Memory"] <-->|"Tailscale Private HTTP/SSE<br/>X-Token Auth"| Bridge["🖥️ Muse Agent Bridge (Desktop / Server)<br/>Warm Sessions · Queue · Task Ledger"]
    Bridge <--> Agents["🤖 Local CLI AI Agents<br/>Antigravity · Codex CLI · Claude Code"]
    Bridge <--> Mem[("🧠 Shared Memory data/memory.json<br/>Distillation V2 + Nightly Dreaming")]
    Bridge -->|"Async Completion Alerts (/outbox)"| Muse
```

- **Delegate heavy work from your phone**: Ask Meta Muse to have Codex or Claude Code fix a bug, run tests, or inspect logs on your workstation without sitting at your desk.
- **Switch CLI backends per request**: Route each task to `agy`, `codex`, or `claude-code` through one HTTP API.
- **Shared memory in plain JSONL**: Decisions and lessons from coding sessions are distilled into `data/memory.json` and consolidated nightly by `src/dream.js`. Meta Muse reads `GET /memory` directly instead of relying on manual copy-pasting.
- **Crash-safe async tasks and notifications**: Long tasks run via `/run` with step-level idempotent ledgers and send completion alerts through `/outbox`.

---

## Step 1: Start the Bridge on Your Workstation / Server

Prerequisites: **Node.js 18+** (zero npm dependencies, no Docker/vector DB needed) and at least one CLI agent installed (`agy`, `codex`, or `claude`).

```bash
git clone https://github.com/goutou2424-ux/muse-agent-bridge.git
cd muse-agent-bridge
cp .env.example .env
openssl rand -hex 24
```

Configure `.env`:

```env
# Bind to loopback or your Tailscale private IP (never expose plain HTTP publicly)
BRIDGE_HOST=100.x.y.z
BRIDGE_PORT=8787
BRIDGE_TOKEN=<paste-generated-hex-token>
NODE_NAME=my-workstation

# Default backend: agy | codex | claude-code
AGENT_BACKEND=claude-code
AGY_WORKDIR=/path/to/your/workspace

# Optional: low-cost OpenAI-compatible LLM for Memory Distillation V2 & Nightly Dreaming
DISTILL_API_BASE=https://api.openai.com/v1
DISTILL_API_KEY=<your-low-cost-llm-key>
DISTILL_MODEL=gpt-4o-mini
DISTILL_VERIFY=true
```

Start and verify:

```bash
npm start
curl http://100.x.y.z:8787/health
curl -H "X-Token: <BRIDGE_TOKEN>" http://100.x.y.z:8787/backends
```

---

## Step 2: Connect Over a Private Network (Tailscale Recommended)

1. Install [Tailscale](https://tailscale.com/) on both your workstation/server and your phone.
2. Set `BRIDGE_HOST` to your workstation's Tailscale IP (`100.x.y.z`).
3. Confirm `http://100.x.y.z:8787/health` returns `{"ok": true, ...}` from your phone.

---

## Step 3: Load the Skill Template into Meta Muse

Copy the sanitized template from [examples/meta-muse-skill.md](../examples/meta-muse-skill.md) into your Meta Muse skills or custom instructions and replace three placeholders:

- `<TAILSCALE_IP>` -> your machine's Tailscale IP
- `<BRIDGE_PORT>` -> `8787` (default)
- `<BRIDGE_TOKEN>` -> your `.env` secret token

Once loaded, you can ask Meta Muse:
- *"Check which CLI agents and quotas are available on my workstation."* → `GET /backends` + `GET /quota`
- *"Have Codex inspect the failing unit tests in my repo and fix them."* → `POST /chat` (`backend: "codex"`)
- *"Run the full migration in the background and notify me when done."* → `POST /run` + `GET /outbox`
- *"Remember this deployment rule / look up my server setup in shared memory."* → `POST /memory/observe` / `GET /memory?q=...`

---

## Step 4: Enable Shared MCP Memory & Nightly Consolidation (Optional)

Point `@modelcontextprotocol/server-memory` (`MEMORY_FILE_PATH`) to the same `data/memory.json` so Meta Muse, the Web Console, and your local CLI agents all read and write the same file-locked knowledge graph.

Preview locally first (**0 API calls, read-only**):

```bash
npm run distill:dry
npm run dream:dry
```

Then schedule via cron:

```cron
*/30 * * * * cd /path/to/muse-agent-bridge && /usr/bin/node src/distill.js >> /tmp/muse-distill.log 2>&1
0 4 * * * cd /path/to/muse-agent-bridge && /usr/bin/node src/dream.js >> /tmp/muse-dream.log 2>&1
```

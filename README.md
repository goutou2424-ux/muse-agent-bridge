<div align="center">

# Muse Agent Bridge

**Zero-dependency HTTP bridge, task ledger, and auto-distilled shared MCP memory for CLI AI agents.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)](package.json)
[![Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen.svg)](package.json)
[![GitHub Stars](https://img.shields.io/github/stars/goutou2424-ux/muse-agent-bridge?style=social)](https://github.com/goutou2424-ux/muse-agent-bridge/stargazers)

**English** | [简体中文](README_CN.md)

</div>

---

## Why `muse-agent-bridge`?

Most terminal AI agents (Antigravity CLI, Claude Code, Codex CLI) live inside a local shell with isolated sessions, while existing memory stacks require heavy databases (Docker + Neo4j / Postgres / vector stores).

`muse-agent-bridge` gives you a **single-process, zero-npm-dependency** Node.js backbone that turns your CLI agent into a stateful, multi-client service with shared long-term memory:

| Solution | Dependencies & Infra | Cross-Client Bridge | Crash-Safe Resume (Ledger) | Auto Memory Distillation |
| :--- | :--- | :---: | :---: | :---: |
| Mem0 / Graphiti / OpenMemory | Docker + Vector/Graph DB | ❌ | ❌ | ✅ |
| Telegram-only CLI Bridges | Tied to Telegram / tmux | ✅ (Telegram only) | ❌ | ❌ |
| **`muse-agent-bridge`** | **Pure Node 18+, 0 deps** | ✅ (**Generic HTTP + Outbox**) | ✅ (**Step-level Idempotency**) | ✅ (**Any cheap OpenAI-compatible LLM**) |

---

## Architecture

```mermaid
flowchart LR
    Client["Mobile / Web Client\n(Meta Muse, App, Script)"] <-->|"HTTP (X-Token / Tailscale)\n/chat /run /memory /outbox"| Bridge["src/bridge.js\n• Warm Stream Sessions\n• Serial Queue & Timeout\n• Task Ledger Injector\n• Outbox Long-Poll"]
    Bridge <--> Agent["CLI Agent (agy)\n+ MCP Tools / CDP"]
    Bridge <--> Memory[("data/memory.json\n(MCP Memory JSONL)")]
    Agent <--> Memory
    Bridge -->|"on reset / idle / cron"| Distill["src/distill.js\n(Low-Cost OpenAI-Compatible LLM)"]
    Distill -->|"dedup + PII filter"| Memory
    Distill -->|"notify"| Bridge
```

---

## Key Features

- **Zero npm Dependencies**: Runs on pure Node.js 18+ built-in modules. Clone, configure `.env`, and start in 30 seconds.
- **Warm Stream Sessions**: Keeps per-channel `stream-json` workers alive to eliminate cold-start latency, with automatic idle reaping.
- **Task Ledger & Safe Resume (`src/ledger-cli.js`)**: Tracks step status, artifacts, and idempotency rules (`safe_retry` / `verify_before_retry` / `once_only`) so long-running jobs can resume safely without repeating side-effect actions.
- **Shared MCP Memory Graph**: Reads and writes `@modelcontextprotocol/server-memory` JSONL directly, letting mobile assistants and CLI agents share one unified knowledge graph.
- **Automated Low-Cost Memory Distillation (`src/distill.js`)**: Triggered on session `reset`, idle timeout, or daily cron. Sends recent `/chat` turns to any fast, cheap OpenAI-compatible model to extract durable facts—with built-in regex guardrails against API keys, passwords, OTPs, and card numbers.
- **Outbox Long-Polling**: Push notifications via `POST /notify` (or `scripts/notify.sh`) and pull them with zero polling waste via `GET /outbox?since=0&wait=30`.

---

## 30-Second Quick Start

```bash
git clone https://github.com/goutou2424-ux/muse-agent-bridge.git
cd muse-agent-bridge
cp .env.example .env
```

Set a strong `BRIDGE_TOKEN` in `.env` (e.g. `openssl rand -hex 24`), then start the bridge:

```bash
npm start
```

Verify health (`/health` requires no token):

```bash
curl http://127.0.0.1:8787/health
```

Seed an entity in the shared memory graph and test distillation (`dry-run`):

```bash
curl -X POST http://127.0.0.1:8787/memory/observe \
  -H "X-Token: $BRIDGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"entityName":"User_Preferences","entityType":"Profile","observations":["2026-01-01: Prefers concise answers"]}'

npm run distill:dry
```

---

## HTTP API Reference

<details>
<summary>Click to expand all endpoints (all routes except <code>/health</code> require <code>X-Token</code> or <code>Authorization: Bearer</code>)</summary>

| Method & Path | Description |
| :--- | :--- |
| `GET /health` | Node health check and optional Chrome CDP probe |
| `POST /chat` | Interactive chat (`channel`, `files`, `model`, `effort`, `reset`) |
| `GET /chat/session?channel=...` | Inspect active warm session state |
| `POST /chat/reset` | Reset warm session for a channel (triggers async distillation) |
| `POST /run` | Submit queued long-running job (`task_key` / `resume` with Ledger) |
| `GET /jobs` / `GET /jobs/:id` | List recent jobs or fetch full job result |
| `GET /queue` | Inspect currently running and queued jobs |
| `POST /upload` / `GET /uploads/:name` | Upload Base64 files/images and serve attachments |
| `GET /ledgers` / `GET /ledgers/:task_key` / `POST /ledgers/:task_key` | Read or update task ledger steps and artifacts |
| `GET /memory?q=...` | Query shared MCP memory graph |
| `POST /memory/observe` / `POST /memory/relation` | Append observations or relations to memory graph |
| `POST /memory/distill` | Manually trigger memory distillation (`{"dryRun": true, "lookbackHours": 24}`) |
| `GET /outbox?since=0&wait=30` | Long-poll outbound notifications |
| `POST /notify` | Push notification to outbox (CLI wrapper: `./scripts/notify.sh`) |
| `GET /models` / `GET /quota` / `GET /usage` | Query backend models and quota usage |

</details>

---

## Production & Security

- **Deployment templates**: [systemd service](examples/systemd/muse-agent-bridge.service.example) · [daily fallback cron](examples/crontab.example) · [MCP config](examples/mcp_config.example.json)
- **Network**: Bind `BRIDGE_HOST` to `127.0.0.1` or a private **Tailscale / WireGuard** IP—avoid exposing plain HTTP to the public internet.
- **Secrets**: `.env` and `data/` are excluded via `.gitignore`. `src/bridge.js` refuses to start if `BRIDGE_TOKEN` is unset.

---

## What's New in v0.2.0

- **Pluggable CLI Backends (`src/adapters/index.js`)**: Switch between Antigravity CLI (`agy`), **OpenAI Codex CLI** (`codex`), and **Claude Code** (`claude-code`) globally via `AGENT_BACKEND` or per request via `"backend"` in `POST /chat` and `POST /run`. Check installation & versions at `GET /backends`.
- **Live SSE Streaming**: Pass `"stream": true` to `POST /chat` or subscribe to `GET /jobs/:id/stream` for real-time `init`, `progress`, `delta`, and `done` events.
- **Zero-Dependency Web UI (`GET /ui`)**: Built-in single-page console to inspect backends, chat over SSE, monitor jobs/outbox, and search the shared MCP memory graph.
- **Multi-Source Memory Distillation**: Configure `TRANSCRIPT_DIRS` in `.env` to distill synced desktop/CLI `transcript.jsonl` files alongside bridge jobs.
- **Docker Compose Deployment**: Run `cp .env.example .env && # set a strong BRIDGE_TOKEN in .env
docker compose up -d` (binds `127.0.0.1` by default; note that the minimal Node image does not bundle `agy`/`codex`/`claude` CLIs—mount host binaries or extend the Dockerfile if you invoke CLI backends inside the container).

---

## Roadmap

- [x] Antigravity CLI (`agy`) warm stream-json bridge & serial task queue
- [x] Step-level Task Ledger (`ledger-cli.js`) with idempotency policies
- [x] Shared MCP memory graph + OpenAI-compatible auto-distillation
- [x] Pluggable backend adapters for **OpenAI Codex CLI** and **Claude Code** (`GET /backends`, `backend: "agy" | "codex" | "claude-code"`)
- [x] Real-time **SSE streaming** (`POST /chat` with `stream: true`, `GET /jobs/:id/stream`) & readable fallback error replies
- [x] Multi-device `transcript.jsonl` memory distillation (`TRANSCRIPT_DIRS`)
- [x] Optional zero-dependency **Web UI Console** (`GET /ui`) for backends, live SSE chat, jobs, outbox, and memory graph browsing
- [x] Ready-to-use `Dockerfile` & one-line `docker compose up -d` setup

---

## License

[MIT](LICENSE)

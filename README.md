<div align="center">

# Muse Agent Bridge

**Let Meta Muse remotely command your desktop CLI AI agents (Antigravity, Codex CLI, Claude Code) and share auto-maintained long-term MCP memory — works standalone with a built-in Web Console too. Pure Node.js, 0 npm dependencies.**

[![Release](https://img.shields.io/github/v/release/goutou2424-ux/muse-agent-bridge?color=2563eb)](https://github.com/goutou2424-ux/muse-agent-bridge/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)](package.json)
[![Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen.svg)](package.json)
[![Tests](https://img.shields.io/badge/Tests-71%20passing-22c55e.svg)](package.json)

[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748b.svg)](#30-second-quick-start)
[![Works With](https://img.shields.io/badge/Works%20With-Meta%20Muse%20%7C%20Claude%20Code%20%7C%20Codex%20%7C%20Antigravity-7c3aed.svg)](docs/meta-muse-guide.md)
[![GitHub Stars](https://img.shields.io/github/stars/goutou2424-ux/muse-agent-bridge?style=social)](https://github.com/goutou2424-ux/muse-agent-bridge/stargazers)

**English** | [简体中文](README_CN.md) | [Meta Muse Setup Guide](docs/meta-muse-guide.md) | [Skill Template](examples/meta-muse-skill.md) | [Changelog](CHANGELOG.md)

</div>

---

## Preview

<p align="center">
  <img src="docs/images/ui-console-dark.png" alt="Muse Agent Bridge v0.5.0 Web Console (Dark Glass Mode)" width="100%" />
</p>
<p align="center">
  <img src="docs/images/ui-memory-light.png" alt="Shared MCP Memory Graph (Warm Paper Light Mode)" width="69%" valign="top" />
  <img src="docs/images/ui-mobile-light.png" alt="Mobile Context & Quota Bottom Sheet (Warm Paper Light Mode)" width="28%" valign="top" />
</p>

---

## What Can You Do With It? (Plain English)

1. **Control Your PC's AI Coding Agents from Meta Muse on Your Phone** *(👉 [5-Minute Setup Guide](docs/meta-muse-guide.md) · [Copy-Paste Skill](examples/meta-muse-skill.md))*:
   Tell **Meta Muse** what you need while away from your desk—it delegates heavy coding, debugging, and testing to **Codex CLI**, **Claude Code**, or **Antigravity** on your home PC/server and notifies you when finished.
2. **One Shared Memory Across Phone & Desktop (No Docker, No Database)**:
   Important decisions and pitfalls from your coding sessions are automatically saved into one shared memory file and cleaned up nightly with automatic backups, so Meta Muse and your coding agents always share the same context.
3. **Works Standalone Without Meta Muse**:
   Open the built-in bilingual Web Console in any desktop or phone browser to chat, switch AI backends, compare two AIs side by side (`/compare`), and check live thinking progress & remaining quotas.

### Two Ways to Run It

| Setup | Best For | How It Works |
| :--- | :--- | :--- |
| **Your Own PC ($0 Cost)** | Quick start without renting a VPS | Run directly on your **macOS / Linux / Windows** computer with free Tailscale—accessible from your phone whenever your PC is awake |
| **Cloud VPS / Home Mini PC (24/7)** | Always-on mobile control & nightly cron jobs | Run on any Linux VPS, Mac mini, old laptop, or NAS (`systemd` / Docker Compose)—works even when your laptop is closed |

---

## Why `muse-agent-bridge`?

Most CLI AI agents (**Antigravity CLI**, **OpenAI Codex CLI**, **Claude Code**) stay confined to a local terminal with isolated sessions, while existing memory platforms often require Docker + vector/graph databases.

`muse-agent-bridge` is a **single-process, zero-npm-dependency** Node.js backbone that turns your local CLI agents into a stateful HTTP/SSE service with a built-in Web Console and shared long-term memory:

| Solution | Dependencies & Infra | Multi-Backend & Web UI | Crash-Safe Resume (Ledger) | Auto Memory Distillation |
| :--- | :--- | :---: | :---: | :---: |
| Mem0 / Graphiti / OpenMemory | Docker + Vector/Graph DB | ❌ | ❌ | ✅ |
| Telegram-only CLI Bridges | Tied to Telegram / tmux | ❌ | ❌ | ❌ |
| **`muse-agent-bridge`** | **Pure Node 18+, 0 deps** | ✅ (**`agy` / `codex` / `claude-code` + `/ui`**) | ✅ (**Step-level Idempotency**) | ✅ (**Any cheap OpenAI-compatible LLM**) |

---

## Architecture

```mermaid
flowchart LR
    Client["Meta Muse (Mobile Commander)<br/>Web Console (/ui) · Scripts"] <-->|"HTTP + SSE (X-Token / Tailscale)<br/>/chat /run /memory /jobs /outbox"| Bridge["src/bridge.js<br/>• Warm Stream Sessions<br/>• Serial Queue & Cancel<br/>• Task Ledger & Uploads"]
    Bridge <--> Adapters["src/adapters/<br/>Antigravity · Codex · Claude Code"]
    Bridge <--> Memory[("data/memory.json<br/>(MCP Memory JSONL)")]
    Adapters <--> Memory
    Bridge -->|"on reset / idle / cron"| Distill["src/distill.js + src/dream.js<br/>(Verified Distillation V2 + Nightly Dreaming)"]
    Distill -->|"unified flock + privacy guard + WAL"| Memory
    Distill -->|"notify"| Bridge
```

---

## Key Features

- **Zero npm Dependencies & 71 Built-in Tests**: Runs on pure Node.js 18+ built-in modules with a modular `src/bridge/` architecture and automated `node:test` unit + HTTP/SSE integration coverage (`npm test`).
- **Pluggable CLI Backends (`src/adapters/`)**: Switch between **Antigravity (`agy`)**, **OpenAI Codex CLI (`codex`)**, and **Claude Code (`claude-code`)** per request or from the UI (`GET /backends`).
- **Built-in Bilingual Web Console (`GET /ui`, v0.5.0)**: Dual **Dark Glass & Warm Paper Light** themes, responsive desktop popover / mobile bottom sheet for **Context & 3-column Model Quota**, live animated thinking pill & borderless execution timeline, red/green `diff` blocks, grouped history with inline rename & undo delete, `Ctrl+K` command palette, `@memory` mentions, `/compare` parallel multi-agent review, follow-up queue, SSE reload resume, attachment upload/preview, and one-click memory distillation.
- **Warm Stream Sessions & Safe Cancellation**: Reuses per-channel warm workers to avoid cold starts, with idle reaping and `POST /jobs/:id/cancel`.
- **Task Ledger & Crash-Safe Resume (`src/ledger-cli.js`)**: Tracks step status, artifacts, and idempotency rules (`safe_retry` / `verify_before_retry` / `once_only`) so multi-step jobs can resume safely.
- **Shared MCP Memory Graph**: Reads and writes `@modelcontextprotocol/server-memory` JSONL directly under a cross-process file lock.
- **Automated Memory Distillation V2 & Nightly Dreaming (`src/distill.js`, `src/dream.js`, `src/memory-privacy.js`)**:
  - Distills bridge chats, multi-device `transcript.jsonl` (`TRANSCRIPT_DIRS`), and opt-in **Codex CLI sessions** (`CODEX_DISTILL_ENABLED=true`, `src/codex-turns.js`) with optional **dual-provider fallback** (`DISTILL_FALLBACK_*`), ephemeral/routine noise filtering, and **2nd-stage fact verification** (`DISTILL_VERIFY=true`).
  - **Nightly Memory Dreaming (`npm run dream` / `POST /memory/dream`)**: Safely consolidates and archives stale observations into `memory-archive.jsonl` with fidelity guards (retaining IPs, ports, paths, versions, future dates, and lessons learned), pre-write backups, and WAL crash recovery under a unified `MEMORY_FILE` lock.
  - Built-in pre-outbound privacy redaction, configurable `MEMORY_PROTECTED_ENTITIES`, pinned-observation protection, and symlink protection (`lstat` + `realpath` + `O_NOFOLLOW`).
- **Outbox Long-Polling**: Push alerts via `POST /notify` (or `scripts/notify.sh`) and pull them via `GET /outbox?since=0&wait=30`.

---

## 30-Second Quick Start

```bash
git clone https://github.com/goutou2424-ux/muse-agent-bridge.git
cd muse-agent-bridge
cp .env.example .env
# Edit .env: set a strong BRIDGE_TOKEN (e.g. `openssl rand -hex 24`),
# choose AGENT_BACKEND (agy | codex | claude-code), and optionally set DISTILL_API_KEY
npm start
```

Open **`http://127.0.0.1:8787/ui`** in your browser and connect with your `BRIDGE_TOKEN`.

Quick API check:

```bash
# 1. Health & available CLI backends
curl http://127.0.0.1:8787/health
curl -H "X-Token: $BRIDGE_TOKEN" http://127.0.0.1:8787/backends

# 2. Write an observation into shared MCP memory
curl -X POST http://127.0.0.1:8787/memory/observe \
  -H "X-Token: $BRIDGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"entityName":"User_Profile","entityType":"Person","observations":["2026-12-12: Prefers concise replies."]}'

# 3. Run a dry-run memory distillation
npm run distill:dry
```

### Docker Compose

```bash
cp .env.example .env
# Set a strong random BRIDGE_TOKEN in .env first
docker compose up -d
```

> By default `docker-compose.yml` binds `127.0.0.1:8787` and stores state in a named volume. The minimal Node image does not bundle `agy`/`codex`/`claude` binaries—mount host binaries/credentials or extend `Dockerfile` if invoking CLIs inside the container.

---

## Optional: Codex CLI Session Distillation

Set in `.env` (opt-in by default):

```env
CODEX_DISTILL_ENABLED=true
# CODEX_SESSIONS_DIR=~/.codex/sessions
# CODEX_DISTILL_SINCE=2026-12-12T00:00:00Z
```

Run standalone or via cron:

```bash
# Manual Codex-only distillation
node src/distill.js --codex-only

# Example cron: every 30 minutes (exits immediately with 0 API calls when idle)
*/30 * * * * /usr/bin/node /path/to/muse-agent-bridge/src/distill.js --codex-only >> /path/to/distill.log 2>&1
```

---

<details>
<summary><b>HTTP API Reference (Click to expand)</b></summary>

All endpoints except `/health` and `/ui` require `X-Token: <BRIDGE_TOKEN>` or `Authorization: Bearer <BRIDGE_TOKEN>`.

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/ui` | Built-in bilingual Web Console |
| `GET` | `/health` | Node status, queue summary, optional Chrome CDP check |
| `GET` | `/backends` | Available CLI adapters (`agy`, `codex`, `claude-code`) |
| `GET` | `/models` | Available models for the active backend |
| `GET` | `/quota`, `/usage` | Cached agent quota / usage snapshot |
| `POST` | `/chat` | Interactive chat (warm session, optional SSE streaming, attachments) |
| `GET` | `/chat/session` | Inspect warm session state per channel |
| `POST` | `/chat/reset` | Reset warm session and trigger auto-distillation |
| `POST` | `/run` | Queue an async background job (supports `task_key` & ledger resume) |
| `GET` | `/jobs`, `/jobs/:id` | List or inspect stored jobs |
| `GET` | `/jobs/:id/stream` | Subscribe to live SSE job events |
| `POST` | `/jobs/:id/cancel` | Cancel a queued or running job |
| `GET` | `/queue` | Current serial/parallel queue state |
| `POST` | `/upload` | Upload attachment for `/chat` |
| `GET` | `/uploads/:name` | Download uploaded attachment (symlink-safe) |
| `GET` | `/memory?q=` | Query shared MCP memory graph |
| `POST` | `/memory/observe` | Append observations to an entity |
| `POST` | `/memory/relation` | Add a relation between entities |
| `POST` | `/memory/distill` | Trigger memory distillation (`dryRun`, `lookbackHours`, `codexOnly`, `includeCodex`) |
| `POST` | `/memory/dream` | Trigger memory consolidation & archiving (`dryRun`, `callApi`, `force`, `entity`) |
| `GET` | `/ledgers`, `/ledgers/:key` | Inspect task ledgers |
| `POST`/`PATCH` | `/ledgers/:key` | Create or update task ledger steps |
| `POST` | `/notify` | Push a notification into the outbox |
| `GET` | `/outbox?since=0&wait=30` | Long-poll notifications |

</details>

---

## Security Practices

- **Network**: Bind `BRIDGE_HOST` to `127.0.0.1` or a private **Tailscale / WireGuard** IP; never expose plain HTTP directly to the public internet.
- **Secrets**: Keep `.env` out of Git (`.gitignore` already covers it), use a strong random `BRIDGE_TOKEN`, and run `gitleaks` before publishing forks or modifications.
- **Distillation Guardrails**: Both regular and Codex distillers strip sensitive env vars from child processes, reject symlink traversal, and filter API keys, passwords, OTPs, URL credentials, and explicit do-not-save instructions.

---

## License

[MIT](LICENSE)

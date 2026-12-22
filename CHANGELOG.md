# Changelog

All notable changes to `muse-agent-bridge` are documented here.

## [v0.6.0] - 2026-12-22

### Memory Engine V2 (`src/memory-privacy.js`, `src/distill.js`, `src/dream.js`)
- **Unified Privacy & Cross-Process Concurrency Layer (`src/memory-privacy.js`)**:
  - Configurable `MEMORY_PROTECTED_ENTITIES` guard and `pinReason()` / `isPinnedObservation()` protection for private keys, credentials, emails, card patterns, long tokens, and explicit opt-out phrases.
  - Private `0600` atomic writes (`O_NOFOLLOW` + `fsync` + rename) and unified `withFileLock()` shared across `bridge/memory.js`, `distill.js`, and `dream.js` (Linux `flock` on persistent `.flock` inode with PID-liveness `O_EXCL` fallback on non-Linux platforms).
- **Memory Distillation V2 (`src/distill.js`, `src/codex-turns.js`)**:
  - **Dual-Provider Automatic Fallback**: Optional `DISTILL_FALLBACK_*` OpenAI-compatible backup endpoint triggered on retryable `401/402/408/429/5xx`/timeout/parse errors (never on `content_filter`), with strict credential isolation and pre-outbound privacy redaction/opt-out filtering.
  - **Optional 2nd-Stage Fact Verification (`DISTILL_VERIFY=true`)**: Independent review pass with local verbatim quote, negation consistency, and date/semver/amount anchor verification (`supportsFact`, `checkKeyAnchors`).
  - **Noise & Routine Filters + Generic Relevance Selection**: Automatically filters ephemeral quota readings (`isTransientUsage`) and daily routine check-ins (`isDailyRoutineLog`), and selects relevant entities dynamically from entity names/types.
- **Nightly Memory Dreaming & Crash-Safe Archiving (`src/dream.js`, `POST /memory/dream`)**:
  - New CLI (`muse-memory-dream`, `npm run dream`, `npm run dream:dry`) and authenticated `POST /memory/dream` endpoint to periodically deduplicate, consolidate, and archive stale observations into `memory-archive.jsonl`.
  - Strict merge fidelity checks (`validateMergeFidelity`) preserving active IPs, ports, full file paths, semver versions, future dates, and lessons learned, plus ratio guards (`20%` archive / `35%` net reduction) and compact-merge retries.
  - Two-phase crash-safe commit with pre-write timestamped backups (retaining latest 30), `dream-pending.json` WAL recovery (`recoverPendingTransaction`), unified `MEMORY_FILE` write lock & `beforeHash` verification, unchanged-entity skip, and partial-failure backoff.

## [v0.5.0] - 2026-12-22

### Web UI Redesign (`src/ui.html`)
- **Dual-Theme Aesthetic & Borderless Chat Flow**: Refined Dark Glass and Warm Paper Light themes with borderless assistant responses, clean 48px single-row header, unified 4-control floating composer, and red/green syntax-tinted `diff` code blocks.
- **Responsive Context & Horizontal Model Quota Panel**: Anchored desktop popover (`>860px`) and full-width mobile bottom sheet (`≤860px`) featuring a single segmented context bar (cached vs fresh), compact 3-column horizontal model quota matrix (`5h` / `Weekly` with micro-bars and active backend highlighted first), collapsible reset times, and one-click context compaction.
- **Borderless Thinking & Execution Timeline with Live Animations**: Instant `0.0s` breathing thinking pill (`✦ 正在思考 · Xs`) with subtle sparkle pulse, text shimmer, live 100ms elapsed counter, and `prefers-reduced-motion` support; filters internal placeholder steps (`Codex Session` / `Thinking...`), preserves failed/cancelled error states, and renders full reasoning summaries and monochrome SVG tool steps cleanly.
- **Sidebar, Search & Mobile Ergonomics**: Grouped conversation history (`Pinned` / `Today` / `Yesterday` / `Last 7 Days` / `Older`) with inline rename, 5-second undo delete toast, grouped `Ctrl+K` command palette, mobile `⋯` session actions, draft persistence, message edit/regenerate, and actionable error callouts (`Retry` / `Switch Backend`).

### Bridge Stream & Route Enhancements
- **Live Stream Resume Snapshot (`src/bridge/job-routes.js`, `src/bridge/routes.js`)**: Include `partialReply`, `planSteps`, and `focus` in the SSE `init` payload for seamless reload reattachment, plus parallel execution support for side-by-side `/compare`.
- **Automated Regression Coverage**: Expanded zero-dependency test suite (`npm test`) to **53 passing tests** across unit and integration suites (`test/unit/ui.test.js`, `test/integration/server.test.js`).

## [v0.4.0] - 2026-12-13

### Architecture & Testing
- **Modular Bridge Architecture (`src/bridge/`)**: Refactored the 2,664-line monolith in `src/bridge.js` into a clean 102-line entry point (`createBridgeServer()`) backed by 21 focused zero-dependency modules (config, auth, redaction, HTTP/SSE, routes, queue, runners, warm pool, jobs, ledgers, memory, outbox, quota, uploads).
- **Zero-Dependency Automated Test Suite (`npm test`)**: Added 51 tests using Node.js built-in `node:test` and `node:assert/strict` covering unit tests (`bridge/*`, `adapters`, `codex-turns`, `distill`, UI queue/toast state) and ephemeral-port HTTP/SSE integration smoke tests.

### Web UI Enhancements (`src/ui.html`)
- **Follow-up Prompt Queue**: Enqueue follow-up prompts (with attachment & model snapshots) while a turn is actively streaming, with FIFO auto-dispatch, per-channel isolation, and pause/resume preservation on errors or aborts.
- **Accessible Toast Notification Stack**: Responsive dark/light toast notifications with hover/focus pause, manual dismissal, and feedback across key actions.

### Fixed & Hardened
- Dynamic package version reporting on `GET /health` instead of a hardcoded version string.
- Added `X-Content-Type-Options: nosniff` header on `GET /uploads/:name`.
- Cleared child kill grace timers on process exit in `src/adapters/index.js` and added defensive optional chaining on abort signal checks in `src/ui.html`.

## [v0.3.1] - 2026-12-12

### Added
- **Opt-in Codex CLI Session Distillation (`src/codex-turns.js`)**: Automatically extracts durable facts from `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (`CODEX_DISTILL_ENABLED=true`).
- **Dual Trigger Support**: Runs alongside regular distillation on warm session reset (`/new`), idle timeout, `POST /memory/distill`, or standalone cron via `node src/distill.js --codex-only`.
- **Configurable Codex Env Vars**: Added `CODEX_DISTILL_ENABLED`, `CODEX_SESSIONS_DIR` (with `~/` expansion), `CODEX_DISTILL_STATE_FILE`, and `CODEX_DISTILL_SINCE`.

### Security & Reliability
- Defaulted Codex distillation to opt-in (`CODEX_DISTILL_ENABLED=false`) and enforced `lookbackHours` to prevent unexpected historical exports on upgrade.
- Added full symlink and path-escape guards (`lstat` + `realpath` + `O_NOFOLLOW`) across session roots, subdirectories, and rollout files.
- Added cross-process run lock (`distill-codex-state.json.run.lock`), atomic `wx` (`0600`) state writes, and overlap-window ID pruning.
- Expanded sensitive-data redaction (URL credentials, explicit do-not-save prompts, PIN/token patterns) and sanitized Codex API error responses.
- Preserved single-JSON CLI stdout format when running `node src/distill.js` without arguments.

## [v0.3.0] - 2026-12-12

### Added
- Multi-agent review & `/compare` workflow in the Web Console.
- Live plan & activity timeline, inline quota bar, dynamic model list, and responsive mobile drawer.
- Additional security hardening across bridge routes and UI rendering.

## [v0.2.5] - 2026-12-12

### Added
- Fullscreen chat layout, titled conversation sidebar, context compaction, `Ctrl+K` command palette, `@memory` mentions, and settings modal.

## [v0.2.4] - 2026-12-11

### Added
- Realtime attachment preview, `POST /jobs/:id/cancel` job cancellation, multi-channel history, and slash commands.

## [v0.2.3] - 2026-12-11

### Added
- Redesigned bilingual (EN/ZH) zero-dependency Web Console (`src/ui.html`) with dark/light theme switching, node ping display, Markdown code-block copy, attachment uploads (`POST /upload`), and one-click `+ Add Memory` / `Distill Now` controls.

## [v0.2.2] - 2026-12-11

### Security & Reliability
- Full-repo audit hardening: reject placeholder `BRIDGE_TOKEN`, strip sensitive env vars from child processes, byte-accurate `readBody` limits (`413`), queue/parallel limits (`429`), symlink-safe `uploads` checks via `realpathSync`, file-locked memory re-read/merge before write, and POSIX `sh` `scripts/notify.sh`.

## [v0.2.1] - 2026-12-11

### Fixed
- Fixed Codex CLI session resume flags (`-c sandbox_mode` and `--` prompt separator), Docker `127.0.0.1` binding + named volume, `SIGTERM` child cleanup, `timingSafeEqual` token check, `/ui` CSP headers, and distillation watermark handling.

## [v0.2.0] - 2026-12-11

### Added
- Pluggable CLI agent adapters (`src/adapters/index.js`) supporting Antigravity (`agy`), OpenAI Codex CLI (`codex`), and Claude Code (`claude-code`) with `GET /backends`.
- SSE streaming progress on `POST /chat` and `GET /jobs/:id/stream`.
- Multi-device `transcript.jsonl` distillation (`TRANSCRIPT_DIRS`).
- Built-in zero-dependency Web Console (`GET /ui`) and `Dockerfile` / `docker-compose.yml`.

## [v0.1.0] - 2026-12-06

### Added
- Initial open-source release: single-process HTTP bridge, warm `stream-json` sessions, step-level task ledger (`src/ledger-cli.js`), shared MCP memory JSONL endpoints, outbox long-polling, and automated low-cost memory distillation.

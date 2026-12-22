'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const adapters = require('../adapters');

const ROOT_DIR = path.resolve(__dirname, '../..');

// Load optional .env file from repository root (does not override existing env)
function loadDotEnv(env) {
  const envPath = path.resolve(env.ENV_FILE || path.join(ROOT_DIR, '.env'));
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m && (env[m[1]] === undefined || env[m[1]] === '')) {
      env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

function createConfig(env) {
  const DEFAULT_BACKEND = adapters.normalizeBackend(env.AGENT_BACKEND, 'agy');
  const UI_HTML_PATH = path.join(__dirname, '..', 'ui.html');

  const HOST = env.BRIDGE_HOST || '127.0.0.1';
  const PORT = Number(env.BRIDGE_PORT || 8787);
  const TOKEN = (env.BRIDGE_TOKEN || '').trim();
  const PLACEHOLDER_TOKENS = /^(replace-with-.*|changeme|example-token|your-token|secret|token)$/i;
  if (!TOKEN || PLACEHOLDER_TOKENS.test(TOKEN)) {
    throw new Error('BRIDGE_TOKEN must be set to a strong non-placeholder secret (e.g. `openssl rand -hex 24`).');
  }

  const NODE_NAME = env.NODE_NAME || 'agent-bridge';
  const NOTIFY_DEFAULT_TITLE = env.NOTIFY_DEFAULT_TITLE || 'Agent Bridge Notification';
  const NOTIFY_DEFAULT_SOURCE = env.NOTIFY_DEFAULT_SOURCE || NODE_NAME;
  const CHROME_CDP_URL = (env.CHROME_CDP_URL || '').trim().replace(/\/$/, '');

  const AGY_BIN = env.AGY_BIN || 'agy';
  const AGY_WORKDIR = path.resolve(env.AGY_WORKDIR || os.homedir());

  const DATA_DIR = path.resolve(env.DATA_DIR || path.join(ROOT_DIR, 'data'));
  const OUTBOX_FILE = path.resolve(env.OUTBOX_FILE || path.join(DATA_DIR, 'outbox.json'));
  const MEMORY_FILE = path.resolve(env.MEMORY_FILE || path.join(DATA_DIR, 'memory.json'));
  const MEMORY_ARCHIVE_FILE = path.resolve(env.MEMORY_ARCHIVE_FILE || path.join(DATA_DIR, 'memory-archive.jsonl'));
  const DREAM_STATE_FILE = path.resolve(env.DREAM_STATE_FILE || path.join(DATA_DIR, 'dream-state.json'));
  const DREAM_PENDING_FILE = path.resolve(env.DREAM_PENDING_FILE || path.join(DATA_DIR, 'dream-pending.json'));
  const JOBS_DIR = path.resolve(env.JOBS_DIR || path.join(DATA_DIR, 'jobs'));
  const LEDGERS_DIR = path.resolve(env.LEDGERS_DIR || path.join(DATA_DIR, 'ledgers'));
  const UPLOADS_DIR = path.resolve(env.UPLOADS_DIR || path.join(DATA_DIR, 'uploads'));

  const LEDGER_CLI = path.resolve(env.LEDGER_CLI || path.join(__dirname, '..', 'ledger-cli.js'));
  const CHAT_SESSION_FILE = path.resolve(env.CHAT_SESSION_FILE || path.join(DATA_DIR, 'chat-session.json'));

  // Default per-task timeout: 15 minutes (900s), overridable via env or per-request timeoutSec
  const DEFAULT_JOB_TIMEOUT_SEC = Math.min(Math.max(Number(env.JOB_TIMEOUT_SEC || 900) || 900, 10), 3600);
  const WARM_CHAT_IDLE_SEC = Math.min(Math.max(Number(env.WARM_CHAT_IDLE_SEC || 1200) || 1200, 60), 7200);
  const CONTEXT_LIMIT_TOKENS = Number(env.CONTEXT_LIMIT_TOKENS || 512000) || 512000;
  const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;
  const MAX_STORED_JOBS = Number(env.MAX_STORED_JOBS || 500) || 500;

  const MAX_QUEUE_LENGTH = Math.max(1, Number(env.MAX_QUEUE_LENGTH || 50) || 50);
  const MAX_PARALLEL_JOBS = Math.max(1, Number(env.MAX_PARALLEL_JOBS || 8) || 8);

  const MAX_WARM_WORKERS = Math.max(1, Number(env.MAX_WARM_WORKERS || 4));

  const SANITIZED_PARENT_ENV = { ...env };
  delete SANITIZED_PARENT_ENV.BRIDGE_TOKEN;
  delete SANITIZED_PARENT_ENV.DISTILL_API_KEY;
  delete SANITIZED_PARENT_ENV.DISTILL_FALLBACK_API_KEY;
  delete SANITIZED_PARENT_ENV.DREAM_API_KEY;
  delete SANITIZED_PARENT_ENV.SILICONFLOW_API_KEY;
  delete SANITIZED_PARENT_ENV.OPENAI_API_KEY;

  const AGY_ENV = {
    ...SANITIZED_PARENT_ENV,
    HOME: env.AGY_HOME || env.HOME || os.homedir(),
    LEDGERS_DIR,
    MEMORY_FILE
  };
  if (env.AGY_PATH) AGY_ENV.PATH = env.AGY_PATH;

  return {
    HOST, PORT, TOKEN, NODE_NAME, DEFAULT_BACKEND, UI_HTML_PATH, CHROME_CDP_URL,
    NOTIFY_DEFAULT_TITLE, NOTIFY_DEFAULT_SOURCE, AGY_BIN, AGY_WORKDIR, AGY_ENV,
    DATA_DIR, OUTBOX_FILE, MEMORY_FILE, MEMORY_ARCHIVE_FILE, DREAM_STATE_FILE, DREAM_PENDING_FILE,
    JOBS_DIR, LEDGERS_DIR, UPLOADS_DIR,
    LEDGER_CLI, CHAT_SESSION_FILE, DEFAULT_JOB_TIMEOUT_SEC, WARM_CHAT_IDLE_SEC,
    CONTEXT_LIMIT_TOKENS, USAGE_CACHE_TTL_MS, MAX_STORED_JOBS,
    MAX_QUEUE_LENGTH, MAX_PARALLEL_JOBS, MAX_WARM_WORKERS
  };
}

module.exports = { loadDotEnv, createConfig };

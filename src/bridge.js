#!/usr/bin/env node
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');

// Load optional .env file from repository root (does not override existing process.env)
(function loadDotEnv() {
  const envPath = path.resolve(process.env.ENV_FILE || path.join(ROOT_DIR, '.env'));
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m && (process.env[m[1]] === undefined || process.env[m[1]] === '')) {
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
})();

let runMemoryDistill = null;
try {
  runMemoryDistill = require('./distill').runDistill;
} catch (_) {}

const adapters = require('./adapters');
const DEFAULT_BACKEND = adapters.normalizeBackend(process.env.AGENT_BACKEND, 'agy');
const UI_HTML_PATH = path.join(__dirname, 'ui.html');

const HOST = process.env.BRIDGE_HOST || '127.0.0.1';
const PORT = Number(process.env.BRIDGE_PORT || 8787);
const TOKEN = (process.env.BRIDGE_TOKEN || '').trim();
const PLACEHOLDER_TOKENS = /^(replace-with-.*|changeme|example-token|your-token|secret|token)$/i;
if (!TOKEN || PLACEHOLDER_TOKENS.test(TOKEN)) {
  console.error('[bridge] FATAL: BRIDGE_TOKEN must be set to a strong non-placeholder secret (e.g. `openssl rand -hex 24`).');
  process.exit(1);
}

const NODE_NAME = process.env.NODE_NAME || 'agent-bridge';
const NOTIFY_DEFAULT_TITLE = process.env.NOTIFY_DEFAULT_TITLE || 'Agent Bridge Notification';
const NOTIFY_DEFAULT_SOURCE = process.env.NOTIFY_DEFAULT_SOURCE || NODE_NAME;
const CHROME_CDP_URL = (process.env.CHROME_CDP_URL || '').trim().replace(/\/$/, '');

const AGY_BIN = process.env.AGY_BIN || 'agy';
const AGY_WORKDIR = path.resolve(process.env.AGY_WORKDIR || os.homedir());

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT_DIR, 'data'));
const OUTBOX_FILE = path.resolve(process.env.OUTBOX_FILE || path.join(DATA_DIR, 'outbox.json'));
const MEMORY_FILE = path.resolve(process.env.MEMORY_FILE || path.join(DATA_DIR, 'memory.json'));
const JOBS_DIR = path.resolve(process.env.JOBS_DIR || path.join(DATA_DIR, 'jobs'));
const LEDGERS_DIR = path.resolve(process.env.LEDGERS_DIR || path.join(DATA_DIR, 'ledgers'));
const UPLOADS_DIR = path.resolve(process.env.UPLOADS_DIR || path.join(DATA_DIR, 'uploads'));
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
const LEDGER_CLI = path.resolve(process.env.LEDGER_CLI || path.join(__dirname, 'ledger-cli.js'));
const CHAT_SESSION_FILE = path.resolve(process.env.CHAT_SESSION_FILE || path.join(DATA_DIR, 'chat-session.json'));

// Default per-task timeout: 15 minutes (900s), overridable via env or per-request timeoutSec
const DEFAULT_JOB_TIMEOUT_SEC = Math.min(Math.max(Number(process.env.JOB_TIMEOUT_SEC || 900) || 900, 10), 3600);
const WARM_CHAT_IDLE_SEC = Math.min(Math.max(Number(process.env.WARM_CHAT_IDLE_SEC || 1200) || 1200, 60), 7200);
const CONTEXT_LIMIT_TOKENS = Number(process.env.CONTEXT_LIMIT_TOKENS || 512000) || 512000;
const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_STORED_JOBS = Number(process.env.MAX_STORED_JOBS || 500) || 500;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024; // 2MB cap per stream

const MAX_QUEUE_LENGTH = Math.max(1, Number(process.env.MAX_QUEUE_LENGTH || 50) || 50);
const MAX_PARALLEL_JOBS = Math.max(1, Number(process.env.MAX_PARALLEL_JOBS || 8) || 8);
let activeParallelJobs = 0;

const UPLOADS_REAL_DIR = fs.realpathSync(UPLOADS_DIR);
function resolveSafeUploadPath(inputPathOrName, isBasename = false) {
  try {
    const target = isBasename
      ? path.join(UPLOADS_REAL_DIR, path.basename(String(inputPathOrName || '')))
      : path.resolve(String(inputPathOrName || ''));
    if (!fs.existsSync(target)) return null;
    const real = fs.realpathSync(target);
    if (!real.startsWith(UPLOADS_REAL_DIR + path.sep)) return null;
    const st = fs.statSync(real);
    if (!st.isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

const SANITIZED_PARENT_ENV = { ...process.env };
delete SANITIZED_PARENT_ENV.BRIDGE_TOKEN;
delete SANITIZED_PARENT_ENV.DISTILL_API_KEY;
delete SANITIZED_PARENT_ENV.SILICONFLOW_API_KEY;
delete SANITIZED_PARENT_ENV.OPENAI_API_KEY;

const AGY_ENV = {
  ...SANITIZED_PARENT_ENV,
  HOME: process.env.AGY_HOME || process.env.HOME || os.homedir(),
  LEDGERS_DIR,
  MEMORY_FILE
};
if (process.env.AGY_PATH) AGY_ENV.PATH = process.env.AGY_PATH;
if (process.env.HTTP_PROXY) AGY_ENV.HTTP_PROXY = process.env.HTTP_PROXY;
if (process.env.HTTPS_PROXY) AGY_ENV.HTTPS_PROXY = process.env.HTTPS_PROXY;
if (process.env.NO_PROXY) AGY_ENV.NO_PROXY = process.env.NO_PROXY;
if (process.env.ALL_PROXY) AGY_ENV.ALL_PROXY = process.env.ALL_PROXY;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

ensureDir(JOBS_DIR);
ensureDir(LEDGERS_DIR);

function atomicWriteJson(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpFile, filePath);
}

function isValidJobId(id) {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(String(id || ''));
}

function isValidTaskKey(key) {
  const s = String(key || '').trim();
  return /^[a-zA-Z0-9._-]{1,128}$/.test(s) && s !== '.' && s !== '..';
}

function loadChatSessions() {
  try {
    if (fs.existsSync(CHAT_SESSION_FILE)) {
      const data = JSON.parse(fs.readFileSync(CHAT_SESSION_FILE, 'utf8'));
      if (data && typeof data === 'object') return data;
    }
  } catch (_) {}
  return {};
}

function saveChatSessions(sessions) {
  try {
    atomicWriteJson(CHAT_SESSION_FILE, sessions);
  } catch (e) {
    console.error('Failed to save chat sessions:', e.message);
  }
}

function parseAgyJsonOutput(rawOutput) {
  const lines = String(rawOutput || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj && (typeof obj.response === 'string' || typeof obj.conversation_id === 'string')) {
          return obj;
        }
      } catch (_) {}
    }
  }
  return null;
}

// ============================================================
// Persistent Jobs Store (<DATA_DIR>/jobs/<id>.json)
// ============================================================
const jobs = new Map();
const jobStreamListeners = new Map(); // jobId -> Set<{ res, heartbeat }>
const activeAdapterChildren = new Set();
const activeJobCancellers = new Map(); // jobId -> () => void

function cancelJobById(id) {
  const job = jobs.get(id) || loadJob(id);
  if (!job) return { found: false };
  if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') {
    return { found: true, status: job.status, alreadyFinished: true };
  }
  const qIdx = browserQueue.findIndex((e) => e && e.job && e.job.id === id);
  if (qIdx !== -1) {
    const [entry] = browserQueue.splice(qIdx, 1);
    entry.job.cancelled = true;
    entry.job.status = 'cancelled';
    entry.job.error = 'Cancelled by user';
    entry.job.finishedAt = new Date().toISOString();
    saveJob(entry.job);
    emitJobStreamEvent(entry.job.id, 'done', {
      ok: false,
      jobId: entry.job.id,
      backend: entry.job.backend || 'agy',
      status: 'cancelled',
      reply: '',
      error: 'Cancelled by user'
    });
    closeJobStreamListeners(entry.job.id);
    if (entry.resolveDone) entry.resolveDone(entry.job);
    return { found: true, status: 'cancelled' };
  }
  const fn = activeJobCancellers.get(id);
  if (fn) {
    activeJobCancellers.delete(id);
    try { fn(); } catch (_) {}
    return { found: true, status: 'cancelled' };
  }
  job.cancelled = true;
  job.status = 'cancelled';
  job.error = 'Cancelled by user';
  job.finishedAt = new Date().toISOString();
  saveJob(job);
  return { found: true, status: 'cancelled' };
}

function safeTokenEqual(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a || ''), 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(String(b || ''), 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function writeSseEvent(res, event, data) {
  if (!res || res.writableEnded || res.destroyed) return false;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch (_) {
    return false;
  }
}

function addJobStreamListener(jobId, res) {
  let set = jobStreamListeners.get(jobId);
  if (!set) {
    set = new Set();
    jobStreamListeners.set(jobId, set);
  }
  const entry = { res, heartbeat: null };
  entry.heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearInterval(entry.heartbeat);
      set.delete(entry);
      return;
    }
    try { res.write(': ping\n\n'); } catch (_) {}
  }, 15000);
  set.add(entry);
  res.on('close', () => {
    clearInterval(entry.heartbeat);
    set.delete(entry);
    if (set.size === 0) jobStreamListeners.delete(jobId);
  });
  return entry;
}

function emitJobStreamEvent(jobId, event, data) {
  const set = jobStreamListeners.get(jobId);
  if (!set || set.size === 0) return;
  for (const entry of Array.from(set)) {
    if (!writeSseEvent(entry.res, event, data)) {
      clearInterval(entry.heartbeat);
      set.delete(entry);
    }
  }
  if (set.size === 0) jobStreamListeners.delete(jobId);
}

function closeJobStreamListeners(jobId) {
  const set = jobStreamListeners.get(jobId);
  if (!set) return;
  for (const entry of Array.from(set)) {
    clearInterval(entry.heartbeat);
    try {
      if (!entry.res.writableEnded && !entry.res.destroyed) entry.res.end();
    } catch (_) {}
  }
  jobStreamListeners.delete(jobId);
}

function isVerificationRequiredError(text) {
  const s = String(text || '');
  return /(Verification Required|Verify your account|PERMISSION_DENIED.*403|403.*PERMISSION_DENIED)/i.test(s);
}

function formatFallbackErrorReply(job) {
  const errText = String((job && job.error) || '');
  const backendLabel = (job && job.backend) ? `[${NODE_NAME}/${job.backend}]` : `[${NODE_NAME}]`;
  if (/Warm worker closed \(bridge-shutdown\)/i.test(errText)) {
    return `⚠️ ${backendLabel} Bridge restarted before the reply finished. Please send your message again.`;
  }
  if (isVerificationRequiredError(errText)) {
    return `⚠️ ${backendLabel} Upstream returned 403 Verification Required. Complete account verification before retrying.`;
  }
  if (job && job.timedOut) {
    return `⚠️ ${backendLabel} Execution timed out (>${job.timeoutSec || DEFAULT_JOB_TIMEOUT_SEC}s). Please retry or split the task.`;
  }
  if (/Warm worker exited unexpectedly/i.test(errText)) {
    return `⚠️ ${backendLabel} Warm session exited unexpectedly. Please retry; if it persists, check upstream auth.`;
  }
  const agyMatch = errText.match(/AGY_ERROR:\s*(\{[^\n]+\})/);
  if (agyMatch) {
    try {
      const obj = JSON.parse(agyMatch[1]);
      if (obj && obj.short_error) {
        return `⚠️ ${backendLabel} Execution failed: ${String(obj.short_error).slice(0, 220)}`;
      }
    } catch (_) {}
  }
  const errLines = errText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^warning:.*AppArmor/i.test(l));
  const summary = (errLines[0] || 'Unknown error').slice(0, 220);
  return `⚠️ ${backendLabel} Execution failed: ${summary}`;
}

function jobFilePath(id) {
  return path.join(JOBS_DIR, `${id}.json`);
}

function saveJob(job) {
  jobs.set(job.id, job);
  try {
    atomicWriteJson(jobFilePath(job.id), job);
  } catch (e) {
    console.error(`Failed to persist job ${job.id}:`, e.message);
  }
  if (jobs.size > 100) {
    const firstKey = jobs.keys().next().value;
    if (firstKey && firstKey !== job.id) jobs.delete(firstKey);
  }
}

function loadJob(id) {
  if (!isValidJobId(id)) return null;
  if (jobs.has(id)) return jobs.get(id);
  const file = jobFilePath(id);
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      jobs.set(id, parsed);
      return parsed;
    }
  } catch (e) {
    console.error(`Failed to load job ${id}:`, e.message);
  }
  return null;
}

function listRecentJobs(limit = 20) {
  try {
    const files = fs.readdirSync(JOBS_DIR).filter((f) => f.endsWith('.json'));
    const items = [];
    for (const f of files) {
      const id = f.slice(0, -5);
      const cached = jobs.get(id);
      if (cached) {
        items.push(cached);
        continue;
      }
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(JOBS_DIR, f), 'utf8'));
        items.push(parsed);
      } catch (_) {}
    }
    items.sort((a, b) => {
      const ta = Date.parse(a.startedAt || a.queuedAt || 0) || 0;
      const tb = Date.parse(b.startedAt || b.queuedAt || 0) || 0;
      return tb - ta;
    });
    return items.slice(0, limit);
  } catch (e) {
    console.error('Failed to list jobs:', e.message);
    return Array.from(jobs.values()).slice(-limit).reverse();
  }
}

function pruneOldJobs() {
  try {
    const files = fs
      .readdirSync(JOBS_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        const full = path.join(JOBS_DIR, f);
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch (_) {}
        return { f, full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (files.length > MAX_STORED_JOBS) {
      for (const old of files.slice(MAX_STORED_JOBS)) {
        try { fs.unlinkSync(old.full); } catch (_) {}
      }
    }
  } catch (_) {}
}

function recoverInterruptedJobs() {
  try {
    const files = fs.readdirSync(JOBS_DIR).filter((f) => f.endsWith('.json'));
    const now = new Date().toISOString();
    for (const f of files) {
      const full = path.join(JOBS_DIR, f);
      try {
        const job = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (job && (job.status === 'running' || job.status === 'queued')) {
          job.status = 'error';
          job.finishedAt = now;
          job.error = (job.error ? job.error + '\n' : '') + '[bridge] Interrupted by bridge process restart';
          atomicWriteJson(full, job);
        }
      } catch (_) {}
    }
  } catch (e) {
    console.error('Failed to recover interrupted jobs:', e.message);
  }
}

recoverInterruptedJobs();

// ============================================================
// Task Ledger Layer (<DATA_DIR>/ledgers/<task_key>.json)
// ============================================================
const VALID_STEP_STATUSES = new Set(['pending', 'in_progress', 'done', 'failed', 'skipped']);

function ledgerFilePath(taskKey) {
  return path.join(LEDGERS_DIR, `${taskKey}.json`);
}

function loadLedger(taskKey) {
  if (!isValidTaskKey(taskKey)) return null;
  const file = ledgerFilePath(taskKey);
  if (!fs.existsSync(file)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data.steps || typeof data.steps !== 'object') data.steps = {};
    if (!data.artifacts || typeof data.artifacts !== 'object') data.artifacts = {};
    if (!Array.isArray(data.runs)) data.runs = [];
    return data;
  } catch (e) {
    console.error(`Failed to load ledger ${taskKey}:`, e.message);
    return null;
  }
}

function saveLedger(ledger) {
  ledger.updatedAt = new Date().toISOString();
  atomicWriteJson(ledgerFilePath(ledger.task_key), ledger);
  return ledger;
}

function createEmptyLedger(taskKey, originalPrompt = '') {
  const now = new Date().toISOString();
  return {
    task_key: taskKey,
    createdAt: now,
    updatedAt: now,
    status: 'in_progress',
    lastJobId: null,
    originalPrompt: originalPrompt || '',
    runs: [],
    steps: {},
    artifacts: {}
  };
}

function listLedgers(limit = 50) {
  try {
    const files = fs.readdirSync(LEDGERS_DIR).filter((f) => f.endsWith('.json'));
    const items = [];
    for (const f of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(LEDGERS_DIR, f), 'utf8'));
        const stepValues = Object.values(data.steps || {});
        const summary = {
          done: stepValues.filter((s) => s.status === 'done').length,
          failed: stepValues.filter((s) => s.status === 'failed').length,
          in_progress: stepValues.filter((s) => s.status === 'in_progress').length,
          pending: stepValues.filter((s) => s.status === 'pending').length,
          skipped: stepValues.filter((s) => s.status === 'skipped').length
        };
        items.push({
          task_key: data.task_key,
          status: data.status,
          updatedAt: data.updatedAt,
          lastJobId: data.lastJobId,
          stepsSummary: summary
        });
      } catch (_) {}
    }
    items.sort((a, b) => (Date.parse(b.updatedAt || 0) || 0) - (Date.parse(a.updatedAt || 0) || 0));
    return items.slice(0, limit);
  } catch (_) {
    return [];
  }
}

function buildLedgerPrompt(userPrompt, taskKey, ledger, isResume, hadExistingLedger) {
  const file = ledgerFilePath(taskKey);
  const steps = ledger.steps || {};
  const doneSteps = [];
  const skippedSteps = [];
  const pendingSteps = [];
  const verifySteps = []; // failed or in_progress -> must verify page state before retry

  for (const [stepId, info] of Object.entries(steps)) {
    const entry = {
      step: stepId,
      status: info.status,
      idempotency: info.idempotency || 'verify_before_retry',
      note: info.note || '',
      artifacts: Array.isArray(info.artifacts) ? info.artifacts : []
    };
    if (info.status === 'done') doneSteps.push(entry);
    else if (info.status === 'skipped') skippedSteps.push(entry);
    else if (info.status === 'failed' || info.status === 'in_progress') verifySteps.push(entry);
    else pendingSteps.push(entry);
  }

  const lines = [
    `[TASK LEDGER CONTEXT - task_key=${taskKey} | mode=${isResume ? 'RESUME' : 'TRACKED'}]`,
    `Ledger file: ${file}`,
    `Update command: node ${LEDGER_CLI} set ${taskKey} <step_id> <pending|in_progress|done|failed|skipped> "<note>" [--artifact <path>] [--idempotency <safe_retry|verify_before_retry|once_only>]`,
    `Record artifact command: node ${LEDGER_CLI} artifact ${taskKey} <name> <path>`
  ];

  if (isResume && hadExistingLedger) {
    lines.push('');
    lines.push('Current ledger state:');
    lines.push(`- Already DONE (MUST SKIP, do not redo): ${doneSteps.length ? JSON.stringify(doneSteps) : 'none'}`);
    lines.push(`- Already SKIPPED (MUST SKIP): ${skippedSteps.length ? JSON.stringify(skippedSteps) : 'none'}`);
    lines.push(`- FAILED / IN_PROGRESS (MUST VERIFY ACTUAL STATE FIRST before retrying): ${verifySteps.length ? JSON.stringify(verifySteps) : 'none'}`);
    lines.push(`- PENDING (to execute): ${pendingSteps.length ? JSON.stringify(pendingSteps) : 'none'}`);
    if (ledger.artifacts && Object.keys(ledger.artifacts).length > 0) {
      lines.push(`- Existing intermediate artifacts (reuse if valid): ${JSON.stringify(ledger.artifacts)}`);
    }
    lines.push('');
    lines.push('MANDATORY RESUME & IDEMPOTENCY RULES:');
    lines.push('1. SKIP every step already marked "done" or "skipped" in the ledger.');
    lines.push('2. For any step marked "in_progress" or "failed" (especially submission/check-in/post/comment/like/code-send actions where network may have dropped after submit without receipt), you MUST first check the actual page/target state to confirm whether it already succeeded. If already effective, mark it "done" in the ledger without redoing it; only re-execute if confirmed not done.');
    lines.push('3. Execute only unfinished steps (pending / confirmed-undone failed / newly requested steps).');
    lines.push('4. Before each non-idempotent step, mark it "in_progress"; immediately after finishing or failing, update its status ("done"/"failed") and any artifact paths via ledger-cli.js.');
  } else {
    lines.push('');
    lines.push('MANDATORY LEDGER RECORDING RULES:');
    lines.push('1. Break the task into clear substeps and update the ledger via ledger-cli.js as you progress.');
    lines.push('2. Before each submission/write step, mark it "in_progress"; immediately after completion or failure, mark it "done" or "failed" with a concise note and any intermediate artifact paths (--artifact).');
    lines.push('3. This ensures if the run is interrupted or times out, a subsequent resume can skip completed steps safely.');
  }

  lines.push('[END TASK LEDGER CONTEXT]');
  lines.push('');
  lines.push(userPrompt);
  return lines.join('\n');
}

// ============================================================
// Serial Browser Queue + Timeout Circuit Breaker
// ============================================================
const browserQueue = [];
let activeBrowserEntry = null;

function refreshQueuePositions() {
  browserQueue.forEach((entry, idx) => {
    entry.job.queuePosition = idx + 1;
    saveJob(entry.job);
  });
}

function killProcessGroup(pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch (_) {
    try { process.kill(pid, signal); } catch (_) {}
  }
}

function appendBounded(str, chunk) {
  if (str.length >= MAX_OUTPUT_BYTES) return str;
  const remaining = MAX_OUTPUT_BYTES - str.length;
  if (chunk.length <= remaining) return str + chunk;
  return str + chunk.slice(0, remaining) + '\n[bridge] Output truncated at 2MB limit\n';
}

function executeJobEntry(entry, onReleased) {
  const { job, args, timeoutSec, resolveDone } = entry;
  job.status = 'running';
  job.queuePosition = 0;
  job.dispatchedAt = new Date().toISOString();
  saveJob(job);
  emitJobStreamEvent(job.id, 'status', { jobId: job.id, backend: job.backend || 'agy', status: 'running', startedAt: job.dispatchedAt });

  let settled = false;
  let killGraceTimer = null;
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    if (onReleased) onReleased();
  };

  let child;
  try {
    child = spawn(AGY_BIN, args, {
      cwd: AGY_WORKDIR,
      env: AGY_ENV,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (spawnErr) {
    job.status = 'error';
    job.error = appendBounded(job.error, `[bridge] spawn failed: ${spawnErr && spawnErr.message ? spawnErr.message : spawnErr}\n`);
    job.finishedAt = new Date().toISOString();
    saveJob(job);
    emitJobStreamEvent(job.id, 'done', { ok: false, jobId: job.id, backend: job.backend || 'agy', status: 'error', reply: '', error: job.error });
    closeJobStreamListeners(job.id);
    releaseOnce();
    resolveDone(true);
    return;
  }

  activeAdapterChildren.add(child);
  activeJobCancellers.set(job.id, () => {
    if (settled) return;
    job.cancelled = true;
    killProcessGroup(child.pid, 'SIGTERM');
    if (!killGraceTimer) {
      killGraceTimer = setTimeout(() => killProcessGroup(child.pid, 'SIGKILL'), 3000);
      killGraceTimer.unref();
    }
    finalize('cancelled', null, false);
  });

  const finalize = (status, exitCode, timedOut = false) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutTimer);
    activeJobCancellers.delete(job.id);

    job.exitCode = exitCode;
    job.status = status;
    job.timedOut = timedOut;
    job.finishedAt = new Date().toISOString();

    if (job.isChat) {
      const parsedJson = parseAgyJsonOutput(job.output);
      if (parsedJson) {
        if (typeof parsedJson.response === 'string') {
          job.reply = parsedJson.response.trim();
        }
        if (parsedJson.conversation_id) {
          job.conversationId = parsedJson.conversation_id;
          const sessions = loadChatSessions();
          const ch = job.chatChannel || 'default';
          sessions[ch] = {
            conversationId: parsedJson.conversation_id,
            updatedAt: job.finishedAt,
            lastJobId: job.id
          };
          saveChatSessions(sessions);
        }
      } else if (!job.reply && job.output) {
        job.reply = job.output.trim();
      }
    }

    saveJob(job);
    pruneOldJobs();

    try {
      if (job.task_key) {
        const ledger = loadLedger(job.task_key);
        if (ledger) {
          ledger.lastJobId = job.id;
          ledger.lastRunStatus = timedOut ? 'timeout' : status;
          if (timedOut && ledger.status === 'in_progress') {
            ledger.status = 'partial';
          }
          saveLedger(ledger);
        }
      }
    } catch (_) {}

    emitJobStreamEvent(job.id, 'done', {
      ok: job.status === 'done',
      jobId: job.id,
      backend: job.backend || 'agy',
      status: job.status,
      reply: job.reply || job.output || '',
      error: job.error || ''
    });
    closeJobStreamListeners(job.id);
    releaseOnce();
    resolveDone(true);
  };

  const timeoutTimer = setTimeout(() => {
    if (settled) return;
    job.error = appendBounded(
      job.error,
      `\n[bridge] Task timed out after ${timeoutSec}s; terminating process group (pid=${child.pid}).\n`
    );
    killProcessGroup(child.pid, 'SIGTERM');
    killGraceTimer = setTimeout(() => {
      killProcessGroup(child.pid, 'SIGKILL');
    }, 5000);
    killGraceTimer.unref();
    finalize('error', null, true);
  }, timeoutSec * 1000);

  child.stdout.on('data', (d) => {
    job.output = appendBounded(job.output, d.toString());
  });
  child.stderr.on('data', (d) => {
    job.error = appendBounded(job.error, d.toString());
  });

  child.on('close', (code) => {
    activeAdapterChildren.delete(child);
    if (killGraceTimer) { clearTimeout(killGraceTimer); killGraceTimer = null; }
    finalize(code === 0 ? 'done' : 'error', code, false);
  });

  child.on('error', (err) => {
    job.error = appendBounded(job.error, String(err));
    finalize('error', null, false);
  });
}

// ============================================================
// Quota Usage Cache (agy usage) & Status Progress Bars
// ============================================================
let usageCache = {
  fetchedAt: 0,
  gemini: { fiveHour: null, weekly: null },
  claude: { fiveHour: null, weekly: null },
  raw: ''
};
let usageFetchInFlight = null;

function parseUsageOutput(stdout) {
  const result = {
    fetchedAt: Date.now(),
    gemini: { fiveHour: null, weekly: null },
    claude: { fiveHour: null, weekly: null },
    raw: String(stdout || '')
  };
  const lines = String(stdout || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r/g, '').trim();
    const m = line.match(/^(Gemini Models|Claude and GPT models)\s+(Five Hour Limit Remaining|Weekly Limit Remaining)\s+(\d+)%\s+(\S+(?:\s+\S+)*)/i);
    if (!m) continue;
    const isGemini = m[1].toLowerCase().startsWith('gemini');
    const isFiveHour = m[2].toLowerCase().startsWith('five hour');
    const pct = Number(m[3]);
    const rawReset = m[4].trim();
    let resetShort = rawReset;
    const parsedDate = Date.parse(rawReset);
    if (!Number.isNaN(parsedDate)) {
      const bj = new Date(parsedDate + 8 * 3600 * 1000).toISOString();
      resetShort = isFiveHour ? bj.slice(11, 16) : bj.slice(5, 10);
    } else {
      const dm = rawReset.match(/\d{4}-(\d{2}-\d{2})\s+(\d{2}:\d{2})/);
      if (dm) resetShort = isFiveHour ? dm[2] : dm[1];
    }
    const target = isGemini ? result.gemini : result.claude;
    if (isFiveHour) target.fiveHour = { pct, reset: resetShort, rawReset };
    else target.weekly = { pct, reset: resetShort, rawReset };
  }
  return result;
}

function refreshUsageCache(force = false) {
  const age = Date.now() - (usageCache.fetchedAt || 0);
  if (!force && usageCache.fetchedAt && age < USAGE_CACHE_TTL_MS) {
    return Promise.resolve(usageCache);
  }
  if (usageFetchInFlight) return usageFetchInFlight;
  usageFetchInFlight = new Promise((resolve) => {
    execFile(AGY_BIN, ['usage'], { cwd: AGY_WORKDIR, env: AGY_ENV, timeout: 25000 }, (err, stdout) => {
      usageFetchInFlight = null;
      if (!err && stdout) {
        const parsed = parseUsageOutput(stdout);
        if (parsed.gemini.fiveHour || parsed.gemini.weekly || parsed.claude.fiveHour || parsed.claude.weekly) {
          usageCache = parsed;
        }
      }
      resolve(usageCache);
    });
  });
  return usageFetchInFlight;
}

// Warm up usage cache on startup & keep fresh silently in background
refreshUsageCache(true);
setInterval(() => { refreshUsageCache(true); }, USAGE_CACHE_TTL_MS).unref();

function renderBar(pct, width = 10) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const filled = Math.round((clamped / 100) * width);
  return '▰'.repeat(filled) + '▱'.repeat(width - filled);
}

function formatTokensK(tokens) {
  const n = Number(tokens) || 0;
  if (n >= 1000000) return `${(n / 1000000).toFixed(2)}M`;
  if (n >= 10000) return `${Math.round(n / 1000)}K`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

function formatStatusFooter(contextTokens) {
  const lines = [];
  if (contextTokens > 0) {
    const pct = Math.min(100, Math.round((contextTokens / CONTEXT_LIMIT_TOKENS) * 100));
    lines.push(`📊 上下文 ${renderBar(pct)} ${pct}% (${formatTokensK(contextTokens)}/${formatTokensK(CONTEXT_LIMIT_TOKENS)})`);
  }
  if (usageCache.gemini.fiveHour) {
    const g5 = usageCache.gemini.fiveHour;
    lines.push(`⚡ Gemini 5h ${renderBar(g5.pct)} ${g5.pct}% (${g5.reset}重置)`);
  }
  if (usageCache.gemini.weekly) {
    const gw = usageCache.gemini.weekly;
    lines.push(`⚡ Gemini 周 ${renderBar(gw.pct)} ${gw.pct}% (${gw.reset}重置)`);
  }
  if (!usageCache.fetchedAt || (Date.now() - usageCache.fetchedAt) >= USAGE_CACHE_TTL_MS) {
    refreshUsageCache(true);
  }
  return lines.join('\n');
}

// ============================================================
// Warm Persistent Chat Workers (agy stream-json, zero cold-start)
// ============================================================
const warmWorkers = new Map();
const MAX_WARM_WORKERS = Math.max(1, Number(process.env.MAX_WARM_WORKERS || 4));
const MAX_WARM_LINE_BUF = 512 * 1024;

function triggerAutoDistill(reason) {
  if (!runMemoryDistill) return;
  (async () => {
    try {
      await runMemoryDistill({ reason });
    } catch (e) {
      console.error('[bridge] auto memory distill error:', e && e.message ? e.message : e);
    }
    try {
      await runMemoryDistill({ reason, codexOnly: true });
    } catch (e) {
      console.error('[bridge] auto codex distill error:', e && e.name ? e.name : e);
    }
  })();
}

function destroyWarmWorker(channel, reason = 'destroy', opts = {}) {
  const settleActive = opts.settleActive !== false;
  const w = warmWorkers.get(channel);
  if (!w) {
    if (runMemoryDistill && reason === 'reset') {
      triggerAutoDistill('warm-reset');
    }
    return;
  }
  warmWorkers.delete(channel);
  w.alive = false;
  if (w.idleTimer) {
    clearTimeout(w.idleTimer);
    w.idleTimer = null;
  }
  const active = w.currentTurn;
  if (settleActive && active && !active.settled) {
    active.finish('error', null, false, `[bridge] Warm worker closed (${reason})`);
  }
  try {
    if (w.child && w.child.stdin && !w.child.stdin.destroyed) {
      w.child.stdin.end();
    }
  } catch (_) {}
  if (w.child && w.child.pid) {
    killProcessGroup(w.child.pid, 'SIGTERM');
    const pid = w.child.pid;
    setTimeout(() => killProcessGroup(pid, 'SIGKILL'), 3000);
  }
  if (runMemoryDistill && (reason === 'idle-timeout' || reason === 'reset')) {
    triggerAutoDistill(`warm-${reason}`);
  }
}

function scheduleWarmIdleCleanup(worker) {
  if (worker.idleTimer) clearTimeout(worker.idleTimer);
  worker.idleTimer = setTimeout(() => {
    if (!worker.busy && warmWorkers.get(worker.channel) === worker) {
      destroyWarmWorker(worker.channel, 'idle-timeout');
    }
  }, WARM_CHAT_IDLE_SEC * 1000);
}

function shortBasename(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  const parts = s.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || s;
}

function buildAgyToolStep(su) {
  const name = String(su.tool_name || (su.tool_info && su.tool_info.name) || '').trim();
  if (!name || name === 'update_steps' || name === 'update_focus') return null;
  const params = (su.tool_info && su.tool_info.parameters) || {};
  const output = su.tool_info && su.tool_info.output != null ? String(su.tool_info.output) : '';
  const isDone = String(su.state || '').toUpperCase() === 'DONE';
  const durationSec = typeof su.duration_seconds === 'number' ? Number(su.duration_seconds.toFixed(2)) : undefined;
  const id = su.step_index != null ? `agy-${su.step_index}` : undefined;

  let kind = 'tool';
  let target = name;
  let range = '';
  let detail = '';

  if (name === 'read_file' || name === 'view_file') {
    kind = 'read';
    const fp = params.Path || params.AbsolutePath || params.path || '';
    target = shortBasename(fp) || fp || 'file';
    const sLine = params.StartLine ?? params.start_line;
    const eLine = params.EndLine ?? params.end_line;
    if (sLine != null && eLine != null) range = `#L${sLine}-${eLine}`;
    else if (sLine != null) range = `#L${sLine}`;
    detail = output ? output.slice(0, 180) : fp;
  } else if (['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file'].includes(name)) {
    kind = 'edit';
    const fp = params.Path || params.TargetFile || params.path || '';
    target = shortBasename(fp) || fp || name;
    detail = output ? output.slice(0, 180) : fp;
  } else if (name === 'run_command') {
    kind = 'command';
    const summary = String(params.toolSummary || '').trim();
    const cmd = String(params.CommandLine || params.command || '').trim();
    target = summary || cmd.slice(0, 72) || 'shell command';
    detail = cmd ? `${cmd.slice(0, 260)}${output ? '\n' + output.slice(0, 240) : ''}` : output.slice(0, 240);
  } else if (['grep_search', 'find_by_name', 'search_web', 'list_dir'].includes(name)) {
    kind = 'search';
    target = String(params.Query || params.query || params.Pattern || params.DirectoryPath || name).slice(0, 72);
    detail = output.slice(0, 180);
  } else if (name === 'call_mcp_tool') {
    kind = 'mcp';
    target = `${params.ServerName || 'mcp'}.${params.ToolName || 'call'}`;
    detail = output.slice(0, 180);
  } else {
    detail = output ? output.slice(0, 180) : JSON.stringify(params).slice(0, 140);
  }

  return {
    ...(id ? { id } : {}),
    at: new Date().toISOString(),
    kind,
    target: String(target).slice(0, 100),
    range,
    detail: String(detail || '').slice(0, 320),
    state: isDone ? 'done' : 'running',
    ...(durationSec != null ? { durationSec } : {}),
    label: `agy.${kind}`,
  };
}

function upsertJobStep(job, step) {
  if (!Array.isArray(job.steps)) job.steps = [];
  if (step.id) {
    const idx = job.steps.findIndex((s) => s && s.id === step.id);
    if (idx !== -1) {
      job.steps[idx] = { ...job.steps[idx], ...step };
      return job.steps[idx];
    }
  }
  job.steps.push(step);
  if (job.steps.length > 60) job.steps = job.steps.slice(-60);
  return step;
}

function getOrCreateWarmWorker(channel, { conversationId, model, effort }) {
  const existing = warmWorkers.get(channel);
  if (existing && existing.alive && existing.child && !existing.child.killed && existing.child.exitCode === null) {
    const convMatch = !conversationId || !existing.conversationId || existing.conversationId === conversationId;
    const modelMatch = existing.model === (model || '');
    const effortMatch = existing.effort === (effort || '');
    if (convMatch && modelMatch && effortMatch) {
      existing.lastUsedAt = Date.now();
      return { worker: existing, reused: true };
    }
    destroyWarmWorker(channel, 'config-changed');
  }

  // Enforce MAX_WARM_WORKERS via LRU eviction of idle workers
  while (warmWorkers.size >= MAX_WARM_WORKERS) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [k, w] of warmWorkers.entries()) {
      if (!w.busy && (w.lastUsedAt || 0) < oldestAt) {
        oldestAt = w.lastUsedAt || 0;
        oldestKey = k;
      }
    }
    if (!oldestKey) break;
    destroyWarmWorker(oldestKey, 'lru-evict');
  }

  const args = ['--mode', 'auto', '--input-format', 'stream-json', '--output-format', 'stream-json', '-p='];
  if (conversationId) args.push('--conversation', conversationId);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);

  const child = spawn(AGY_BIN, args, {
    cwd: AGY_WORKDIR,
    env: AGY_ENV,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const worker = {
    channel,
    child,
    alive: true,
    busy: false,
    model: model || '',
    effort: effort || '',
    conversationId: conversationId || null,
    lastContextTokens: 0,
    stdoutBuf: '',
    idleTimer: null,
    currentTurn: null,
    lastUsedAt: Date.now(),
    createdAt: new Date().toISOString()
  };

  if (child.stdin) child.stdin.on('error', () => {});
  if (child.stdout) child.stdout.setEncoding('utf8');

  child.stdout.on('data', (d) => {
    const chunk = typeof d === 'string' ? d : d.toString('utf8');
    worker.stdoutBuf += chunk;
    let idx;
    while ((idx = worker.stdoutBuf.indexOf('\n')) >= 0) {
      const line = worker.stdoutBuf.slice(0, idx).trim();
      worker.stdoutBuf = worker.stdoutBuf.slice(idx + 1);
      if (!line) continue;
      if (worker.currentTurn) {
        worker.currentTurn.job.output = appendBounded(worker.currentTurn.job.output, line + '\n');
      }
      try {
        const obj = JSON.parse(line);
        if (obj.event === 'init' && obj.conversation_id) {
          worker.conversationId = obj.conversation_id;
          if (worker.currentTurn) {
            worker.currentTurn.job.conversationId = obj.conversation_id;
          }
        } else if (obj.event === 'step_update' && obj.step_update) {
          const su = obj.step_update;
          if (su.usage) {
            const u = su.usage;
            const ctxTok = (Number(u.input_tokens) || 0) + (Number(u.cache_read_tokens) || 0);
            if (ctxTok > 0) {
              worker.lastContextTokens = ctxTok;
              if (worker.currentTurn) worker.currentTurn.job.contextTokens = ctxTok;
            }
          }
          const turn = worker.currentTurn;
          if (turn && !turn.settled) {
            const job = turn.job;
            if (su.step_type === 'tool') {
              const tName = String(su.tool_name || (su.tool_info && su.tool_info.name) || '');
              const params = (su.tool_info && su.tool_info.parameters) || {};
              if (tName === 'update_steps' && Array.isArray(params.steps)) {
                const cleanSteps = params.steps.slice(0, 20).map((s) => ({
                  title: String((s && s.title) || '').slice(0, 120),
                  status: ['done', 'in_progress', 'pending', 'skipped', 'failed'].includes(s && s.status) ? s.status : 'pending'
                })).filter((s) => s.title);
                if (cleanSteps.length) {
                  job.planSteps = cleanSteps;
                  emitJobStreamEvent(job.id, 'plan', { jobId: job.id, backend: 'agy', steps: cleanSteps, focus: job.focus || '' });
                }
              } else if (tName === 'update_focus' && params.focus) {
                job.focus = String(params.focus).slice(0, 140);
                emitJobStreamEvent(job.id, 'plan', { jobId: job.id, backend: 'agy', steps: job.planSteps || [], focus: job.focus });
              } else {
                const step = buildAgyToolStep(su);
                if (step) {
                  const savedStep = upsertJobStep(job, step);
                  emitJobStreamEvent(job.id, 'progress', { jobId: job.id, backend: 'agy', step: savedStep, stepsCount: job.steps.length });
                }
              }
            } else if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta) {
              const cur = turn.streamedText || '';
              if (cur.length < 65536) {
                turn.streamedText = (cur + su.text_delta).slice(0, 65536);
                job.partialReply = turn.streamedText;
                const nowMs = Date.now();
                if (!turn.lastDeltaAt || nowMs - turn.lastDeltaAt >= 80) {
                  turn.lastDeltaAt = nowMs;
                  emitJobStreamEvent(job.id, 'delta', { jobId: job.id, backend: 'agy', text: turn.streamedText });
                }
              }
            }
          }
        } else if (obj.event === 'result' && obj.result) {
          const r = obj.result;
          if (r.conversation_id) {
            worker.conversationId = r.conversation_id;
          }
          if (r.usage && !worker.currentTurn?.job?.contextTokens) {
            const ctxTok = (Number(r.usage.input_tokens) || 0) + (Number(r.usage.cache_read_tokens) || 0);
            if (ctxTok > 0) {
              worker.lastContextTokens = ctxTok;
              if (worker.currentTurn) worker.currentTurn.job.contextTokens = ctxTok;
            }
          }
          const turn = worker.currentTurn;
          if (turn && !turn.settled) {
            if (r.conversation_id) turn.job.conversationId = r.conversation_id;
            if (typeof r.response === 'string') turn.job.reply = r.response.trim();
            if (r.error) turn.job.error = appendBounded(turn.job.error, String(r.error) + '\n');
            const ok = String(r.status || '').toUpperCase() === 'SUCCESS';
            turn.finish(ok ? 'done' : 'error', ok ? 0 : 1, false);
          }
        }
      } catch (_) {}
    }
    if (worker.stdoutBuf.length > MAX_WARM_LINE_BUF) {
      worker.stdoutBuf = worker.stdoutBuf.slice(-MAX_WARM_LINE_BUF);
    }
  });

  child.stderr.on('data', (d) => {
    const chunk = d.toString();
    if (worker.currentTurn) {
      worker.currentTurn.job.error = appendBounded(worker.currentTurn.job.error, chunk);
    }
  });

  child.on('close', (code) => {
    worker.alive = false;
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
    if (warmWorkers.get(channel) === worker) {
      warmWorkers.delete(channel);
    }
    const turn = worker.currentTurn;
    if (turn && !turn.settled) {
      turn.finish(code === 0 && turn.job.reply ? 'done' : 'error', code, false, `[bridge] Warm worker exited unexpectedly (code=${code})`);
    }
  });

  child.on('error', (err) => {
    worker.alive = false;
    if (warmWorkers.get(channel) === worker) {
      warmWorkers.delete(channel);
    }
    const turn = worker.currentTurn;
    if (turn && !turn.settled) {
      turn.finish('error', null, false, String(err));
    }
  });

  warmWorkers.set(channel, worker);
  return { worker, reused: false };
}

function executeWarmChatEntry(entry, onReleased) {
  const { job, timeoutSec, resolveDone, warmConfig } = entry;
  const channel = job.chatChannel || 'default';
  job.status = 'running';
  job.queuePosition = 0;
  job.dispatchedAt = new Date().toISOString();
  emitJobStreamEvent(job.id, 'status', { jobId: job.id, backend: 'agy', status: 'running', startedAt: job.dispatchedAt });

  const existingBusy = warmWorkers.get(channel);
  if (existingBusy && existingBusy.busy) {
    return executeJobEntry(entry, onReleased);
  }
  const { worker, reused } = getOrCreateWarmWorker(channel, warmConfig);
  job.warmReused = reused;
  saveJob(job);

  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }
  worker.busy = true;

  const turn = {
    job,
    settled: false,
    timeoutTimer: null,
    finish: (status, exitCode, timedOut = false, extraErr = '') => {
      if (turn.settled) return;
      turn.settled = true;
      if (turn.timeoutTimer) clearTimeout(turn.timeoutTimer);
      if (worker.currentTurn === turn) worker.currentTurn = null;
      worker.busy = false;

      if (extraErr) {
        job.error = appendBounded(job.error, '\n' + extraErr + '\n');
      }
      job.exitCode = exitCode;
      job.status = status;
      job.timedOut = timedOut;
      job.finishedAt = new Date().toISOString();

      const convId = job.conversationId || worker.conversationId;
      const ctxTokens = job.contextTokens || worker.lastContextTokens || 0;
      if (ctxTokens > 0) job.contextTokens = ctxTokens;
      if (convId) {
        job.conversationId = convId;
        const sessions = loadChatSessions();
        sessions[channel] = {
          conversationId: convId,
          updatedAt: job.finishedAt,
          lastJobId: job.id,
          ...(ctxTokens > 0 ? { contextTokens: ctxTokens } : {})
        };
        saveChatSessions(sessions);
      }

      if (status === 'done' && job.reply && job.showFooter) {
        const footer = formatStatusFooter(ctxTokens);
        if (footer) {
          job.reply = `${job.reply}\n\n${footer}`;
        }
      }

      saveJob(job);
      pruneOldJobs();

      if (worker.alive) {
        scheduleWarmIdleCleanup(worker);
      }

      emitJobStreamEvent(job.id, 'done', {
        ok: job.status === 'done',
        jobId: job.id,
        backend: job.backend || 'agy',
        status: job.status,
        conversationId: job.conversationId || null,
        reply: job.reply || '',
        ...(job.contextTokens ? { contextTokens: job.contextTokens, contextLimit: CONTEXT_LIMIT_TOKENS } : {}),
        steps: job.steps || [],
        ...(Array.isArray(job.planSteps) && job.planSteps.length ? { planSteps: job.planSteps } : {}),
        ...(job.focus ? { focus: job.focus } : {}),
        error: job.error || ''
      });
      closeJobStreamListeners(job.id);

      activeJobCancellers.delete(job.id);
      if (onReleased) onReleased();
      resolveDone(true);
    }
  };

  worker.currentTurn = turn;
  const destroyThisWorker = (reason) => {
    worker.alive = false;
    if (warmWorkers.get(channel) === worker) {
      destroyWarmWorker(channel, reason, { settleActive: false });
    } else if (worker.child && worker.child.pid) {
      killProcessGroup(worker.child.pid, 'SIGTERM');
      const pid = worker.child.pid;
      setTimeout(() => killProcessGroup(pid, 'SIGKILL'), 3000).unref();
    }
  };
  activeJobCancellers.set(job.id, () => {
    if (turn.settled) return;
    job.cancelled = true;
    destroyThisWorker('cancelled');
    turn.finish('cancelled', null, false, 'Cancelled by user');
  });

  turn.timeoutTimer = setTimeout(() => {
    if (turn.settled) return;
    destroyThisWorker(`timeout-${timeoutSec}s`);
    turn.finish('error', null, true, `[bridge] Warm chat turn timed out after ${timeoutSec}s`);
  }, timeoutSec * 1000);

  try {
    const payload = JSON.stringify({ event: 'user', message: { content: job.prompt } }) + '\n';
    worker.child.stdin.write(payload);
  } catch (e) {
    destroyThisWorker('stdin-write-failed');
    turn.finish('error', null, false, `[bridge] Failed to write to warm worker: ${e.message}`);
  }
}

function executeAdapterEntry(entry, onComplete) {
  const { job, timeoutSec, resolveDone, adapterFiles } = entry;
  job.status = 'running';
  job.dispatchedAt = new Date().toISOString();
  job.steps = job.steps || [];
  saveJob(job);

  emitJobStreamEvent(job.id, 'status', {
    jobId: job.id,
    backend: job.backend,
    status: job.status,
    startedAt: job.dispatchedAt
  });

  let spawnedChild = null;
  adapters.runAdapterTurn(job.backend, {
    onSpawn: (child) => {
      spawnedChild = child;
      activeAdapterChildren.add(child);
      activeJobCancellers.set(job.id, () => {
        job.cancelled = true;
        adapters.killChildTree(child);
      });
      child.on('close', () => {
        activeAdapterChildren.delete(child);
        activeJobCancellers.delete(job.id);
      });
    },
    prompt: job.prompt,
    conversationId: job.conversationId || undefined,
    model: job.model && job.model !== 'default' ? job.model : undefined,
    effort: job.effort && job.effort !== 'default' && job.effort !== 'from-model' ? job.effort : undefined,
    workdir: AGY_WORKDIR,
    files: adapterFiles || [],
    timeoutSec,
    env: AGY_ENV,
    onProgress: (step, allSteps) => {
      job.steps = allSteps;
      job.currentActivity = `${step.target || step.label}: ${step.detail}`.slice(0, 160);
      emitJobStreamEvent(job.id, 'progress', {
        jobId: job.id,
        backend: job.backend,
        step,
        stepsCount: allSteps.length
      });
    },
    onPlan: (planSteps, focus) => {
      if (Array.isArray(planSteps) && planSteps.length) job.planSteps = planSteps;
      if (focus) job.focus = String(focus).slice(0, 140);
      emitJobStreamEvent(job.id, 'plan', {
        jobId: job.id,
        backend: job.backend,
        steps: job.planSteps || [],
        focus: job.focus || ''
      });
    },
    onDelta: (text) => {
      job.partialReply = text;
      emitJobStreamEvent(job.id, 'delta', {
        jobId: job.id,
        backend: job.backend,
        text
      });
    }
  }).then((res) => {
    activeJobCancellers.delete(job.id);
    if (job.cancelled) {
      job.status = 'cancelled';
      job.error = 'Cancelled by user';
      job.finishedAt = new Date().toISOString();
      saveJob(job);
      emitJobStreamEvent(job.id, 'done', { ok: false, jobId: job.id, backend: job.backend, status: 'cancelled', reply: '', error: 'Cancelled by user' });
      closeJobStreamListeners(job.id);
      if (resolveDone) resolveDone(job);
      if (onComplete) onComplete();
      return;
    }
    job.status = 'done';
    job.exitCode = res.exitCode ?? 0;
    job.reply = res.reply || '';
    job.output = job.reply;
    job.steps = res.steps || job.steps || [];
    job.usage = res.usage || null;
    if (res.usage && !job.contextTokens) {
      const u = res.usage;
      const ctxTok = Number(u.input_tokens) || Number(u.total_tokens) || 0;
      if (ctxTok > 0) job.contextTokens = ctxTok;
    }
    job.durationSec = res.durationSec || null;
    if (res.conversationId) {
      job.conversationId = res.conversationId;
      if (job.isChat && job.chatChannel) {
        const sessions = loadChatSessions();
        const sessKey = `${job.chatChannel}:${job.backend}`;
        sessions[sessKey] = {
          conversationId: res.conversationId,
          backend: job.backend,
          model: job.model,
          updatedAt: new Date().toISOString()
        };
        saveChatSessions(sessions);
      }
    }
    job.finishedAt = new Date().toISOString();
    saveJob(job);
    emitJobStreamEvent(job.id, 'done', {
      ok: true,
      jobId: job.id,
      backend: job.backend,
      status: job.status,
      conversationId: job.conversationId || null,
      reply: job.reply,
      usage: job.usage,
      ...(job.contextTokens ? { contextTokens: job.contextTokens, contextLimit: CONTEXT_LIMIT_TOKENS } : {}),
      durationSec: job.durationSec,
      steps: job.steps,
      ...(Array.isArray(job.planSteps) && job.planSteps.length ? { planSteps: job.planSteps } : {}),
      ...(job.focus ? { focus: job.focus } : {})
    });
    closeJobStreamListeners(job.id);
    if (resolveDone) resolveDone(job);
    if (onComplete) onComplete();
  }).catch((err) => {
    activeJobCancellers.delete(job.id);
    job.status = job.cancelled ? 'cancelled' : 'error';
    job.timedOut = Boolean(err && err.timedOut);
    job.error = job.cancelled ? 'Cancelled by user' : String((err && err.message) || err);
    job.steps = (err && err.steps) || job.steps || [];
    job.durationSec = (err && err.durationSec) || null;
    job.reply = formatFallbackErrorReply(job);
    job.finishedAt = new Date().toISOString();
    saveJob(job);
    emitJobStreamEvent(job.id, 'done', {
      ok: false,
      jobId: job.id,
      backend: job.backend,
      status: job.status,
      reply: job.reply,
      error: job.error,
      steps: job.steps
    });
    closeJobStreamListeners(job.id);
    if (resolveDone) resolveDone(job);
    if (onComplete) onComplete();
  });
}

function processBrowserQueue() {
  if (activeBrowserEntry || browserQueue.length === 0) return;
  const next = browserQueue.shift();
  activeBrowserEntry = next;
  refreshQueuePositions();
  const doneCb = () => {
    activeBrowserEntry = null;
    processBrowserQueue();
  };
  if (next.isAdapter) {
    executeAdapterEntry(next, doneCb);
  } else if (next.isWarmChat) {
    executeWarmChatEntry(next, doneCb);
  } else {
    executeJobEntry(next, doneCb);
  }
}

// ============================================================
// Memory Graph & Outbox (unchanged behavior)
// ============================================================
function loadMemoryGraph() {
  const entities = [];
  const relations = [];
  try {
    if (fs.existsSync(MEMORY_FILE)) {
      const lines = fs.readFileSync(MEMORY_FILE, 'utf8').split(/\r?\n/).filter((l) => l.trim());
      for (const line of lines) {
        const obj = JSON.parse(line);
        if (obj.type === 'entity') {
          entities.push({
            name: obj.name,
            entityType: obj.entityType || 'Note',
            observations: Array.isArray(obj.observations) ? obj.observations : []
          });
        } else if (obj.type === 'relation') {
          relations.push({
            from: obj.from,
            to: obj.to,
            relationType: obj.relationType
          });
        }
      }
    }
  } catch (e) {
    throw new Error('Failed to load memory.json: ' + e.message);
  }
  return { entities, relations };
}

function withFileLock(targetPath, fn, timeoutMs = 5000) {
  const lockPath = `${targetPath}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > 30000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring file lock: ${lockPath}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

function saveMemoryGraph(graph) {
  const lines = [
    ...graph.entities.map((e) => JSON.stringify({ type: 'entity', ...e })),
    ...graph.relations.map((r) => JSON.stringify({ type: 'relation', ...r }))
  ];
  const tmpFile = `${MEMORY_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpFile, lines.join('\n') + '\n', 'utf8');
  fs.renameSync(tmpFile, MEMORY_FILE);
}

function loadOutbox() {
  try {
    if (fs.existsSync(OUTBOX_FILE)) {
      const data = JSON.parse(fs.readFileSync(OUTBOX_FILE, 'utf8'));
      if (data && Array.isArray(data.messages)) {
        return {
          nextId: Number(data.nextId) || (data.messages.reduce((m, x) => Math.max(m, Number(x.id) || 0), 0) + 1),
          messages: data.messages
        };
      }
    }
  } catch (_) {}
  return { nextId: 1, messages: [] };
}

const outbox = loadOutbox();
const outboxWaiters = new Set();

function wakeOutboxWaiters() {
  for (const wake of Array.from(outboxWaiters)) {
    wake();
  }
}

function saveOutbox() {
  try {
    fs.writeFileSync(OUTBOX_FILE, JSON.stringify(outbox, null, 2), 'utf8');
  } catch (e) {
    console.error('Failed to save outbox:', e.message);
  }
}

function json(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        req.pause();
        const err = new Error(`Body too large (limit ${maxBytes} bytes)`);
        err.statusCode = 413;
        return reject(err);
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function checkChromeCdp() {
  if (!CHROME_CDP_URL) return Promise.resolve(null);
  const client = CHROME_CDP_URL.startsWith('https://') ? https : http;
  return new Promise((resolve) => {
    const req = client.get(`${CHROME_CDP_URL}/json/version`, { timeout: 2000 }, (r) => {
      let data = '';
      r.on('data', (c) => (data += c));
      r.on('end', () => resolve(r.statusCode === 200));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function fetchLiveModels() {
  return new Promise((resolve, reject) => {
    execFile(AGY_BIN, ['models'], { cwd: AGY_WORKDIR, env: AGY_ENV, timeout: 20000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      const models = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.includes('\t'))
        .map((line) => {
          const [id, name] = line.split('\t');
          return { id: id.trim(), name: (name || id).trim() };
        });
      resolve(models);
    });
  });
}

const server = http.createServer(async (req, res) => {
  try {
    await handleRequest(req, res);
  } catch (e) {
    if (!res.headersSent) {
      const status = (e && e.statusCode) || (e instanceof URIError ? 400 : 500);
      json(res, status, { error: String((e && e.message) || e) });
    } else if (!res.writableEnded && !res.destroyed) {
      try { res.end(); } catch (_) {}
    }
  }
});

function getCodexHome() {
  if (AGY_ENV.CODEX_HOME) return AGY_ENV.CODEX_HOME;
  if (process.env.CODEX_HOME) return process.env.CODEX_HOME;
  const homeDir = AGY_ENV.HOME || process.env.HOME || os.homedir();
  return path.join(homeDir, '.codex');
}

function readCodexCachedModels() {
  try {
    const p = path.join(getCodexHome(), 'models_cache.json');
    if (!fs.existsSync(p)) return [];
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!d || !Array.isArray(d.models)) return [];
    return d.models
      .filter((m) => m && m.visibility === 'list' && m.slug)
      .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
      .map((m) => ({ id: String(m.slug), label: String(m.display_name || m.slug) }));
  } catch {
    return [];
  }
}

function readCodexQuota() {
  try {
    const sessionsRoot = path.join(getCodexHome(), 'sessions');
    if (!fs.existsSync(sessionsRoot)) return null;
    const candidates = [];
    const walk = (dir, depth) => {
      if (depth > 4) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(full, depth + 1);
        } else if (e.isFile() && e.name.endsWith('.jsonl')) {
          try {
            const st = fs.statSync(full);
            candidates.push({ full, mtimeMs: st.mtimeMs, size: st.size });
          } catch {}
        }
      }
    };
    walk(sessionsRoot, 0);
    if (!candidates.length) return null;
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const file of candidates.slice(0, 8)) {
      const readLen = Math.min(file.size, 131072);
      if (readLen <= 0) continue;
      const fd = fs.openSync(file.full, 'r');
      const buf = Buffer.alloc(readLen);
      try { fs.readSync(fd, buf, 0, readLen, Math.max(0, file.size - readLen)); } finally { fs.closeSync(fd); }
      const lines = buf.toString('utf8').split('\n').reverse();
      for (const line of lines) {
        if (!line.includes('rate_limits')) continue;
        try {
          const obj = JSON.parse(line);
          const rl = (obj && obj.payload && obj.payload.rate_limits) || (obj && obj.rate_limits);
          if (rl && (rl.primary || rl.secondary)) {
            const toRem = (p) => (p && typeof p.used_percent === 'number' ? Math.max(0, Math.min(100, Math.round(100 - p.used_percent))) : null);
            const toIso = (p) => (p && typeof p.resets_at === 'number' ? new Date(p.resets_at * 1000).toISOString() : null);
            const windows = [rl.primary, rl.secondary].filter(Boolean);
            let fiveWin = windows.find((w) => typeof w.window_minutes === 'number' && w.window_minutes <= 600) || null;
            let weekWin = windows.find((w) => typeof w.window_minutes === 'number' && w.window_minutes > 600) || null;
            if (!fiveWin && !weekWin) {
              fiveWin = rl.primary || null;
              weekWin = rl.secondary || null;
            }
            const evTs = (obj && obj.timestamp) || new Date(file.mtimeMs).toISOString();
            return {
              planType: rl.plan_type || null,
              fiveHour: toRem(fiveWin),
              fiveHourReset: toIso(fiveWin),
              weekly: toRem(weekWin),
              weeklyReset: toIso(weekWin),
              updatedAt: evTs
            };
          }
        } catch {}
      }
    }
  } catch {}
  return null;
}

let liveModelsCache = { at: 0, agy: [] };

async function handleRequest(req, res) {
  let url;
  try {
    url = new URL(req.url, `http://${HOST}:${PORT}`);
  } catch {
    return json(res, 400, { error: 'Malformed request URL' });
  }

  if (req.method === 'GET' && (url.pathname === '/ui' || url.pathname === '/ui/')) {
    if (!fs.existsSync(UI_HTML_PATH)) {
      return json(res, 404, { error: 'UI file not found' });
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"
    });
    return res.end(fs.readFileSync(UI_HTML_PATH, 'utf8'));
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    const cdpOk = await checkChromeCdp();
    return json(res, 200, {
      ok: true,
      version: '0.3.0',
      node: NODE_NAME,
      defaultBackend: DEFAULT_BACKEND,
      ui: '/ui',
      chrome_cdp: cdpOk,
      jobsCount: jobs.size,
      queueLength: browserQueue.length
    });
  }

  const auth = req.headers['x-token']
    || (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '')
    || (url.pathname.endsWith('/stream') ? (url.searchParams.get('token') || '') : '');
  if (!safeTokenEqual(auth, TOKEN)) {
    return json(res, 401, { error: 'Unauthorized: missing or invalid X-Token' });
  }

  if (req.method === 'GET' && url.pathname === '/backends') {
    return json(res, 200, adapters.listBackends({ defaultBackend: DEFAULT_BACKEND }, AGY_ENV));
  }

  if (req.method === 'GET' && url.pathname === '/models') {
    try {
      const force = url.searchParams.get('force') === '1';
      let agyModels = liveModelsCache.agy;
      if (force || !agyModels.length || (Date.now() - liveModelsCache.at > 300000)) {
        try {
          agyModels = await fetchLiveModels();
          liveModelsCache = { at: Date.now(), agy: agyModels };
        } catch {
          agyModels = liveModelsCache.agy || [];
        }
      }
      const codexModels = readCodexCachedModels();
      const claudeModels = [
        { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
        { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
        { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
        { id: 'opus', label: 'opus (Alias)' },
        { id: 'sonnet', label: 'sonnet (Alias)' },
        { id: 'haiku', label: 'haiku (Alias)' },
        { id: 'opusplan', label: 'opusplan (Plan→Exec)' }
      ];
      return json(res, 200, {
        count: agyModels.length,
        models: agyModels,
        byBackend: {
          agy: agyModels.map((m) => ({ id: m.id || m, label: m.label || m.name || m.id || m })),
          codex: codexModels,
          'claude-code': claudeModels
        }
      });
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }

  if (req.method === 'GET' && url.pathname === '/queue') {
    return json(res, 200, {
      active: activeBrowserEntry
        ? {
            id: activeBrowserEntry.job.id,
            task_key: activeBrowserEntry.job.task_key || null,
            startedAt: activeBrowserEntry.job.startedAt,
            dispatchedAt: activeBrowserEntry.job.dispatchedAt,
            timeoutSec: activeBrowserEntry.timeoutSec
          }
        : null,
      queuedCount: browserQueue.length,
      queued: browserQueue.map((e, idx) => ({
        position: idx + 1,
        id: e.job.id,
        task_key: e.job.task_key || null,
        queuedAt: e.job.queuedAt
      })),
      defaultTimeoutSec: DEFAULT_JOB_TIMEOUT_SEC
    });
  }

  if (req.method === 'GET' && url.pathname === '/quota') {
    const channel = String(url.searchParams.get('channel') || 'default').trim() || 'default';
    const force = url.searchParams.get('force') === '1';
    const age = Date.now() - (usageCache.fetchedAt || 0);
    if (force || !usageCache.fetchedAt || age > 60000) {
      await refreshUsageCache(true);
    }
    const sessions = loadChatSessions();
    const w = warmWorkers.get(channel);
    const contextTokens = (w && w.lastContextTokens) || (sessions[channel] && sessions[channel].contextTokens) || 0;
    const contextPct = Math.min(100, Math.round((contextTokens / CONTEXT_LIMIT_TOKENS) * 100));
    const codexQuota = readCodexQuota();
    return json(res, 200, {
      ok: true,
      channel,
      contextTokens,
      contextLimit: CONTEXT_LIMIT_TOKENS,
      contextPct,
      gemini: usageCache.gemini,
      claude: usageCache.claude,
      codex: codexQuota,
      fetchedAt: usageCache.fetchedAt
    });
  }

  if (req.method === 'POST' && url.pathname === '/upload') {
    try {
      const raw = await readBody(req, 28 * 1024 * 1024);
      const parsed = raw ? JSON.parse(raw) : {};
      const origName = String(parsed.filename || 'file.bin').trim() || 'file.bin';
      const mimeType = String(parsed.mimeType || 'application/octet-stream').trim();
      const b64 = String(parsed.dataBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
      if (!b64) return json(res, 400, { error: 'Missing dataBase64' });
      const buf = Buffer.from(b64, 'base64');
      if (!buf.length) return json(res, 400, { error: 'Empty file' });
      const ext = path.extname(origName).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12);
      const base = path.basename(origName, path.extname(origName)).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_').slice(0, 40) || 'upload';
      const savedName = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${base}${ext}`;
      const fullPath = path.join(UPLOADS_DIR, savedName);
      fs.writeFileSync(fullPath, buf);
      return json(res, 200, {
        ok: true,
        path: fullPath,
        savedName,
        filename: origName,
        mimeType,
        size: buf.length,
        url: `/uploads/${encodeURIComponent(savedName)}`
      });
    } catch (e) {
      return json(res, (e && e.statusCode) || 400, { error: String(e.message || e) });
    }
  }

  if (req.method === 'GET' && url.pathname.startsWith('/uploads/')) {
    const savedName = path.basename(decodeURIComponent(url.pathname.slice('/uploads/'.length)));
    const fullPath = resolveSafeUploadPath(savedName, true);
    if (!fullPath) {
      return json(res, 404, { error: 'Upload not found' });
    }
    const ext = path.extname(savedName).toLowerCase();
    const mimeMap = {
      '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
      '.webp': 'image/webp', '.gif': 'image/gif', '.pdf': 'application/pdf',
      '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8'
    };
    res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
    const stream = fs.createReadStream(fullPath);
    stream.on('error', () => {
      if (!res.writableEnded && !res.destroyed) res.end();
    });
    stream.pipe(res);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/ledgers') {
    return json(res, 200, { ledgers: listLedgers(50) });
  }

  if (req.method === 'GET' && url.pathname.startsWith('/ledgers/')) {
    const taskKey = decodeURIComponent(url.pathname.slice('/ledgers/'.length));
    if (!isValidTaskKey(taskKey)) return json(res, 400, { error: 'Invalid task_key' });
    const ledger = loadLedger(taskKey);
    if (!ledger) return json(res, 404, { error: 'Ledger not found' });
    return json(res, 200, ledger);
  }

  if ((req.method === 'POST' || req.method === 'PATCH') && url.pathname.startsWith('/ledgers/')) {
    try {
      const taskKey = decodeURIComponent(url.pathname.slice('/ledgers/'.length));
      if (!isValidTaskKey(taskKey)) return json(res, 400, { error: 'Invalid task_key' });
      const raw = await readBody(req);
      const parsed = raw ? JSON.parse(raw) : {};
      const ledger = loadLedger(taskKey) || createEmptyLedger(taskKey, parsed.originalPrompt || '');

      if (parsed.steps && typeof parsed.steps === 'object') {
        for (const [stepId, stepVal] of Object.entries(parsed.steps)) {
          if (!stepVal || typeof stepVal !== 'object') continue;
          const status = String(stepVal.status || 'pending');
          if (!VALID_STEP_STATUSES.has(status)) {
            return json(res, 400, { error: `Invalid step status for ${stepId}: ${status}` });
          }
          const prev = ledger.steps[stepId] || {};
          ledger.steps[stepId] = {
            status,
            idempotency: stepVal.idempotency || prev.idempotency || 'verify_before_retry',
            note: stepVal.note !== undefined ? String(stepVal.note) : (prev.note || ''),
            artifacts: Array.isArray(stepVal.artifacts) ? stepVal.artifacts : (prev.artifacts || []),
            updatedAt: new Date().toISOString()
          };
        }
      }
      if (parsed.artifacts && typeof parsed.artifacts === 'object') {
        Object.assign(ledger.artifacts, parsed.artifacts);
      }
      if (parsed.status) {
        ledger.status = String(parsed.status);
      }
      saveLedger(ledger);
      return json(res, 200, { ok: true, ledger });
    } catch (e) {
      return json(res, (e && e.statusCode) || 400, { error: String(e.message || e) });
    }
  }

  if (req.method === 'GET' && url.pathname === '/memory') {
    try {
      const graph = loadMemoryGraph();
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      if (!q) {
        return json(res, 200, graph);
      }
      const entities = graph.entities.filter(
        (e) =>
          e.name.toLowerCase().includes(q) ||
          e.entityType.toLowerCase().includes(q) ||
          e.observations.some((o) => String(o).toLowerCase().includes(q))
      );
      const names = new Set(entities.map((e) => e.name));
      const relations = graph.relations.filter((r) => names.has(r.from) || names.has(r.to));
      return json(res, 200, { query: q, entities, relations });
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/memory/observe') {
    try {
      const raw = await readBody(req);
      const parsed = raw ? JSON.parse(raw) : {};
      const entityName = String(parsed.entityName || parsed.name || '').trim();
      const entityType = String(parsed.entityType || 'Note').trim();
      const rawObs = Array.isArray(parsed.observations)
        ? parsed.observations
        : (parsed.observation ? [parsed.observation] : []);
      const observations = rawObs.map((s) => String(s).trim()).filter(Boolean);
      if (!entityName || !observations.length) {
        return json(res, 400, { error: 'Missing entityName or observations' });
      }
      const result = withFileLock(MEMORY_FILE, () => {
        const graph = loadMemoryGraph();
        let entity = graph.entities.find((e) => e.name === entityName);
        if (!entity) {
          entity = { name: entityName, entityType, observations: [] };
          graph.entities.push(entity);
        }
        const added = [];
        for (const obs of observations) {
          if (!entity.observations.includes(obs)) {
            entity.observations.push(obs);
            added.push(obs);
          }
        }
        if (added.length > 0) saveMemoryGraph(graph);
        return { added, totalObservations: entity.observations.length };
      });
      return json(res, 200, { ok: true, entityName, ...result });
    } catch (e) {
      return json(res, (e && e.statusCode) || 400, { error: String(e.message || e) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/memory/relation') {
    try {
      const raw = await readBody(req);
      const parsed = raw ? JSON.parse(raw) : {};
      const from = String(parsed.from || '').trim();
      const to = String(parsed.to || '').trim();
      const relationType = String(parsed.relationType || '').trim();
      if (!from || !to || !relationType) {
        return json(res, 400, { error: 'Missing from, to, or relationType' });
      }
      const added = withFileLock(MEMORY_FILE, () => {
        const graph = loadMemoryGraph();
        const exists = graph.relations.some((r) => r.from === from && r.to === to && r.relationType === relationType);
        if (!exists) {
          graph.relations.push({ from, to, relationType });
          saveMemoryGraph(graph);
        }
        return !exists;
      });
      return json(res, 200, { ok: true, added, relation: { from, to, relationType } });
    } catch (e) {
      return json(res, (e && e.statusCode) || 400, { error: String(e.message || e) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/memory/distill') {
    if (!runMemoryDistill) {
      return json(res, 501, { error: 'memory-distill module not loaded' });
    }
    try {
      const raw = await readBody(req);
      const parsed = raw ? JSON.parse(raw) : {};
      const dryRun = parsed.dryRun === true;
      const lookbackHours = Number(parsed.lookbackHours) || 24;
      if (parsed.codexOnly === true) {
        try {
          const codexRes = await runMemoryDistill({ dryRun, lookbackHours, reason: 'api', codexOnly: true });
          if (codexRes && typeof codexRes === 'object') {
            delete codexRes.added;
            codexRes.source = 'codex';
          }
          return json(res, 200, codexRes);
        } catch (ce) {
          return json(res, 500, { ok: false, source: 'codex', error: 'Codex distillation failed: ' + (ce && ce.name ? ce.name : 'Error') });
        }
      }
      const result = await runMemoryDistill({ dryRun, lookbackHours, reason: 'api' });
      if (parsed.includeCodex !== false) {
        try {
          const codexRes = await runMemoryDistill({ dryRun, lookbackHours, reason: 'api', codexOnly: true });
          if (codexRes && typeof codexRes === 'object' && codexRes.reason !== 'codex_disabled') {
            delete codexRes.added;
            codexRes.source = 'codex';
            result.codex = codexRes;
          }
        } catch (ce) {
          result.codex = { ok: false, source: 'codex', error: 'Codex distillation failed: ' + (ce && ce.name ? ce.name : 'Error') };
        }
      }
      return json(res, 200, result);
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }

  if (req.method === 'GET' && url.pathname === '/outbox') {
    const since = Math.max(Number(url.searchParams.get('since') || 0) || 0, 0);
    const waitSec = Math.min(Math.max(Number(url.searchParams.get('wait') || 0) || 0, 0), 55);
    const buildPayload = () => {
      const messages = outbox.messages.filter((m) => m.id > since);
      const latestId = outbox.messages.length ? outbox.messages[outbox.messages.length - 1].id : 0;
      return { latest_id: latestId, count: messages.length, messages };
    };
    const immediate = buildPayload();
    if (immediate.count > 0 || waitSec <= 0) {
      return json(res, 200, immediate);
    }
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      outboxWaiters.delete(finish);
      if (!res.writableEnded) {
        json(res, 200, buildPayload());
      }
    };
    const timer = setTimeout(finish, waitSec * 1000);
    outboxWaiters.add(finish);
    res.on('close', () => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        outboxWaiters.delete(finish);
      }
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/notify') {
    try {
      const raw = await readBody(req);
      const parsed = raw ? JSON.parse(raw) : {};
      const title = String(parsed.title || '').trim();
      const message = String(parsed.message || '').trim();
      const validLevels = ['info', 'warn', 'alert'];
      const level = validLevels.includes(parsed.level) ? parsed.level : 'info';
      if (!title && !message) {
        return json(res, 400, { error: 'Missing title or message' });
      }
      const item = {
        id: outbox.nextId++,
        title: title || NOTIFY_DEFAULT_TITLE,
        message,
        level,
        source: String(parsed.source || NOTIFY_DEFAULT_SOURCE),
        createdAt: new Date().toISOString()
      };
      outbox.messages.push(item);
      if (outbox.messages.length > 200) {
        outbox.messages = outbox.messages.slice(-200);
      }
      saveOutbox();
      wakeOutboxWaiters();
      return json(res, 200, { ok: true, item });
    } catch (e) {
      return json(res, (e && e.statusCode) || 400, { error: String(e.message || e) });
    }
  }

  if (req.method === 'GET' && url.pathname === '/jobs') {
    const full = url.searchParams.get('full') === '1';
    const maxLimit = full ? 30 : 100;
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 20) || 20, 1), maxLimit);
    const filterCh = (url.searchParams.get('channel') || '').trim().slice(0, 64);
    let rawList = listRecentJobs(filterCh ? 200 : limit);
    if (filterCh) {
      rawList = rawList.filter((j) => (j.chatChannel || (j.isChat ? 'web-ui' : '')) === filterCh).slice(0, limit);
    }
    const list = rawList.map(({ id, backend, chatChannel, status, model, effort, prompt, reply, error, startedAt, finishedAt, durationSec, task_key, timedOut, contextTokens, usage, steps, planSteps, focus }) => ({
      ...(chatChannel ? { chatChannel: String(chatChannel).slice(0, 64) } : {}),
      id,
      backend: backend || 'agy',
      status,
      model,
      effort,
      prompt: String(prompt || '').slice(0, full ? 4000 : 160),
      ...(reply ? { reply: String(reply).slice(0, full ? 16000 : 400) } : {}),
      ...(error ? { error: String(error).slice(0, full ? 2000 : 300) } : {}),
      startedAt,
      finishedAt,
      ...(durationSec != null ? { durationSec } : {}),
      ...(contextTokens ? { contextTokens, contextLimit: CONTEXT_LIMIT_TOKENS } : {}),
      ...(usage ? { usage } : {}),
      ...(full && Array.isArray(steps) && steps.length ? { steps: steps.slice(-40) } : {}),
      ...(full && Array.isArray(planSteps) && planSteps.length ? { planSteps: planSteps.slice(0, 20) } : {}),
      ...(full && focus ? { focus: String(focus).slice(0, 140) } : {}),
      ...(task_key ? { task_key } : {}),
      ...(timedOut ? { timedOut } : {})
    }));
    res.setHeader('Cache-Control', 'no-store');
    return json(res, 200, { jobs: list });
  }

  if (req.method === 'POST' && url.pathname.startsWith('/jobs/') && url.pathname.endsWith('/cancel')) {
    const id = url.pathname.slice('/jobs/'.length, -'/cancel'.length);
    const result = cancelJobById(id);
    if (!result.found) return json(res, 404, { error: 'Job not found' });
    return json(res, 200, { ok: true, id, ...result });
  }

  if (req.method === 'GET' && url.pathname.startsWith('/jobs/') && url.pathname.endsWith('/stream')) {
    const id = url.pathname.slice('/jobs/'.length, -'/stream'.length);
    let job = jobs.get(id);
    if (!job && /^[a-f0-9]{6,32}$/i.test(id)) {
      const diskPath = path.join(JOBS_DIR, `${id}.json`);
      if (fs.existsSync(diskPath)) {
        try { job = JSON.parse(fs.readFileSync(diskPath, 'utf8')); } catch {}
      }
    }
    if (!job) return json(res, 404, { error: 'Job not found' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    writeSseEvent(res, 'init', {
      jobId: job.id,
      backend: job.backend || 'agy',
      status: job.status,
      steps: job.steps || [],
      startedAt: job.startedAt
    });
    if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') {
      writeSseEvent(res, 'done', {
        ok: job.status === 'done',
        jobId: job.id,
        backend: job.backend || 'agy',
        status: job.status,
        reply: job.reply || '',
        error: job.error || '',
        steps: job.steps || []
      });
      return res.end();
    }
    addJobStreamListener(job.id, res);
    return;
  }

  if (req.method === 'GET' && url.pathname.startsWith('/jobs/')) {
    const id = url.pathname.slice('/jobs/'.length);
    const job = loadJob(id);
    if (!job) return json(res, 404, { error: 'Job not found' });
    return json(res, 200, job);
  }

  if (req.method === 'GET' && url.pathname === '/usage') {
    const force = url.searchParams.get('refresh') === '1';
    const data = await refreshUsageCache(force);
    return json(res, 200, { ok: true, ...data });
  }

  if (req.method === 'GET' && url.pathname === '/chat/session') {
    const channel = (url.searchParams.get('channel') || 'default').trim() || 'default';
    const sessions = loadChatSessions();
    const w = warmWorkers.get(channel);
    return json(res, 200, {
      ok: true,
      channel,
      warm: Boolean(w && w.alive),
      warmBusy: Boolean(w && w.busy),
      session: sessions[channel] || null
    });
  }

  if (req.method === 'POST' && url.pathname === '/chat/reset') {
    try {
      const raw = await readBody(req);
      const parsed = raw ? JSON.parse(raw) : {};
      const channel = String(parsed.channel || 'default').trim() || 'default';
      destroyWarmWorker(channel, 'reset');
      const sessions = loadChatSessions();
      delete sessions[channel];
      for (const b of adapters.SUPPORTED_BACKENDS) {
        delete sessions[`${channel}:${b}`];
      }
      saveChatSessions(sessions);
      return json(res, 200, { ok: true, channel, reset: true, reply: '已重置直聊会话，下一条消息将开启新对话。' });
    } catch (e) {
      return json(res, (e && e.statusCode) || 400, { error: String(e.message || e) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/chat') {
    try {
      const raw = await readBody(req);
      const parsed = raw ? JSON.parse(raw) : {};
      let prompt = String(parsed.prompt || '').trim();
      const channel = String(parsed.channel || 'default').trim() || 'default';
      const rawModel = parsed.model ? String(parsed.model).trim() : '';
      const validEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
      const effort = validEfforts.includes(parsed.effort) ? parsed.effort : (rawModel ? '' : 'medium');
      const waitSec = Math.min(Math.max(Number(parsed.waitSec ?? 60), 0), 120);
      const timeoutSec = parsed.timeoutSec !== undefined
        ? Math.min(Math.max(Number(parsed.timeoutSec) || DEFAULT_JOB_TIMEOUT_SEC, 10), 3600)
        : DEFAULT_JOB_TIMEOUT_SEC;
      const parallel = parsed.parallel === true;
      const showFooter = parsed.footer === true;
      const shouldReset = parsed.reset === true || /^(\/new|新对话|重置对话)$/i.test(prompt);
      const isStatusCmd = /^(\/status|\/usage|\/quota|查看额度|查询额度|查额度|看额度|额度状态|额度)$/i.test(prompt);

      if (isStatusCmd) {
        const age = Date.now() - (usageCache.fetchedAt || 0);
        if (!usageCache.fetchedAt || age > 60000) {
          await refreshUsageCache(true);
        }
        const sessions = loadChatSessions();
        const w = warmWorkers.get(channel);
        const ctxTokens = (w && w.lastContextTokens) || (sessions[channel] && sessions[channel].contextTokens) || 0;
        const footer = formatStatusFooter(ctxTokens);
        const statusReply = footer || '暂无额度数据，请稍后再试。';
        return json(res, 200, {
          ok: true,
          status: 'done',
          channel,
          conversationId: (sessions[channel] && sessions[channel].conversationId) || null,
          warm: Boolean(w && w.alive),
          contextTokens: ctxTokens,
          reply: statusReply
        });
      }

      if (shouldReset) {
        destroyWarmWorker(channel, 'reset');
        const sessions = loadChatSessions();
        delete sessions[channel];
        for (const b of adapters.SUPPORTED_BACKENDS) {
          delete sessions[`${channel}:${b}`];
        }
        saveChatSessions(sessions);
        if (!prompt || /^(\/new|新对话|重置对话)$/i.test(prompt)) {
          return json(res, 200, { ok: true, status: 'done', channel, reset: true, conversationId: null, reply: '已开启新对话，直接发消息即可。' });
        }
      }

      if (!prompt && !(Array.isArray(parsed.files) && parsed.files.length > 0)) {
        return json(res, 400, { error: 'Missing prompt' });
      }
      if (Array.isArray(parsed.files) && parsed.files.length > 0) {
        const safeFiles = parsed.files
          .map((f) => resolveSafeUploadPath(f, false))
          .filter(Boolean);
        if (safeFiles.length > 0) {
          const prefix = `[用户附件文件]\n${safeFiles.map((f) => `- ${f}`).join('\n')}\n请使用 read_file 查看上述附件后再回答。\n\n`;
          prompt = prefix + (prompt || '请查看以上附件内容。');
        }
      }
      prompt = String(prompt || '').replace(/\0/g, '').trim();
      if (!prompt) return json(res, 400, { error: 'Missing prompt' });
      if (rawModel && (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(rawModel))) {
        return json(res, 400, { error: 'Invalid model identifier' });
      }

      const backend = adapters.normalizeBackend(parsed.backend, DEFAULT_BACKEND);
      const wantStream = parsed.stream === true;
      const sessions = loadChatSessions();
      const sessKey = backend === 'agy' ? channel : `${channel}:${backend}`;
      const requestedConvId = parsed.conversationId ? String(parsed.conversationId).trim() : '';
      const existingConvId = shouldReset ? '' : (requestedConvId || (sessions[sessKey] && sessions[sessKey].conversationId) || '');
      if (existingConvId && !/^[a-zA-Z0-9_-]{8,128}$/.test(existingConvId)) {
        return json(res, 400, { error: 'Invalid conversationId' });
      }

      if (!parallel && browserQueue.length >= MAX_QUEUE_LENGTH) {
        return json(res, 429, { error: `Queue full (max ${MAX_QUEUE_LENGTH})` });
      }
      if (parallel && activeParallelJobs >= MAX_PARALLEL_JOBS) {
        return json(res, 429, { error: `Too many parallel jobs (max ${MAX_PARALLEL_JOBS})` });
      }

      const safeAdapterFiles = Array.isArray(parsed.files)
        ? parsed.files.map((f) => resolveSafeUploadPath(f, false)).filter(Boolean)
        : [];

      const id = crypto.randomBytes(6).toString('hex');
      const now = new Date().toISOString();

      const args = ['-p', prompt, '--mode', 'auto', '--output-format', 'json'];
      if (existingConvId) args.push('--conversation', existingConvId);
      if (rawModel) args.push('--model', rawModel);
      if (effort) args.push('--effort', effort);

      const job = {
        id,
        backend,
        status: parallel ? 'running' : 'queued',
        isChat: true,
        chatChannel: channel,
        conversationId: existingConvId || null,
        prompt,
        model: rawModel || 'default',
        effort: effort || 'default',
        startedAt: now,
        queuedAt: now,
        dispatchedAt: null,
        finishedAt: null,
        exitCode: null,
        output: '',
        reply: '',
        error: '',
        steps: [],
        timeoutSec,
        timedOut: false,
        warmReused: false,
        showFooter,
        queuePosition: parallel ? 0 : browserQueue.length + (activeBrowserEntry ? 1 : 0)
      };
      saveJob(job);

      let resolveDone;
      const donePromise = new Promise((resolve) => {
        resolveDone = resolve;
      });

      if (wantStream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no'
        });
        addJobStreamListener(job.id, res);
        writeSseEvent(res, 'init', {
          jobId: job.id,
          backend,
          channel,
          status: job.status
        });
      }

      const isAdapter = backend !== 'agy';
      const warmConfig = { conversationId: existingConvId, model: rawModel, effort };
      const existingWorker = warmWorkers.get(channel);
      const canUseWarmParallel = parallel && (!existingWorker || !existingWorker.busy);
      const entry = {
        job,
        args,
        timeoutSec,
        resolveDone,
        isAdapter,
        adapterFiles: safeAdapterFiles,
        isWarmChat: !isAdapter && (!parallel || canUseWarmParallel),
        warmConfig
      };
      if (parallel) {
        activeParallelJobs++;
        let parallelReleased = false;
        const releaseParallel = () => {
          if (parallelReleased) return;
          parallelReleased = true;
          activeParallelJobs = Math.max(0, activeParallelJobs - 1);
        };
        if (entry.isAdapter) {
          executeAdapterEntry(entry, releaseParallel);
        } else if (entry.isWarmChat) {
          executeWarmChatEntry(entry, releaseParallel);
        } else {
          executeJobEntry(entry, releaseParallel);
        }
      } else {
        browserQueue.push(entry);
        processBrowserQueue();
      }

      if (wantStream) {
        await donePromise;
        if (!res.writableEnded && !res.destroyed) {
          if (job.status === 'error' && !job.reply) job.reply = formatFallbackErrorReply(job);
          writeSseEvent(res, 'done', {
            ok: job.status === 'done',
            jobId: job.id,
            backend,
            channel,
            status: job.status,
            conversationId: job.conversationId || null,
            reply: job.reply || '',
            ...(job.contextTokens ? { contextTokens: job.contextTokens, contextLimit: CONTEXT_LIMIT_TOKENS } : {}),
            error: job.error || '',
            steps: job.steps || [],
            ...(Array.isArray(job.planSteps) && job.planSteps.length ? { planSteps: job.planSteps } : {}),
            ...(job.focus ? { focus: job.focus } : {})
          });
          res.end();
        }
        return;
      }

      if (waitSec > 0) {
        await Promise.race([
          donePromise,
          new Promise((r) => setTimeout(r, waitSec * 1000))
        ]);
      }

      if (job.status === 'error' && !job.reply) {
        job.reply = formatFallbackErrorReply(job);
      }
      if (job.status === 'error' && isVerificationRequiredError(job.error)) {
        destroyWarmWorker(channel, 'verification-required');
      }

      return json(res, 200, {
        ok: job.status === 'done',
        status: job.status,
        jobId: job.id,
        backend,
        channel,
        conversationId: job.conversationId || null,
        warmReused: Boolean(job.warmReused),
        reply: job.reply || '',
        error: job.error || '',
        steps: job.steps || [],
        durationSec: job.durationSec || null
      });
    } catch (e) {
      return json(res, (e && e.statusCode) || 400, { error: String(e.message || e) });
    }
  }

  if (req.method === 'POST' && url.pathname === '/run') {
    try {
      const raw = await readBody(req);
      const parsed = raw ? JSON.parse(raw) : {};
      let prompt = String(parsed.prompt || '').trim();
      const rawModel = parsed.model ? String(parsed.model).trim() : '';
      const validEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
      const effort = validEfforts.includes(parsed.effort) ? parsed.effort : (rawModel ? '' : 'low');
      const waitSec = Math.min(Math.max(Number(parsed.waitSec ?? 25), 0), 120);
      const timeoutSec = parsed.timeoutSec !== undefined
        ? Math.min(Math.max(Number(parsed.timeoutSec) || DEFAULT_JOB_TIMEOUT_SEC, 10), 3600)
        : DEFAULT_JOB_TIMEOUT_SEC;
      const parallel = parsed.parallel === true;

      // Resolve task_key & resume
      const isResume = Boolean(parsed.resume);
      const resumeKey = typeof parsed.resume === 'string' ? parsed.resume.trim() : '';
      const rawTaskKey = parsed.task_key ? String(parsed.task_key).trim() : '';
      const effectiveTaskKey = resumeKey || rawTaskKey || '';

      if (isResume && !effectiveTaskKey) {
        return json(res, 400, { error: 'resume requires a task_key (pass resume: "<task_key>" or task_key)' });
      }
      if (effectiveTaskKey && !isValidTaskKey(effectiveTaskKey)) {
        return json(res, 400, { error: 'Invalid task_key format (use [a-zA-Z0-9._-]{1,128})' });
      }

      let ledger = null;
      let hadExistingLedger = false;
      if (effectiveTaskKey) {
        ledger = loadLedger(effectiveTaskKey);
        hadExistingLedger = Boolean(ledger);
        if (!ledger) {
          ledger = createEmptyLedger(effectiveTaskKey, prompt);
        } else if (!prompt && ledger.originalPrompt) {
          prompt = ledger.originalPrompt;
        }
      }

      if (!prompt && !(Array.isArray(parsed.files) && parsed.files.length > 0)) {
        return json(res, 400, { error: 'Missing prompt' });
      }
      if (Array.isArray(parsed.files) && parsed.files.length > 0) {
        const safeFiles = parsed.files
          .map((f) => String(f || '').trim())
          .filter((f) => f.startsWith(UPLOADS_DIR + '/') && !f.includes('..') && fs.existsSync(f));
        if (safeFiles.length > 0) {
          const prefix = `[用户附件文件]\n${safeFiles.map((f) => `- ${f}`).join('\n')}\n请使用 read_file 查看上述附件后再回答。\n\n`;
          prompt = prefix + (prompt || '请查看以上附件内容。');
        }
      }
      prompt = String(prompt || '').replace(/\0/g, '').trim();
      if (!prompt) return json(res, 400, { error: 'Missing prompt' });
      if (rawModel && (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(rawModel))) {
        return json(res, 400, { error: 'Invalid model identifier' });
      }

      if (!parallel && browserQueue.length >= MAX_QUEUE_LENGTH) {
        return json(res, 429, { error: `Queue full (max ${MAX_QUEUE_LENGTH})` });
      }
      if (parallel && activeParallelJobs >= MAX_PARALLEL_JOBS) {
        return json(res, 429, { error: `Too many parallel jobs (max ${MAX_PARALLEL_JOBS})` });
      }

      const id = crypto.randomBytes(6).toString('hex');
      const now = new Date().toISOString();

      let effectivePrompt = prompt;
      if (effectiveTaskKey && ledger) {
        if (!ledger.originalPrompt) ledger.originalPrompt = prompt;
        ledger.lastJobId = id;
        ledger.runs.push({ jobId: id, startedAt: now, mode: isResume ? 'resume' : 'fresh' });
        if (ledger.runs.length > 50) ledger.runs = ledger.runs.slice(-50);
        saveLedger(ledger);
        effectivePrompt = buildLedgerPrompt(prompt, effectiveTaskKey, ledger, isResume, hadExistingLedger);
      }

      const args = ['-p', effectivePrompt, '--mode', 'auto'];
      if (rawModel) args.push('--model', rawModel);
      if (effort) args.push('--effort', effort);

      const job = {
        id,
        status: parallel ? 'running' : 'queued',
        prompt,
        model: rawModel || 'default',
        effort: effort || 'from-model',
        startedAt: now,
        queuedAt: now,
        dispatchedAt: null,
        finishedAt: null,
        exitCode: null,
        output: '',
        error: '',
        timeoutSec,
        timedOut: false,
        queuePosition: parallel ? 0 : browserQueue.length + (activeBrowserEntry ? 1 : 0),
        ...(effectiveTaskKey ? { task_key: effectiveTaskKey, resumed: isResume } : {})
      };
      saveJob(job);

      let resolveDone;
      const donePromise = new Promise((resolve) => {
        resolveDone = resolve;
      });
      const runBackend = adapters.normalizeBackend(parsed.backend, DEFAULT_BACKEND);
      job.backend = runBackend;
      if (runBackend !== 'agy' && args[0] === '-p' && typeof args[1] === 'string') {
        job.prompt = args[1];
      }
      const entry = { job, args, timeoutSec, resolveDone, isAdapter: runBackend !== 'agy' };

      if (parallel) {
        activeParallelJobs++;
        const releaseParallel = () => { activeParallelJobs = Math.max(0, activeParallelJobs - 1); };
        if (entry.isAdapter) {
          executeAdapterEntry(entry, releaseParallel);
        } else {
          executeJobEntry(entry, releaseParallel);
        }
      } else {
        browserQueue.push(entry);
        processBrowserQueue();
      }

      if (waitSec > 0) {
        await Promise.race([
          donePromise,
          new Promise((r) => setTimeout(r, waitSec * 1000))
        ]);
      }

      return json(res, 200, job);
    } catch (e) {
      return json(res, (e && e.statusCode) || 400, { error: String(e.message || e) });
    }
  }

  return json(res, 404, { error: 'Not found' });
}

server.listen(PORT, HOST, () => {
  console.log(`muse-agy-bridge listening on http://${HOST}:${PORT} (timeout=${DEFAULT_JOB_TIMEOUT_SEC}s, warmIdle=${WARM_CHAT_IDLE_SEC}s, jobs=${JOBS_DIR}, ledgers=${LEDGERS_DIR})`);
});

function shutdownWarmWorkers() {
  for (const ch of Array.from(warmWorkers.keys())) {
    destroyWarmWorker(ch, 'bridge-shutdown');
  }
  for (const child of Array.from(activeAdapterChildren)) {
    adapters.killChildTree(child);
  }
  activeAdapterChildren.clear();
  process.exit(0);
}
process.on('SIGTERM', shutdownWarmWorkers);
process.on('SIGINT', shutdownWarmWorkers);

#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT_DIR, 'data'));
const LEDGERS_DIR = path.resolve(process.env.LEDGERS_DIR || path.join(DATA_DIR, 'ledgers'));
const VALID_STEP_STATUSES = new Set(['pending', 'in_progress', 'done', 'failed', 'skipped']);
const VALID_LEDGER_STATUSES = new Set(['pending', 'in_progress', 'done', 'failed', 'partial']);
const VALID_IDEMPOTENCY = new Set(['safe_retry', 'verify_before_retry', 'once_only']);

function sanitizeTaskKey(key) {
  const s = String(key || '').trim();
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(s) || s === '.' || s === '..') {
    throw new Error(`Invalid task_key: ${key}`);
  }
  return s;
}

function ledgerPath(taskKey) {
  return path.join(LEDGERS_DIR, `${sanitizeTaskKey(taskKey)}.json`);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function loadLedger(taskKey) {
  const file = ledgerPath(taskKey);
  if (!fs.existsSync(file)) {
    const now = new Date().toISOString();
    return {
      task_key: sanitizeTaskKey(taskKey),
      createdAt: now,
      updatedAt: now,
      status: 'in_progress',
      lastJobId: null,
      originalPrompt: '',
      runs: [],
      steps: {},
      artifacts: {}
    };
  }
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!data.steps || typeof data.steps !== 'object') data.steps = {};
  if (!data.artifacts || typeof data.artifacts !== 'object') data.artifacts = {};
  if (!Array.isArray(data.runs)) data.runs = [];
  return data;
}

function saveLedger(ledger) {
  ensureDir(LEDGERS_DIR);
  const file = ledgerPath(ledger.task_key);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  ledger.updatedAt = new Date().toISOString();
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

function usage() {
  console.error(`Usage:
  ledger-cli.js get <task_key>
  ledger-cli.js set <task_key> <step_id> <pending|in_progress|done|failed|skipped> [note] [--artifact <path>]... [--idempotency <safe_retry|verify_before_retry|once_only>]
  ledger-cli.js artifact <task_key> <name> <path>
  ledger-cli.js status <task_key> <pending|in_progress|done|failed|partial>`);
  process.exit(1);
}

function main() {
  const args = process.argv.slice(2);
  if (args.length < 2) usage();
  const cmd = args[0];
  const taskKey = sanitizeTaskKey(args[1]);

  if (cmd === 'get') {
    const file = ledgerPath(taskKey);
    if (!fs.existsSync(file)) {
      console.error(`Ledger not found: ${file}`);
      process.exit(2);
    }
    process.stdout.write(fs.readFileSync(file, 'utf8'));
    return;
  }

  if (cmd === 'set') {
    if (args.length < 4) usage();
    const stepId = String(args[2]).trim();
    const status = String(args[3]).trim();
    if (!stepId) throw new Error('Missing step_id');
    if (!VALID_STEP_STATUSES.has(status)) {
      throw new Error(`Invalid step status: ${status}`);
    }

    const artifacts = [];
    let idempotency = null;
    const noteParts = [];
    for (let i = 4; i < args.length; i++) {
      if (args[i] === '--artifact' && args[i + 1]) {
        artifacts.push(args[++i]);
      } else if (args[i] === '--idempotency' && args[i + 1]) {
        const val = args[++i];
        if (!VALID_IDEMPOTENCY.has(val)) throw new Error(`Invalid idempotency: ${val}`);
        idempotency = val;
      } else {
        noteParts.push(args[i]);
      }
    }

    const ledger = loadLedger(taskKey);
    const prev = ledger.steps[stepId] || {};
    const mergedArtifacts = Array.isArray(prev.artifacts) ? [...prev.artifacts] : [];
    for (const a of artifacts) {
      if (!mergedArtifacts.includes(a)) mergedArtifacts.push(a);
    }

    ledger.steps[stepId] = {
      status,
      idempotency: idempotency || prev.idempotency || 'verify_before_retry',
      note: noteParts.length ? noteParts.join(' ') : (prev.note || ''),
      artifacts: mergedArtifacts,
      updatedAt: new Date().toISOString()
    };

    const stepList = Object.values(ledger.steps);
    if (stepList.length > 0 && stepList.every((s) => s.status === 'done' || s.status === 'skipped')) {
      ledger.status = 'done';
    } else if (stepList.some((s) => s.status === 'failed')) {
      ledger.status = 'partial';
    } else {
      ledger.status = 'in_progress';
    }

    const file = saveLedger(ledger);
    console.log(JSON.stringify({ ok: true, file, task_key: taskKey, step: stepId, data: ledger.steps[stepId] }));
    return;
  }

  if (cmd === 'artifact') {
    if (args.length < 4) usage();
    const name = String(args[2]).trim();
    const artifactPath = String(args[3]).trim();
    if (!name || !artifactPath) usage();
    const ledger = loadLedger(taskKey);
    ledger.artifacts[name] = artifactPath;
    const file = saveLedger(ledger);
    console.log(JSON.stringify({ ok: true, file, task_key: taskKey, artifact: { [name]: artifactPath } }));
    return;
  }

  if (cmd === 'status') {
    if (args.length < 3) usage();
    const status = String(args[2]).trim();
    if (!VALID_LEDGER_STATUSES.has(status)) {
      throw new Error(`Invalid ledger status: ${status}`);
    }
    const ledger = loadLedger(taskKey);
    ledger.status = status;
    const file = saveLedger(ledger);
    console.log(JSON.stringify({ ok: true, file, task_key: taskKey, status }));
    return;
  }

  usage();
}

try {
  main();
} catch (err) {
  console.error(err.message || String(err));
  process.exit(1);
}

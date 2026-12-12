'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteJson } = require('./files');
const { json, readBody } = require('./http');

function isValidTaskKey(key) {
  const s = String(key || '').trim();
  return /^[a-zA-Z0-9._-]{1,128}$/.test(s) && s !== '.' && s !== '..';
}

const VALID_STEP_STATUSES = new Set(['pending', 'in_progress', 'done', 'failed', 'skipped']);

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

function createLedgers({ LEDGERS_DIR, LEDGER_CLI }) {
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
    if (!isValidTaskKey(ledger.task_key)) throw new Error('Invalid task_key');
    ledger.updatedAt = new Date().toISOString();
    atomicWriteJson(ledgerFilePath(ledger.task_key), ledger);
    return ledger;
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

  async function handleLedgers(req, res, url) {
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
    return false;
  }

  return { loadLedger, saveLedger, listLedgers, buildLedgerPrompt, handleLedgers };
}

module.exports = { createLedgers, createEmptyLedger, isValidTaskKey };

'use strict';

const { spawn } = require('node:child_process');
const { stopWorker, appendBounded } = require('./processes');
const { buildAgyArgs, buildAgyToolStep, upsertJobStep } = require('./agy');

function createWarmPool({ config, store, streams, sessions, quota, activeJobCancellers, runMemoryDistill }, executeJobEntry) {
  const { AGY_BIN, AGY_ENV, AGY_WORKDIR, MAX_WARM_WORKERS, WARM_CHAT_IDLE_SEC, CONTEXT_LIMIT_TOKENS } = config;
  const { loadChatSessions, saveChatSessions } = sessions;
  const { saveJob, pruneOldJobs } = store;
  const { emitJobStreamEvent, closeJobStreamListeners } = streams;
  const { formatStatusFooter } = quota;

  const warmWorkers = new Map();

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
    stopWorker(w.child);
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

    const args = buildAgyArgs({ warm: true, conversationId, model, effort });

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
      } else {
        stopWorker(worker.child);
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

  function close() {
    for (const channel of warmWorkers.keys()) destroyWarmWorker(channel, 'bridge-shutdown');
  }

  return { warmWorkers, destroyWarmWorker, executeWarmChatEntry, close };
}

module.exports = { createWarmPool };

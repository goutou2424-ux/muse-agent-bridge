'use strict';

const { spawn } = require('node:child_process');
const adapters = require('../adapters');
const { killProcessGroup, appendBounded } = require('./processes');
const { parseAgyJsonOutput } = require('./agy');
const { createWarmPool } = require('./warm');

function isVerificationRequiredError(text) {
  const s = String(text || '');
  return /(Verification Required|Verify your account|PERMISSION_DENIED.*403|403.*PERMISSION_DENIED)/i.test(s);
}

function createRunners(services) {
  const { config, sessions, ledgers, store, streams, activeJobCancellers } = services;
  const { AGY_BIN, AGY_ENV, AGY_WORKDIR, NODE_NAME, DEFAULT_JOB_TIMEOUT_SEC, CONTEXT_LIMIT_TOKENS } = config;
  const { loadChatSessions, saveChatSessions } = sessions;
  const { loadLedger, saveLedger } = ledgers;
  const { saveJob, pruneOldJobs } = store;
  const { emitJobStreamEvent, closeJobStreamListeners } = streams;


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
      if (killGraceTimer) { clearTimeout(killGraceTimer); killGraceTimer = null; }
      finalize(code === 0 ? 'done' : 'error', code, false);
    });

    child.on('error', (err) => {
      job.error = appendBounded(job.error, String(err));
      finalize('error', null, false);
    });
  }

  function executeAdapterEntry(entry, onComplete) {
    const { job, timeoutSec, resolveDone, adapterFiles } = entry;
    job.status = 'running';
    job.queuePosition = 0;
    job.dispatchedAt = new Date().toISOString();
    job.steps = job.steps || [];
    saveJob(job);

    emitJobStreamEvent(job.id, 'status', {
      jobId: job.id,
      backend: job.backend,
      status: job.status,
      startedAt: job.dispatchedAt
    });

    adapters.runAdapterTurn(job.backend, {
      onSpawn: (child) => {
        activeJobCancellers.set(job.id, () => {
          job.cancelled = true;
          adapters.killChildTree(child);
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

  const pool = createWarmPool(services, executeJobEntry);

  function execute(entry, release) {
    if (entry.isAdapter) return executeAdapterEntry(entry, release);
    if (entry.isWarmChat) return pool.executeWarmChatEntry(entry, release);
    executeJobEntry(entry, release);
  }

  return {
    execute, formatFallbackErrorReply, close: pool.close,
    warmWorkers: pool.warmWorkers, destroyWarmWorker: pool.destroyWarmWorker
  };
}

module.exports = { createRunners, isVerificationRequiredError };

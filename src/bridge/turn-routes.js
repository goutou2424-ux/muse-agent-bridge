'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const adapters = require('../adapters');
const { json, readBody } = require('./http');
const { writeSseEvent } = require('./streams');
const { isValidTaskKey, createEmptyLedger } = require('./ledgers');
const { buildAgyArgs } = require('./agy');
const { waitForJob } = require('./queue');
const { isVerificationRequiredError } = require('./runners');

function createTurnRoutes({ config, quota, sessions, ledgers, uploads, streams, queue, runners }) {
  const { DEFAULT_JOB_TIMEOUT_SEC, DEFAULT_BACKEND, CONTEXT_LIMIT_TOKENS } = config;
  const { loadChatSessions, saveChatSessions } = sessions;
  const { loadLedger, saveLedger, buildLedgerPrompt } = ledgers;
  const { addJobStreamListener } = streams;
  const { warmWorkers, destroyWarmWorker, formatFallbackErrorReply } = runners;
  const { formatStatusFooter } = quota;

  function resetSession(channel) {
    destroyWarmWorker(channel, 'reset');
    const sessions = loadChatSessions();
    delete sessions[channel];
    for (const b of adapters.SUPPORTED_BACKENDS) {
      delete sessions[`${channel}:${b}`];
    }
    saveChatSessions(sessions);
  }

  function safeFiles(files, strictPath = false) {
    if (!Array.isArray(files)) return [];
    return files.map(value => {
      const file = String(value || '').trim();
      // /run also requires a literal path under the configured uploads directory.
      if (strictPath && (!file.startsWith(config.UPLOADS_DIR + path.sep) || file.includes('..'))) return null;
      return uploads.resolveSafeUploadPath(file);
    }).filter(Boolean);
  }

  function attachFiles(prompt, safeFiles) {
    if (safeFiles.length > 0) {
      const prefix = `[用户附件文件]\n${safeFiles.map((f) => `- ${f}`).join('\n')}\n请使用 read_file 查看上述附件后再回答。\n\n`;
      prompt = prefix + (prompt || '请查看以上附件内容。');
    }
    return String(prompt || '').replace(/\0/g, '').trim();
  }

  function turnOptions(parsed, chat) {
    const rawModel = parsed.model ? String(parsed.model).trim() : '';
    const validEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
    const defaultEffort = chat ? 'medium' : 'low';
    const effort = validEfforts.includes(parsed.effort) ? parsed.effort : (rawModel ? '' : defaultEffort);
    const waitSec = Math.min(Math.max(Number(parsed.waitSec ?? (chat ? 60 : 25)), 0), 120);
    const timeoutSec = Math.min(Math.max(Number(parsed.timeoutSec) || DEFAULT_JOB_TIMEOUT_SEC, 10), 3600);
    const backend = adapters.normalizeBackend(parsed.backend, DEFAULT_BACKEND);
    return { rawModel, effort, waitSec, timeoutSec, backend, parallel: parsed.parallel === true };
  }

  function newJob(prompt, options) {
    const { rawModel, effort, backend, parallel, timeoutSec } = options;
    const now = new Date().toISOString();
    return {
      id: crypto.randomBytes(6).toString('hex'),
      backend,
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
      timedOut: false
    };
  }

  async function handleChat(req, res, url) {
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
        resetSession(channel);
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
        const options = turnOptions(parsed, true);
        const { rawModel, effort, waitSec, timeoutSec, backend, parallel } = options;
        const showFooter = parsed.footer === true;
        const shouldReset = parsed.reset === true || /^(\/new|新对话|重置对话)$/i.test(prompt);
        const isStatusCmd = /^(\/status|\/usage|\/quota|查看额度|查询额度|查额度|看额度|额度状态|额度)$/i.test(prompt);

        if (isStatusCmd) {
          await quota.recentUsage();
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
          resetSession(channel);
          if (!prompt || /^(\/new|新对话|重置对话)$/i.test(prompt)) {
            return json(res, 200, { ok: true, status: 'done', channel, reset: true, conversationId: null, reply: '已开启新对话，直接发消息即可。' });
          }
        }

        const safeAdapterFiles = safeFiles(parsed.files);
        prompt = attachFiles(prompt, safeAdapterFiles);
        if (!prompt) return json(res, 400, { error: 'Missing prompt' });
        if (rawModel && (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(rawModel))) {
          return json(res, 400, { error: 'Invalid model identifier' });
        }

        const wantStream = parsed.stream === true;
        const sessions = loadChatSessions();
        const sessKey = backend === 'agy' ? channel : `${channel}:${backend}`;
        const requestedConvId = parsed.conversationId ? String(parsed.conversationId).trim() : '';
        const existingConvId = shouldReset ? '' : (requestedConvId || (sessions[sessKey] && sessions[sessKey].conversationId) || '');
        if (existingConvId && !/^[a-zA-Z0-9_-]{8,128}$/.test(existingConvId)) {
          return json(res, 400, { error: 'Invalid conversationId' });
        }
        queue.checkCapacity(parallel);
        const args = buildAgyArgs({ prompt, model: rawModel, effort, conversationId: existingConvId, chat: true });

        const job = {
          ...newJob(prompt, options),
          isChat: true,
          chatChannel: channel,
          conversationId: existingConvId || null,
          effort: effort || 'default',
          reply: '',
          steps: [],
          warmReused: false,
          showFooter
        };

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
          isAdapter,
          adapterFiles: safeAdapterFiles,
          isWarmChat: !isAdapter && (!parallel || canUseWarmParallel),
          warmConfig
        };
        const donePromise = queue.submit(entry, parallel);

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
        await waitForJob(donePromise, waitSec);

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
    return false;
  }

  async function handleRun(req, res, url) {
    if (req.method === 'POST' && url.pathname === '/run') {
      try {
        const raw = await readBody(req);
        const parsed = raw ? JSON.parse(raw) : {};
        let prompt = String(parsed.prompt || '').trim();
        const options = turnOptions(parsed, false);
        const { rawModel, effort, waitSec, timeoutSec, backend, parallel } = options;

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

        prompt = attachFiles(prompt, safeFiles(parsed.files, true));
        if (!prompt) return json(res, 400, { error: 'Missing prompt' });
        if (rawModel && (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(rawModel))) {
          return json(res, 400, { error: 'Invalid model identifier' });
        }
        queue.checkCapacity(parallel);

        const job = newJob(prompt, options);
        let effectivePrompt = prompt;
        if (effectiveTaskKey && ledger) {
          if (!ledger.originalPrompt) ledger.originalPrompt = prompt;
          job.task_key = effectiveTaskKey;
          job.resumed = isResume;
          ledger.lastJobId = job.id;
          ledger.runs.push({ jobId: job.id, startedAt: job.startedAt, mode: isResume ? 'resume' : 'fresh' });
          if (ledger.runs.length > 50) ledger.runs = ledger.runs.slice(-50);
          saveLedger(ledger);
          effectivePrompt = buildLedgerPrompt(prompt, effectiveTaskKey, ledger, isResume, hadExistingLedger);
        }
        const args = buildAgyArgs({ prompt: effectivePrompt, model: rawModel, effort });

        const isAdapter = backend !== 'agy';
        if (isAdapter) job.prompt = effectivePrompt;
        const done = queue.submit({ job, args, timeoutSec, isAdapter }, parallel);
        await waitForJob(done, waitSec);

        return json(res, 200, job);
      } catch (e) {
        return json(res, (e && e.statusCode) || 400, { error: String(e.message || e) });
      }
    }
    return false;
  }

  return { handleChat, handleRun };
}

module.exports = { createTurnRoutes };

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { json } = require('./http');
const { writeSseEvent } = require('./streams');

function createJobRoutes({ config, store, streams, queue }) {
  const { JOBS_DIR, CONTEXT_LIMIT_TOKENS } = config;
  const { jobs, listRecentJobs, loadJob } = store;
  const { addJobStreamListener } = streams;
  const { cancelJobById } = queue;

  async function handleJobs(req, res, url) {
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
        planSteps: Array.isArray(job.planSteps) ? job.planSteps : [],
        focus: job.focus || '',
        partialReply: typeof job.partialReply === 'string' ? job.partialReply : '',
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
    return false;
  }

  return { handleJobs };
}

module.exports = { createJobRoutes };

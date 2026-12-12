'use strict';

async function waitForJob(done, seconds) {
  if (!(seconds > 0)) return;
  let timer;
  try {
    await Promise.race([done, new Promise(resolve => { timer = setTimeout(resolve, seconds * 1000); })]);
  } finally {
    clearTimeout(timer);
  }
}

function createQueue({ config, store, streams, activeJobCancellers }, execute) {
  const { MAX_QUEUE_LENGTH, MAX_PARALLEL_JOBS, DEFAULT_JOB_TIMEOUT_SEC } = config;
  const { loadJob, saveJob } = store;
  const { emitJobStreamEvent, closeJobStreamListeners } = streams;
  const pending = new Set();
  let closing = false;

  let activeParallelJobs = 0;
  const browserQueue = [];
  let activeBrowserEntry = null;

  function refreshQueuePositions() {
    browserQueue.forEach((entry, idx) => {
      entry.job.queuePosition = idx + 1;
      saveJob(entry.job);
    });
  }

  function cancelJobById(id) {
    const job = loadJob(id);
    if (!job) return { found: false };
    if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') {
      return { found: true, status: job.status, alreadyFinished: true };
    }
    const qIdx = browserQueue.findIndex((e) => e && e.job && e.job.id === id);
    if (qIdx !== -1) {
      const [entry] = browserQueue.splice(qIdx, 1);
      refreshQueuePositions();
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

  function checkCapacity(parallel) {
    if (closing) throw Object.assign(new Error('Bridge shutting down'), { statusCode: 503 });
    if (!parallel && browserQueue.length >= MAX_QUEUE_LENGTH) {
      throw Object.assign(new Error(`Queue full (max ${MAX_QUEUE_LENGTH})`), { statusCode: 429 });
    }
    if (parallel && activeParallelJobs >= MAX_PARALLEL_JOBS) {
      throw Object.assign(new Error(`Too many parallel jobs (max ${MAX_PARALLEL_JOBS})`), { statusCode: 429 });
    }
  }

  function dispatchNext() {
    if (closing || activeBrowserEntry || !browserQueue.length) return;
    activeBrowserEntry = browserQueue.shift();
    refreshQueuePositions();
    execute(activeBrowserEntry, () => {
      activeBrowserEntry = null;
      dispatchNext();
    });
  }

  function submit(entry, parallel) {
    checkCapacity(parallel);
    const done = new Promise(resolve => { entry.resolveDone = resolve; });
    pending.add(done);
    done.then(() => pending.delete(done));
    entry.job.queuePosition = parallel ? 0 : browserQueue.length + (activeBrowserEntry ? 1 : 0);
    saveJob(entry.job);
    if (parallel) {
      activeParallelJobs++;
      execute(entry, () => { activeParallelJobs--; });
    } else {
      browserQueue.push(entry);
      dispatchNext();
    }
    return done;
  }

  function close() {
    closing = true;
    for (const entry of [...browserQueue]) cancelJobById(entry.job.id);
    for (const id of activeJobCancellers.keys()) cancelJobById(id);
    return Promise.all(pending);
  }

  function snapshot() {
    return {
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
    };
  }

  return { submit, checkCapacity, cancelJobById, snapshot, close, get length() { return browserQueue.length; } };
}

module.exports = { createQueue, waitForJob };

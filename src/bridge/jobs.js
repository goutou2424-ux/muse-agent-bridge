'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteJson } = require('./files');

function isValidJobId(id) {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(String(id || ''));
}

function createJobStore({ JOBS_DIR, MAX_STORED_JOBS }) {
  const jobs = new Map();

  function jobFilePath(id) {
    return path.join(JOBS_DIR, `${id}.json`);
  }

  function saveJob(job) {
    if (!isValidJobId(job.id)) throw new Error('Invalid job id');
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

  return { jobs, saveJob, loadJob, listRecentJobs, pruneOldJobs };
}

module.exports = { createJobStore, isValidJobId };

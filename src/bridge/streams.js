'use strict';

function writeSseEvent(res, event, data) {
  if (!res || res.writableEnded || res.destroyed) return false;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch (_) {
    return false;
  }
}

function createStreams() {
  const jobStreamListeners = new Map(); // jobId -> Set<{ res, heartbeat }>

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

  function close() {
    for (const id of jobStreamListeners.keys()) closeJobStreamListeners(id);
  }

  return { addJobStreamListener, emitJobStreamEvent, closeJobStreamListeners, close };
}

module.exports = { createStreams, writeSseEvent };

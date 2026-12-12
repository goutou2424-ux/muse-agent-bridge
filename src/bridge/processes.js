'use strict';

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024; // 2MB cap per stream

function killProcessGroup(pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch (_) {
    try { process.kill(pid, signal); } catch (_) {}
  }
}

function stopWorker(child) {
  if (!child?.pid) return;
  killProcessGroup(child.pid, 'SIGTERM');
  const timer = setTimeout(() => killProcessGroup(child.pid, 'SIGKILL'), 3000).unref();
  child.once('close', () => clearTimeout(timer));
}

function appendBounded(str, chunk) {
  if (str.length >= MAX_OUTPUT_BYTES) return str;
  const remaining = MAX_OUTPUT_BYTES - str.length;
  if (chunk.length <= remaining) return str + chunk;
  return str + chunk.slice(0, remaining) + '\n[bridge] Output truncated at 2MB limit\n';
}

module.exports = { killProcessGroup, stopWorker, appendBounded };

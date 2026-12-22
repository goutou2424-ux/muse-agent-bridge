#!/usr/bin/env node
'use strict';

const http = require('node:http');
const { loadDotEnv, createConfig } = require('./bridge/config');
const { ensureDir } = require('./bridge/files');
const { requestListener } = require('./bridge/http');
const { createUploads } = require('./bridge/uploads');
const { createSessions } = require('./bridge/sessions');
const { createLedgers } = require('./bridge/ledgers');
const { createJobStore } = require('./bridge/jobs');
const { createStreams } = require('./bridge/streams');
const { createMemory } = require('./bridge/memory');
const { createOutbox } = require('./bridge/outbox');
const { createQuota } = require('./bridge/quota');
const { createRunners } = require('./bridge/runners');
const { createQueue } = require('./bridge/queue');
const { createRoutes } = require('./bridge/routes');

// Returns an unbound http.Server. Only the CLI loads .env and installs signal handlers.
// Pass { token, dataDir, env: {} } to isolate an instance from the host environment.
function createBridgeServer({ env = process.env, token, dataDir, backgroundUsage = false, runMemoryDistill, runMemoryDream } = {}) {
  env = { ...env };
  if (token !== undefined) env.BRIDGE_TOKEN = token;
  if (dataDir !== undefined) {
    env.DATA_DIR = dataDir;
    for (const key of ['JOBS_DIR', 'LEDGERS_DIR', 'UPLOADS_DIR', 'OUTBOX_FILE', 'MEMORY_FILE',
      'CHAT_SESSION_FILE', 'DISTILL_STATE_FILE', 'CODEX_DISTILL_STATE_FILE',
      'MEMORY_ARCHIVE_FILE', 'MEMORY_BACKUP_DIR', 'DREAM_STATE_FILE', 'DREAM_PENDING_FILE', 'DREAM_LOCK_FILE']) delete env[key];
  }
  return buildServer(createConfig(env), env, backgroundUsage, runMemoryDistill, runMemoryDream);
}

function buildServer(config, env, backgroundUsage, runMemoryDistill, runMemoryDream) {
  for (const dir of [config.JOBS_DIR, config.LEDGERS_DIR, config.UPLOADS_DIR]) ensureDir(dir);

  if (runMemoryDistill === undefined) {
    try {
      const { runDistill } = require('./distill');
      runMemoryDistill = options => runDistill({ ...options, env });
    } catch {
      runMemoryDistill = null;
    }
  }
  if (runMemoryDream === undefined) {
    try {
      const { runDream } = require('./dream');
      runMemoryDream = options => runDream({ ...options, env });
    } catch {
      runMemoryDream = null;
    }
  }
  const shutdown = new AbortController();
  const services = {
    config, runMemoryDistill, runMemoryDream,
    activeJobCancellers: new Map(),
    store: createJobStore(config),
    streams: createStreams(),
    uploads: createUploads(config),
    sessions: createSessions(config),
    ledgers: createLedgers(config),
    memory: createMemory(config, runMemoryDistill, runMemoryDream),
    outbox: createOutbox(config),
    quota: createQuota(config, shutdown.signal)
  };
  services.runners = createRunners(services);
  services.queue = createQueue(services, services.runners.execute);

  // End long polls and SSE before waiting for http.Server to drain its sockets.
  class BridgeServer extends http.Server {
    close(callback) {
      shutdown.abort();
      services.quota.close();
      const jobsDone = services.queue.close();
      services.runners.close();
      services.outbox.close();
      // Adapters finalize asynchronously on child exit, after persisting cancellation.
      const drained = jobsDone.then(services.streams.close);
      return super.close(err => {
        if (callback) drained.then(() => callback.call(this, err));
      });
    }
  }
  const server = new BridgeServer(requestListener(createRoutes(services)));
  if (backgroundUsage) server.once('listening', services.quota.start);
  return server;
}

function main() {
  loadDotEnv(process.env);
  const config = createConfig(process.env);
  const { HOST, PORT, DEFAULT_JOB_TIMEOUT_SEC, WARM_CHAT_IDLE_SEC, JOBS_DIR, LEDGERS_DIR } = config;
  const server = buildServer(config, process.env, true);
  server.listen(PORT, HOST, () => {
    console.log(`muse-agy-bridge listening on http://${HOST}:${server.address().port} (timeout=${DEFAULT_JOB_TIMEOUT_SEC}s, warmIdle=${WARM_CHAT_IDLE_SEC}s, jobs=${JOBS_DIR}, ledgers=${LEDGERS_DIR})`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('[bridge] FATAL:', err.message);
    process.exitCode = 1;
  }
}

module.exports = { createBridgeServer };

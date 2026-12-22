'use strict';

const fs = require('node:fs');
const { version: PACKAGE_VERSION } = require('../../package.json');
const adapters = require('../adapters');
const { json, checkChromeCdp } = require('./http');
const { authorized } = require('./auth');
const { createJobRoutes } = require('./job-routes');
const { createTurnRoutes } = require('./turn-routes');

function createRoutes(services) {
  const { config, store, queue, quota, runners, uploads, ledgers, memory, outbox } = services;
  const { HOST, PORT, TOKEN, UI_HTML_PATH, NODE_NAME, DEFAULT_BACKEND, CHROME_CDP_URL, AGY_ENV, CONTEXT_LIMIT_TOKENS } = config;
  const { handleJobs } = createJobRoutes(services);
  const { handleChat, handleRun } = createTurnRoutes(services);
  const handlers = new Map([
    ['jobs', handleJobs], ['chat', handleChat], ['run', handleRun],
    ['memory', memory.handleMemory], ['ledgers', ledgers.handleLedgers],
    ['outbox', outbox.handleOutbox], ['notify', outbox.handleOutbox],
    ['upload', uploads.handleUploads], ['uploads', uploads.handleUploads]
  ]);

  async function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url, `http://${HOST}:${PORT}`);
    } catch {
      return json(res, 400, { error: 'Malformed request URL' });
    }

    if (req.method === 'GET' && (url.pathname === '/ui' || url.pathname === '/ui/')) {
      if (!fs.existsSync(UI_HTML_PATH)) {
        return json(res, 404, { error: 'UI file not found' });
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"
      });
      return res.end(fs.readFileSync(UI_HTML_PATH, 'utf8'));
    }

    if (req.method === 'GET' && url.pathname === '/ui/manifest.json') {
      res.writeHead(200, {
        'Content-Type': 'application/manifest+json; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(JSON.stringify({
        name: 'Muse Bridge',
        short_name: 'Muse',
        description: 'Self-hosted remote chat UI for CLI AI agents',
        start_url: '/ui',
        scope: '/ui',
        display: 'standalone',
        background_color: '#07090E',
        theme_color: '#07090E',
        icons: [{ src: '/ui/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }]
      }));
    }

    if (req.method === 'GET' && url.pathname === '/ui/icon.svg') {
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#38BDF8"/><stop offset="100%" stop-color="#6366F1"/></linearGradient></defs><rect width="64" height="64" rx="16" fill="#07090E"/><path d="M15 46V18h7.5l9.5 14.2L41.5 18H49v28h-7V30.4L34.2 42h-4.4L22 30.4V46h-7z" fill="url(#g)"/></svg>');
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      const cdpOk = await checkChromeCdp(CHROME_CDP_URL);
      return json(res, 200, {
        ok: true,
        version: PACKAGE_VERSION,
        node: NODE_NAME,
        defaultBackend: DEFAULT_BACKEND,
        ui: '/ui',
        chrome_cdp: cdpOk,
        jobsCount: store.jobs.size,
        queueLength: queue.length
      });
    }
    if (!authorized(req, url, TOKEN)) {
      return json(res, 401, { error: 'Unauthorized: missing or invalid X-Token' });
    }

    if (req.method === 'GET' && url.pathname === '/backends') {
      return json(res, 200, adapters.listBackends({ defaultBackend: DEFAULT_BACKEND }, AGY_ENV));
    }

    if (req.method === 'GET' && url.pathname === '/models') {
      try {
        const force = url.searchParams.get('force') === '1';
        return json(res, 200, await quota.getModels(force));
      } catch (e) {
        return json(res, 500, { error: String(e.message || e) });
      }
    }

    if (req.method === 'GET' && url.pathname === '/queue') {
      return json(res, 200, queue.snapshot());
    }

    if (req.method === 'GET' && url.pathname === '/quota') {
      const channel = String(url.searchParams.get('channel') || 'default').trim() || 'default';
      const force = url.searchParams.get('force') === '1';
      const usageCache = await quota.recentUsage(force);
      const sessions = services.sessions.loadChatSessions();
      const w = runners.warmWorkers.get(channel);
      const contextTokens = (w && w.lastContextTokens) || (sessions[channel] && sessions[channel].contextTokens) || 0;
      const contextPct = Math.min(100, Math.round((contextTokens / CONTEXT_LIMIT_TOKENS) * 100));
      const codexQuota = quota.readCodexQuota();
      return json(res, 200, {
        ok: true,
        channel,
        contextTokens,
        contextLimit: CONTEXT_LIMIT_TOKENS,
        contextPct,
        gemini: usageCache.gemini,
        claude: usageCache.claude,
        codex: codexQuota,
        fetchedAt: usageCache.fetchedAt
      });
    }

    if (req.method === 'GET' && url.pathname === '/usage') {
      const force = url.searchParams.get('refresh') === '1';
      const data = await quota.refreshUsageCache(force);
      return json(res, 200, { ok: true, ...data });
    }

    const handler = handlers.get(url.pathname.split('/')[1]);
    if (handler && await handler(req, res, url) !== false) return;
    return json(res, 404, { error: 'Not found' });
  }

  return handleRequest;
}

module.exports = { createRoutes };

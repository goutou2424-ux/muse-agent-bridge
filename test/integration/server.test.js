'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { Script } = require('node:vm');
const { tempDir, fakeCLI } = require('../helpers');
const { createBridgeServer } = require('../../src/bridge');

async function start(t, options = {}) {
  const dataDir = tempDir(t);
  const token = randomUUID();
  const cli = fakeCLI(dataDir);
  const env = { HOME: dataDir, AGY_WORKDIR: dataDir, AGY_BIN: cli, CODEX_BIN: cli, CLAUDE_BIN: cli };
  const server = createBridgeServer({ token, dataDir, env, runMemoryDistill: null, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const close = () => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  t.after(async () => { if (server.listening) await close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = (route, body, headers = { 'X-Token': token }, method = body === undefined ? 'GET' : 'POST') =>
    fetch(base + route, { method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  async function api(route, body, status = 200, headers, method) {
    const response = await request(route, body, headers, method);
    const data = await response.json();
    assert.equal(response.status, status, route + ' ' + JSON.stringify(data));
    return data;
  }
  return { token, server, request, api, close, dataDir };
}

test('CLI entry reads ENV_FILE, listens on an ephemeral port and handles SIGTERM', async t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'bridge.env');
  fs.writeFileSync(file, ['BRIDGE_PORT=0', 'BRIDGE_HOST=127.0.0.1', 'BRIDGE_TOKEN=' + randomUUID(),
    'DATA_DIR=' + dir, 'AGY_BIN=' + fakeCLI(dir), 'AGY_WORKDIR=' + dir, 'NODE_NAME=cli'].join('\n'));
  const child = spawn(process.execPath, ['src/bridge.js'], { env: { ENV_FILE: file, HOME: dir }, timeout: 5000 });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let errors = '';
  child.stderr.on('data', data => { errors += data; });
  const [output] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(4000) });
  const url = String(output).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  assert.notEqual(new URL(url).port, '8787');
  assert.equal((await (await fetch(url + '/health')).json()).node, 'cli');
  const closed = once(child, 'close');
  child.kill('SIGTERM');
  assert.deepEqual(await closed, [0, null]);
  assert.equal(errors, '');
});

test('health and UI are public, scripts compile, CSP and accessible queue/toast controls are present', async t => {
  const { api, request, token } = await start(t);
  const health = await api('/health', undefined, 200, {});
  assert.equal(health.ok, true);
  assert.equal(health.chrome_cdp, null);
  assert.equal(health.queueLength, 0);
  const response = await request('/ui', undefined, {});
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const html = await response.text();
  assert.match(html, /id="toastHost"[^>]*aria-live="polite"/);
  assert.match(html, /id="queueBanner".*aria-labelledby="queueTitle"/);
  assert.match(html, /id="queueAddBtn"/);
  assert.ok(!html.includes(token));
  new Script(html.match(/<script>([\s\S]+)<\/script>/)[1]);
  assert.equal((await request('/ui/', undefined, {})).status, 200);

  const manifestRes = await request('/ui/manifest.json', undefined, {});
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.headers.get('content-type'), /application\/manifest\+json/);
  const manifest = await manifestRes.json();
  assert.equal(manifest.start_url, '/ui');
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0);

  const iconRes = await request('/ui/icon.svg', undefined, {});
  assert.equal(iconRes.status, 200);
  assert.match(iconRes.headers.get('content-type'), /image\/svg\+xml/);
  assert.match(await iconRes.text(), /<svg/);
});

test('authentication, unknown routes, invalid input and body limits', async t => {
  const { api, token, request } = await start(t);
  await api('/jobs', undefined, 401, {});
  await api('/memory?token=' + token, undefined, 401, {});
  await api('/outbox', undefined, 401, { 'X-Token': 'wrong' });
  await api('/jobs', undefined, 200, { Authorization: 'Bearer ' + token });
  await api('/memory/missing', undefined, 404);
  await api('/ledgers/%ZZ', undefined, 400);
  await api('/ledgers/..%2Fbad', undefined, 400);
  await api('/run', { resume: true }, 400);
  await api('/chat', { prompt: 'x', conversationId: 'bad' }, 400);
  await api('/chat', { prompt: 'x', model: '--option' }, 400);
  assert.equal((await request('/notify', { message: 'x'.repeat(1024 * 1024) })).status, 413);
});

test('independent servers cannot see each other’s sessions, memory or messages', async t => {
  const listeners = process.listenerCount('SIGTERM');
  const a = await start(t);
  const b = await start(t);
  assert.equal(process.listenerCount('SIGTERM'), listeners);
  await b.api('/jobs', undefined, 401, { 'X-Token': a.token });
  await a.api('/memory/observe', { name: 'Bridge', observations: ['one', 'one'] });
  const repeated = await a.api('/memory/observe', { entityName: 'Bridge', observation: 'one' });
  assert.deepEqual(repeated.added, []);
  await a.api('/memory/relation', { from: 'Bridge', to: 'App', relationType: 'serves' });
  assert.equal((await a.api('/memory?q=ONE')).relations.length, 1);
  await a.api('/memory/observe', {}, 400);
  await a.api('/notify', { title: 'local' });
  await a.api('/chat', { prompt: 'one' });
  assert.deepEqual(await b.api('/memory'), { entities: [], relations: [] });
  assert.equal((await b.api('/outbox')).count, 0);
  assert.equal((await b.api('/chat/session')).session, null);
});

test('outbox long poll wakes on publish and filters the cursor', async t => {
  const { server, api } = await start(t);
  const arrived = once(server, 'request');
  const pending = api('/outbox?wait=30');
  await arrived;
  const { item } = await api('/notify', { message: 'new', level: 'warn' });
  assert.deepEqual(await pending, { count: 1, latest_id: 1, messages: [item] });
  assert.equal((await api('/outbox?since=1')).count, 0);
});

test('uploads round trip only under the configured root and reject symlink attachments', async t => {
  const { request, api, dataDir } = await start(t);
  await api('/upload', {}, 400);
  const file = await api('/upload', { filename: '../../file.txt', dataBase64: Buffer.from('hello').toString('base64') });
  assert.equal(path.dirname(file.path), path.join(dataDir, 'uploads'));
  assert.equal(await (await request(file.url)).text(), 'hello');
  const escape = path.join(dataDir, 'uploads', 'link');
  fs.symlinkSync(path.join(dataDir, 'test-cli'), escape);
  await api('/uploads/link', undefined, 404);
  for (const route of ['/run', '/chat']) await api(route, { files: [escape] }, 400);
  const result = await api('/run', { files: [file.path, escape] });
  assert.ok(result.prompt.includes(file.path) && !result.prompt.includes(escape));
});

test('warm SSE emits init, checklist, focus, activity, delta and exactly one terminal event, then reuses and resets', async t => {
  const { request, api, token } = await start(t);
  const response = await request('/chat', { prompt: 'hello', stream: true });
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const events = (await response.text()).trim().split('\n\n').map(block => {
    const [name, data] = block.split('\n');
    return [name.slice(7), JSON.parse(data.slice(6))];
  });
  assert.deepEqual(events.map(x => x[0]), ['init', 'status', 'plan', 'plan', 'progress', 'delta', 'done']);
  const result = events.at(-1)[1];
  assert.equal(result.reply, 'reply hello');
  assert.equal(result.contextTokens, 42);
  assert.equal(result.focus, 'testing');
  assert.deepEqual(result.planSteps.map(s => s.status), ['done', 'pending']);
  const replay = await request('/jobs/' + result.jobId + '/stream?token=' + token, undefined, {});
  assert.match(await replay.text(), /event: done\ndata: .*reply hello/);
  assert.equal((await api('/chat', { prompt: 'again' })).warmReused, true);
  assert.equal((await api('/chat/session')).session.conversationId, 'warm-chat');
  assert.equal((await api('/chat', { prompt: 'fail' })).status, 'error');
  assert.equal((await api('/chat/reset', {})).reset, true);
  assert.equal((await api('/chat/session')).session, null);
});

test('backend, model and quota endpoints use fixture CLI and local caches', async t => {
  const { api } = await start(t);
  assert.equal((await api('/backends')).backends.codex.version, 'fixture 1');
  assert.equal((await api('/models')).models[0].id, 'test-model');
  assert.equal((await api('/usage')).gemini.fiveHour.pct, 75);
  assert.equal((await api('/quota')).gemini.fiveHour.reset, '12:00');
  assert.match((await api('/chat', { prompt: '/status' })).reply, /75%/);
  const chat = await api('/chat', { backend: 'codex', prompt: 'codex test', parallel: true });
  assert.equal(chat.reply, 'codex test');
  assert.equal(chat.conversationId, 'test-thread');
});

test('run and ledger routes track resume history and validate patches', async t => {
  const { api } = await start(t);
  await api('/ledgers/demo', { steps: { step: { status: 'bogus' } } }, 400);
  await api('/ledgers/demo', { steps: { step: { status: 'done' } } }, 200, undefined, 'PATCH');
  const result = await api('/run', { prompt: 'build', task_key: 'demo' });
  assert.equal(result.status, 'done');
  assert.equal(JSON.parse(result.output).hasToken, false);
  const resume = await api('/run', { resume: 'demo' });
  assert.match(JSON.parse(resume.output).args[1], /MUST SKIP/);
  assert.equal((await api('/ledgers/demo')).runs.length, 2);
  assert.equal((await api('/ledgers')).ledgers[0].stepsSummary.done, 1);
  assert.equal((await api('/jobs/' + result.id)).status, 'done');
  assert.equal((await api('/jobs?full=1')).jobs.length, 2);
});

test('cancel active and queued jobs and drain an open SSE and a long poll on shutdown', async t => {
  const { server, request, api, close } = await start(t);
  const active = await api('/run', { prompt: 'hold', waitSec: 0 });
  const waiting = await api('/run', { prompt: 'next', waitSec: 0 });
  assert.equal((await api('/queue')).queuedCount, 1);
  for (const { id } of [waiting, active]) {
    assert.equal((await api('/jobs/' + id + '/cancel', {})).status, 'cancelled');
    assert.equal((await api('/jobs/' + id)).status, 'cancelled');
  }
  const stream = await request('/chat', { prompt: 'hold', stream: true });
  const arrived = once(server, 'request');
  const pending = api('/outbox?wait=55');
  await arrived;
  await close();
  assert.equal(server.listening, false);
  assert.equal((await pending).count, 0);
  assert.match(await stream.text(), /"status":"cancelled"/);
});

test('shutdown waits for an asynchronous adapter cancellation to be persisted', async t => {
  const { api, close, dataDir } = await start(t);
  const job = await api('/run', { backend: 'codex', prompt: 'hold', waitSec: 0, parallel: true });
  await close();
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'jobs', job.id + '.json')));
  assert.equal(stored.status, 'cancelled');
  assert.ok(stored.finishedAt);
});

test('distillation endpoint passes dry-run options and suppresses Codex additions', async t => {
  const calls = [];
  const { api } = await start(t, { runMemoryDistill: async options => {
    calls.push(options);
    return { ok: true, added: ['sample'] };
  } });
  const result = await api('/memory/distill', { dryRun: true, lookbackHours: 3 });
  assert.deepEqual(calls, [
    { dryRun: true, lookbackHours: 3, reason: 'api' },
    { dryRun: true, lookbackHours: 3, reason: 'api', codexOnly: true }
  ]);
  assert.deepEqual(result.codex, { ok: true, source: 'codex' });
});

test('dream endpoint requires auth, forwards options and handles invalid JSON, bad field types, or unavailable runner', async t => {
  const calls = [];
  const { api, request, token } = await start(t, {
    runMemoryDream: async options => {
      calls.push(options);
      return { ok: true, dryRun: options.dryRun, processed: 1 };
    }
  });
  await api('/memory/dream', { dryRun: true }, 401, {});
  const res = await api('/memory/dream', { dryRun: true, force: true, entity: 'Project' });
  assert.equal(res.ok, true);
  assert.deepEqual(calls, [{ dryRun: true, callApi: false, force: true, entity: 'Project' }]);
  const badAuth = await request('/memory/dream', undefined, { 'X-Token': 'x' }, 'POST');
  assert.equal(badAuth.status, 401);

  // Authenticated malformed JSON -> 400
  const badJson = await fetch('http://127.0.0.1:' + (await (async () => {
    const srv = await start(t, { runMemoryDream: async () => ({ ok: true }) });
    const r = await fetch('http://127.0.0.1:' + srv.server.address().port + '/memory/dream', {
      method: 'POST',
      headers: { 'X-Token': srv.token, 'Content-Type': 'application/json' },
      body: '{invalid'
    });
    assert.equal(r.status, 400);
    return srv.server.address().port;
  })()) + '/health');
  assert.equal(badJson.status, 200);

  // Non-boolean dryRun ("true") must be rejected with 400 rather than coerced to false
  await api('/memory/dream', { dryRun: 'true' }, 400, { 'X-Token': token });
  await api('/memory/dream', { force: 1 }, 400, { 'X-Token': token });

  const disabled = await start(t, { runMemoryDream: null });
  await disabled.api('/memory/dream', { dryRun: true }, 501);
});

test('job stream init event includes partialReply, planSteps, and focus snapshot fields', async t => {
  const { request, dataDir } = await start(t);
  const jobId = 'abcdef123456';
  fs.mkdirSync(path.join(dataDir, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'jobs', `${jobId}.json`), JSON.stringify({
    id: jobId,
    backend: 'agy',
    status: 'done',
    prompt: 'hello',
    reply: 'final answer',
    partialReply: 'halfway answer',
    planSteps: [{ title: 'Step 1', status: 'done' }],
    focus: 'Checking state',
    steps: [{ type: 'info', detail: 'ok' }],
    startedAt: new Date().toISOString()
  }));
  const res = await request(`/jobs/${jobId}/stream`);
  assert.equal(res.status, 200);
  const text = await res.text();
  const initMatch = text.match(/event: init\ndata: (.+)\n/);
  assert.ok(initMatch, 'expected init SSE event');
  const init = JSON.parse(initMatch[1]);
  assert.equal(init.partialReply, 'halfway answer');
  assert.equal(init.focus, 'Checking state');
  assert.deepEqual(init.planSteps, [{ title: 'Step 1', status: 'done' }]);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { settings, tempDir } = require('../helpers');
const { createConfig, loadDotEnv } = require('../../src/bridge/config');
const { authorized, safeTokenEqual } = require('../../src/bridge/auth');
const { readBody } = require('../../src/bridge/http');
const { createUploads } = require('../../src/bridge/uploads');
const { isValidJobId } = require('../../src/bridge/jobs');
const { isValidTaskKey } = require('../../src/bridge/ledgers');
const { parseUsageOutput, renderBar, formatTokensK } = require('../../src/bridge/quota');

test('configuration rejects absent, blank and placeholder tokens without exiting', () => {
  for (const BRIDGE_TOKEN of [undefined, '', ' ', ' example-token ', 'TOKEN', 'Replace-with-value', 'secret']) {
    assert.throws(() => createConfig({ BRIDGE_TOKEN }), /BRIDGE_TOKEN/);
  }
});

test('dotenv handles quotes, empty settings, comments and overrides without altering process.env', t => {
  const env = { ENV_FILE: path.join(tempDir(t), 'env'), BRIDGE_HOST: 'localhost', NODE_NAME: '' };
  fs.writeFileSync(env.ENV_FILE, '# comment\nNODE_NAME="sample name"\nBRIDGE_HOST=ignored\nnot valid=1\nBRIDGE_PORT=0');
  const before = process.env.NODE_NAME;
  loadDotEnv(env);
  assert.equal(env.BRIDGE_HOST, 'localhost');
  assert.equal(env.NODE_NAME, 'sample name');
  assert.equal(env.BRIDGE_PORT, '0');
  assert.equal(process.env.NODE_NAME, before);
});

test('config normalizes aliases, paths, numeric limits and child environment', t => {
  const secrets = ['DISTILL_API_KEY', 'OPENAI_API_KEY', 'SILICONFLOW_API_KEY'];
  const cfg = settings(t, {
    ...Object.fromEntries(secrets.map(key => [key, 'fixture'])),
    JOB_TIMEOUT_SEC: '6000', WARM_CHAT_IDLE_SEC: '1', MAX_QUEUE_LENGTH: '-2',
    AGENT_BACKEND: 'Claude', AGY_PATH: '/custom', BRIDGE_PORT: '0'
  });
  assert.equal(cfg.PORT, 0);
  assert.equal(cfg.DEFAULT_BACKEND, 'claude-code');
  assert.equal(cfg.DEFAULT_JOB_TIMEOUT_SEC, 3600);
  assert.equal(cfg.WARM_CHAT_IDLE_SEC, 60);
  assert.equal(cfg.MAX_QUEUE_LENGTH, 1);
  assert.equal(cfg.AGY_ENV.PATH, '/custom');
  assert.equal(cfg.AGY_ENV.MEMORY_FILE, path.join(cfg.DATA_DIR, 'memory.json'));
  assert.ok(fs.existsSync(cfg.LEDGER_CLI) && fs.existsSync(cfg.UI_HTML_PATH));
  for (const key of [...secrets, 'BRIDGE_TOKEN']) assert.equal(key in cfg.AGY_ENV, false);
});

test('auth compares tokens of varying length and restricts URL tokens to streams', () => {
  const value = 'test session';
  assert.equal(safeTokenEqual(value, value + ' '), false);
  assert.equal(safeTokenEqual('汉', '字'), false);
  const auth = (headers, route = '/jobs') => authorized({ headers }, new URL('http://localhost' + route + '?token=test+session'), value);
  assert.ok(auth({ authorization: 'bEaReR ' + value }));
  assert.ok(auth({ 'x-token': value }));
  assert.ok(!auth({ 'x-token': 'bad', authorization: 'Bearer ' + value }));
  assert.ok(!auth({}));
  assert.ok(auth({}, '/jobs/abc/stream'));
});

test('job IDs and task keys cannot escape storage directories', () => {
  for (const id of ['', '.', '..', 'a/b', '../a', 'x\\b', 'a\0b', 'x'.repeat(129)]) {
    assert.ok(!isValidJobId(id) && !isValidTaskKey(id));
  }
  assert.ok(isValidTaskKey('deploy.v1-a') && !isValidJobId('deploy.v1-a'));
  assert.ok(isValidJobId('a_123-B'));
  assert.ok(!isValidJobId('a'.repeat(65)));
});

test('upload paths reject sibling prefixes, directories and escaping symlinks', t => {
  const cfg = settings(t);
  const { resolveSafeUploadPath: resolve } = createUploads(cfg);
  const inside = path.join(cfg.UPLOADS_DIR, 'ok');
  const sibling = cfg.UPLOADS_DIR + '-other';
  fs.writeFileSync(inside, 'inside');
  fs.writeFileSync(sibling, 'outside');
  fs.symlinkSync(sibling, path.join(cfg.UPLOADS_DIR, 'link'));
  assert.equal(resolve('ok', true), inside);
  assert.equal(resolve('link', true), null);
  for (const item of [cfg.UPLOADS_DIR, sibling, inside + '.missing', null]) assert.equal(resolve(item), null);
});

test('HTTP body cap counts UTF-8 bytes across chunk boundaries', async () => {
  assert.equal(await readBody(Readable.from(['你', 'a']), 4), '你a');
  await assert.rejects(readBody(Readable.from(['你', '好']), 5), { statusCode: 413 });
});

test('quota parser handles unknown lines, time zones, zero and capped bars', () => {
  const usage = parseUsageOutput('noise\nGemini Models Five Hour Limit Remaining 0% 2025-05-01T18:00:00Z\nClaude and GPT models Weekly Limit Remaining 40% 2025-05-01T20:00:00Z');
  assert.equal(usage.gemini.fiveHour.pct, 0);
  assert.equal(usage.gemini.fiveHour.reset, '02:00');
  assert.equal(usage.claude.weekly.reset, '05-02');
  assert.equal(usage.claude.fiveHour, null);
  assert.equal(renderBar(135, 3), '▰▰▰');
  assert.equal(formatTokensK(1234567), '1.23M');
});

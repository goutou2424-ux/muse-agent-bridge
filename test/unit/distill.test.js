'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('../helpers');
const {
  runDistill, getConfig, containsSensitiveData, redactSensitiveData, cleanTranscriptPrompt,
  parseJsonPayload, formatOffsetDate, collectRecentChatTurns
} = require('../../src/distill');

function sample(t) {
  const env = { DATA_DIR: tempDir(t), DISTILL_API_KEY: 'fixture' };
  const cfg = getConfig(env);
  fs.mkdirSync(cfg.jobsDir);
  const entity = { type: 'entity', name: 'Project', observations: ['already stored'] };
  fs.writeFileSync(cfg.memoryFile, JSON.stringify(entity) + '\n');
  const save = (id, fields = {}) => fs.writeFileSync(path.join(cfg.jobsDir, id + '.json'), JSON.stringify({
    id, isChat: true, status: 'done', prompt: 'password=sample', reply: 'answer', ...fields
  }));
  save('one');
  return { env, cfg, save };
}

test('detectors are repeatable and redact key material, authorization, identifiers and codes', () => {
  const samples = [
    ['sk-' + 'x'.repeat(18), 'KEY'], ['ghp_' + 'x'.repeat(24), 'GH_TOKEN'],
    ['AKIA' + 'A'.repeat(16), 'AWS_KEY'], ['7'.repeat(17), 'NUMBER'],
    ['Bearer ' + 'a'.repeat(13), 'TOKEN'],
    [['-----BEGIN', 'PRIVATE KEY-----\nexample\n-----END', 'PRIVATE KEY-----'].join(' '), 'PRIVATE_KEY']
  ];
  for (const [value, kind] of samples) {
    assert.ok(containsSensitiveData(value) && containsSensitiveData(value));
    assert.ok(redactSensitiveData(value).includes('[REDACTED_' + kind + ']'));
  }
  for (const name of ['验证码', 'password', 'api_key', 'otp']) {
    assert.equal(redactSensitiveData(name + '=sample'), name + '=[REDACTED]');
  }
  assert.equal(redactSensitiveData('ordinary note'), 'ordinary note');
});

test('distiller strips transcript wrappers and handles timezone boundaries', () => {
  assert.equal(cleanTranscriptPrompt('extra<USER_REQUEST> actual </USER_REQUEST>'), 'actual');
  assert.equal(cleanTranscriptPrompt('note<ADDITIONAL_METADATA>internal</ADDITIONAL_METADATA>'), 'note');
  assert.equal(formatOffsetDate(Date.parse('2026-01-01T18:00:00Z'), 8), '2026-01-02');
  assert.throws(() => getConfig({ CODEX_DISTILL_SINCE: 'bad date' }), /timestamp/);
});

test('model payload parser distinguishes empty additions from invalid output', () => {
  assert.deepEqual(parseJsonPayload('prefix ```json\n{"additions":[]}\n``` suffix'), { valid: true, additions: [] });
  for (const raw of ['text', '{bad}', '{"additions":{}}']) assert.equal(parseJsonPayload(raw).valid, false);
});

test('chat collection skips unfinished, tracked, expired and previously processed jobs', t => {
  const { cfg, save } = sample(t);
  save('two', { status: 'running' });
  save('three', { task_key: 'task' });
  save('four', { finishedAt: '2000-01-01' });
  save('five', { isChat: false });
  assert.deepEqual(collectRecentChatTurns(cfg, {}).map(r => r.id), ['one']);
  assert.deepEqual(collectRecentChatTurns(cfg, { processedJobIds: ['one'] }), []);
});

test('local dry run never contacts an API or advances state, even on repeat', async t => {
  const { env, cfg } = sample(t);
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected fetch'); });
  const before = fs.readFileSync(cfg.memoryFile);
  for (let i = 0; i < 2; i++) {
    const result = await runDistill({ env, dryRun: true });
    assert.equal(result.turnsScanned, 1);
    assert.equal(result.addedCount, 0);
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(fs.readFileSync(cfg.memoryFile), before);
  assert.ok(!fs.existsSync(cfg.stateFile));
  assert.equal((await runDistill({ env, codexOnly: true })).reason, 'codex_disabled');
});

test('API preview filters secrets, duplicates and unknown entities, then real merge advances the cursor once', async t => {
  const { env, cfg } = sample(t);
  env.DISTILL_NOTIFY_BIN = path.join(env.DATA_DIR, 'absent');
  const content = 'New project architecture';
  const additions = [content, 'already stored', 'password=example'].map(text => ({ entityName: 'Project', content: text }));
  additions.push({ entityName: 'Unknown', content });
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.doesNotMatch(opts.body, /password=sample/);
    assert.match(opts.body, /REDACTED/);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ additions }) } }] });
  });
  const preview = await runDistill({ env, dryRun: true, callApi: true });
  assert.deepEqual(preview.added, [additions[0]]);
  assert.ok(!fs.existsSync(cfg.stateFile));
  assert.equal((await runDistill({ env })).addedCount, 1);
  assert.equal(JSON.parse(fs.readFileSync(cfg.memoryFile)).observations.at(-1), content);
  assert.equal((await runDistill({ env })).reason, 'no_new_turns');
});

test('invalid responses leave the state watermark untouched', async t => {
  const { env, cfg } = sample(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [] }));
  assert.equal((await runDistill({ env })).ok, false);
  assert.ok(!fs.existsSync(cfg.stateFile));
});

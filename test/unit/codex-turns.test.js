'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('../helpers');
const { collect, commit, loadCodexState, sensitive } = require('../../src/codex-turns');

function log(root, id, events, meta = {}) {
  const dir = path.join(root, '2026', '01', '01');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-' + id + '.jsonl');
  const header = { type: 'session_meta', payload: { source: 'cli', ...meta } };
  fs.writeFileSync(file, [header, ...events].map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n'));
  return file;
}

function turn(id, ts = Date.now(), prompt = 'question', reply = 'answer') {
  const event = (type, item) => ({ type: 'event_msg', timestamp: new Date(ts).toISOString(), payload: { type, turn_id: id, item } });
  const message = (type, text, phase) => event('item_completed', { type, phase, content: [{ type: 'Text', text }] });
  return [event('task_started'), message('UserMessage', prompt), message('AgentMessage', 'hidden', 'commentary'),
    message('AgentMessage', reply, 'final_answer'), event('task_complete')];
}

test('collect selects complete final answers, removes duplicates and sorts before limiting', async t => {
  const root = tempDir(t), now = Date.now() - 500;
  log(root, 'a', [...turn('later'), ...turn('early', now - 1000), ...turn('early', now - 1000), ...turn('future', now + 120000)], { source: 'vscode' });
  const turns = await collect({}, { root });
  assert.deepEqual(turns.map(r => r.id), ['early', 'later']);
  assert.equal(turns[0].reply, 'answer');
  assert.equal((await collect({}, { root, maxTurns: 1 }))[0].id, 'early');
  assert.equal((await collect({}, { root, sinceMs: now })).length, 1);
});

test('unsupported metadata, forked sessions, malformed lines and interrupted turns are skipped', async t => {
  const root = tempDir(t);
  log(root, 'fork', turn('fork'), { forked_from_id: 'parent' });
  log(root, 'external', turn('ext'), { source: 'agent' });
  const aborted = turn('abort');
  aborted.splice(-1, 0, { type: 'event_msg', payload: { type: 'turn_aborted' } });
  const mismatch = turn('mismatch');
  mismatch.at(-1).payload.turn_id = 'other';
  const invalid = turn('invalid');
  invalid.splice(-1, 0, '{bad');
  log(root, 'cli', [...aborted, ...mismatch, ...invalid, ...turn('safe'), ...turn('incomplete').slice(0, -1)]);
  assert.deepEqual((await collect({}, { root })).map(r => r.id), ['safe']);
});

test('sensitivity filters run before clipping text', async t => {
  for (const text of ['do not remember', '不要保存', '密码', 'otp', 'authorization', 'cookie', '# AGENTS.md']) assert.ok(sensitive(text));
  const root = tempDir(t);
  log(root, 'cli', [...turn('private', Date.now(), 'hello '.repeat(80) + 'password'),
    ...turn('long', Date.now(), 'hello '.repeat(80), 'response '.repeat(100))]);
  const rows = await collect({}, { root });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].prompt.length, 300);
  assert.equal(rows[0].reply.length, 450);
});

test('cursor permits late arrivals in the overlap, prunes expired IDs and never moves backwards', async t => {
  const root = tempDir(t), now = Date.now() - 500;
  const file = path.join(root, 'state.json');
  const initial = loadCodexState(file);
  assert.equal(initial.through, 0);
  commit(file, initial, [{ id: 'old', ts: now - 310000 }, { id: 'seen', ts: now }]);
  const state = loadCodexState(file);
  assert.deepEqual(state.ids, ['seen']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  log(root, 'a', [...turn('seen', now), ...turn('late', now - 20000), ...turn('old', now - 310000)]);
  const next = await collect(state, { root });
  assert.deepEqual(next.map(x => x.id), ['late']);
  commit(file, state, next);
  assert.equal(loadCodexState(file).through, now);
  assert.deepEqual(await collect(loadCodexState(file), { root }), []);
  fs.writeFileSync(file, 'null');
  assert.throws(() => loadCodexState(file), /Corrupt/);
});

test('missing roots return empty, symlinked roots and files are not followed', async t => {
  const root = tempDir(t);
  const link = path.join(root, 'link');
  assert.deepEqual(await collect({}, { root: link }), []);
  fs.symlinkSync(root, link);
  await assert.rejects(collect({}, { root: link }), /symlink/);
  const file = log(root, 'a', turn('a'));
  fs.renameSync(file, file + '.hidden');
  fs.symlinkSync(file + '.hidden', file);
  assert.deepEqual(await collect({}, { root }), []);
});

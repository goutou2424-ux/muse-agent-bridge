'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { settings } = require('../helpers');
const { createMemory } = require('../../src/bridge/memory');
const { createLedgers, createEmptyLedger } = require('../../src/bridge/ledgers');
const { createOutbox } = require('../../src/bridge/outbox');
const { createJobStore } = require('../../src/bridge/jobs');
const { createStreams } = require('../../src/bridge/streams');
const { createQueue } = require('../../src/bridge/queue');

test('memory merges into latest graph, deduplicates observations and directional relations', t => {
  const cfg = settings(t);
  const a = createMemory(cfg);
  const b = createMemory(cfg);
  a.observe('A', 'Project', ['alpha', 'alpha']);
  b.observe('B', 'Note', ['beta']);
  assert.deepEqual(a.observe('A', 'Note', ['alpha', 'new']), { added: ['new'], totalObservations: 2 });
  assert.ok(a.relate('A', 'B', 'uses'));
  assert.ok(!b.relate('A', 'B', 'uses'));
  assert.ok(b.relate('B', 'A', 'uses'));
  const graph = a.loadMemoryGraph();
  assert.equal(graph.relations.length, 2);
  assert.deepEqual(graph.entities[0], { name: 'A', entityType: 'Project', observations: ['alpha', 'new'] });
  assert.equal(graph.entities[1].name, 'B');
});

test('memory redacts before returning, persisting and deduplicating', t => {
  const cfg = settings(t);
  const memory = createMemory(cfg);
  const result = memory.observe('A', 'Note', ['password=example', 'password=another']);
  assert.deepEqual(result.added, ['password=[REDACTED]']);
  assert.doesNotMatch(fs.readFileSync(cfg.MEMORY_FILE, 'utf8'), /example|another/);
});

test('corrupt memory is never overwritten and the write lock is released', t => {
  const cfg = settings(t);
  fs.writeFileSync(cfg.MEMORY_FILE, '{broken');
  assert.throws(() => createMemory(cfg).observe('A', 'Note', ['x']), /Failed to load/);
  assert.ok(!fs.existsSync(cfg.MEMORY_FILE + '.lock'));
  assert.equal(fs.readFileSync(cfg.MEMORY_FILE, 'utf8'), '{broken');
});

test('outbox loads legacy IDs, retains 200 messages and persists across reload', t => {
  const cfg = settings(t);
  fs.writeFileSync(cfg.OUTBOX_FILE, JSON.stringify({ messages: [{ id: 4 }] }));
  const box = createOutbox(cfg);
  assert.throws(() => box.notify({}), /Missing/);
  const item = box.notify({ message: ' hello ', level: 'unknown' });
  assert.equal(item.id, 5);
  assert.equal(item.level, 'info');
  assert.equal(item.title, cfg.NOTIFY_DEFAULT_TITLE);
  for (let i = 0; i < 200; i++) box.notify({ title: String(i) });
  const reopened = createOutbox(cfg);
  assert.equal(reopened.sinceId(0).count, 200);
  assert.deepEqual(reopened.sinceId(205), { latest_id: 205, count: 0, messages: [] });
  assert.equal(reopened.sinceId(203).messages[0].title, '198');
});

test('ledger resume separates completed, failed and pending steps and retains artifacts', t => {
  const ledgers = createLedgers(settings(t));
  const ledger = createEmptyLedger('task.1', 'original');
  ledger.steps = { a: { status: 'done' }, b: { status: 'failed' }, c: { status: 'pending' } };
  ledger.artifacts = { log: 'task.log' };
  ledgers.saveLedger(ledger);
  assert.deepEqual(ledgers.loadLedger('task.1'), ledger);
  assert.equal(ledgers.listLedgers()[0].stepsSummary.done, 1);
  const prompt = ledgers.buildLedgerPrompt('continue', 'task.1', ledger, true, true);
  assert.match(prompt, /MUST SKIP.*"a"/);
  assert.match(prompt, /MUST VERIFY.*"b"/);
  assert.match(prompt, /PENDING.*"c"/);
  assert.match(prompt, /task.log/);
  assert.throws(() => ledgers.saveLedger(createEmptyLedger('../oops')), /Invalid/);
});

test('job store recovers interrupted jobs only and prunes oldest files', t => {
  const cfg = settings(t, { MAX_STORED_JOBS: '2' });
  const first = createJobStore(cfg);
  for (const [i, status] of ['running', 'queued', 'done'].entries()) {
    first.saveJob({ id: status, status, startedAt: new Date(i * 1000).toISOString() });
    fs.utimesSync(path.join(cfg.JOBS_DIR, status + '.json'), i + 1, i + 1);
  }
  const reopened = createJobStore(cfg);
  assert.equal(reopened.loadJob('queued').status, 'error');
  assert.match(reopened.loadJob('running').error, /restart/);
  assert.equal(reopened.listRecentJobs(1)[0].status, 'done');
  reopened.pruneOldJobs();
  assert.equal(fs.readdirSync(cfg.JOBS_DIR).length, 2);
});

function scheduler(t) {
  const config = settings(t, { MAX_QUEUE_LENGTH: '2', MAX_PARALLEL_JOBS: '1' });
  const store = createJobStore(config);
  const activeJobCancellers = new Map();
  const finish = new Map();
  const queue = createQueue({ config, store, streams: createStreams(), activeJobCancellers }, (entry, release) => {
    const { job, resolveDone } = entry;
    job.status = 'running';
    const settle = status => {
      job.status = status;
      activeJobCancellers.delete(job.id);
      release();
      resolveDone(job);
    };
    finish.set(job.id, () => settle('done'));
    activeJobCancellers.set(job.id, () => settle('cancelled'));
  });
  const submit = (id, parallel = false) => queue.submit({ job: { id, status: 'queued' } }, parallel);
  return { queue, submit, finish, store };
}

test('serial FIFO, capacity, queued cancellation, reindexing and release', async t => {
  const { queue, submit, finish, store } = scheduler(t);
  const a = submit('a'), b = submit('b'), c = submit('c');
  assert.equal(queue.snapshot().active.id, 'a');
  assert.throws(() => submit('d'), { statusCode: 429 });
  queue.cancelJobById('b');
  assert.equal((await b).status, 'cancelled');
  assert.equal(store.loadJob('c').queuePosition, 1);
  finish.get('a')();
  assert.equal((await a).status, 'done');
  assert.equal(queue.snapshot().active.id, 'c');
  queue.cancelJobById('c');
  assert.equal((await c).status, 'cancelled');
  assert.equal(queue.snapshot().active, null);
  assert.ok(queue.cancelJobById('a').alreadyFinished);
  assert.ok(!queue.cancelJobById('missing').found);
});

test('parallel capacity is independent, releases on completion and closes without dispatching waiters', async t => {
  const { queue, submit, finish } = scheduler(t);
  const active = submit('one'), waiting = submit('two');
  const parallel = submit('parallel', true);
  assert.throws(() => submit('extra', true), { statusCode: 429 });
  finish.get('parallel')();
  await parallel;
  const last = submit('last', true);
  queue.close();
  for (const done of [active, waiting, last]) assert.equal((await done).status, 'cancelled');
  assert.ok(!finish.has('two'));
  assert.throws(() => submit('new'), { statusCode: 503 });
});

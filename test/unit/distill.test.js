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

test('dual-provider fallback retries on 429/500 but never falls back on content_filter', async t => {
  const { env } = sample(t);
  env.DISTILL_API_BASE = 'https://primary.example/v1';
  env.DISTILL_MODEL = 'primary-model';
  env.DISTILL_FALLBACK_API_BASE = 'https://fallback.example/v1';
  env.DISTILL_FALLBACK_API_KEY = 'fb-key';
  env.DISTILL_FALLBACK_MODEL = 'fallback-model';
  env.DISTILL_NOTIFY_BIN = path.join(env.DATA_DIR, 'absent');

  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(String(url));
    if (String(url).startsWith('https://primary.example')) {
      return new Response('rate limit', { status: 429 });
    }
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ additions: [{ entityName: 'Project', content: 'Switched to fallback provider' }] }) } }]
    });
  });

  const okRes = await runDistill({ env, dryRun: true, callApi: true });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.fallbackUsed, true);
  assert.equal(okRes.addedCount, 1);
  assert.deepEqual(urls, [
    'https://primary.example/v1/chat/completions',
    'https://fallback.example/v1/chat/completions'
  ]);

  const filterUrls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    filterUrls.push(String(url));
    return new Response(JSON.stringify({ error: { code: 'content_filter', message: 'blocked' } }), { status: 429 });
  });
  await assert.rejects(() => runDistill({ env, dryRun: true, callApi: true }), /content_filter/);
  assert.deepEqual(filterUrls, ['https://primary.example/v1/chat/completions']);

  // HTTP 200 with error.code = content_filter and no choices must also NEVER trigger fallback
  const ok200FilterUrls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    ok200FilterUrls.push(String(url));
    return Response.json({ error: { code: 'content_filter', message: 'blocked' } });
  });
  await assert.rejects(() => runDistill({ env, dryRun: true, callApi: true }), /content_filter/);
  assert.deepEqual(ok200FilterUrls, ['https://primary.example/v1/chat/completions']);

  // Malformed JSON from primary triggers fallback and succeeds
  const badJsonUrls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    badJsonUrls.push(String(url));
    if (String(url).startsWith('https://primary.example')) {
      return Response.json({ choices: [{ message: { content: 'not json at all' } }] });
    }
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ additions: [{ entityName: 'Project', content: 'Recovered via fallback JSON' }] }) } }]
    });
  });
  const recovered = await runDistill({ env, dryRun: true, callApi: true });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.fallbackUsed, true);
  assert.equal(recovered.addedCount, 1);
  assert.deepEqual(badJsonUrls, [
    'https://primary.example/v1/chat/completions',
    'https://fallback.example/v1/chat/completions'
  ]);
});

test('opt-out turns are excluded before any outbound API request', async t => {
  const { env, save } = sample(t);
  save('one', { prompt: '请不要记录这次隐私讨论', reply: '好的，不写入记忆' });
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('should not contact API when all turns are opt-out');
  });
  const res = await runDistill({ env, dryRun: true, callApi: true });
  assert.equal(res.ok, true);
  assert.equal(res.reason, 'all_turns_sensitive');
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('two-stage verification approves grounded facts, rejects hallucinated numbers, and keeps state untouched on bad review JSON', async t => {
  const { env, cfg, save } = sample(t);
  env.DISTILL_VERIFY = 'true';
  env.DISTILL_NOTIFY_BIN = path.join(env.DATA_DIR, 'absent');
  save('one', {
    prompt: 'We upgraded Project to v2.4 on port 9090',
    reply: 'Confirmed: Project now runs v2.4 on port 9090.'
  });

  // First test malformed reviewer JSON -> ok: false and no state advance
  let badCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    badCalls++;
    if (badCalls === 1) {
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ additions: [{ entityName: 'Project', content: '2026-12-22: Project upgraded to v2.4 on port 9090' }] }) } }]
      });
    }
    return Response.json({ choices: [{ message: { content: 'not valid json' } }] });
  });
  const badRes = await runDistill({ env });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.reason, 'invalid_review');
  assert.ok(!fs.existsSync(cfg.stateFile));

  // Second test valid reviewer output with grounded vs hallucinated version
  let callCount = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    callCount++;
    if (callCount === 1) {
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              additions: [
                { entityName: 'Project', content: '2026-12-22: Project upgraded to v2.4 on port 9090' },
                { entityName: 'Project', content: '2026-12-22: Project upgraded to v9.9 on port 9090' },
                { entityName: 'Project', content: '2026-12-22: 5h额度剩余80%，已消费10次' }
              ]
            })
          }
        }]
      });
    }
    return Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            decisions: [
              { id: 1, verdict: 'done', turn: 1, quote: 'Project now runs v2.4 on port 9090' },
              { id: 2, verdict: 'done', turn: 1, quote: 'Project now runs v2.4 on port 9090' }
            ]
          })
        }
      }]
    });
  });

  const res = await runDistill({ env });
  assert.equal(res.ok, true);
  assert.equal(callCount, 2);
  assert.equal(res.addedCount, 1);
  assert.match(res.added[0].content, /v2\.4/);
  const stored = JSON.parse(fs.readFileSync(cfg.memoryFile, 'utf8'));
  assert.equal(stored.observations.length, 2);
});

test('two-stage verification rejects out-of-range decision IDs, inverted negation, user verdict quoting assistant, and partial number matches', async t => {
  const { env, cfg, save } = sample(t);
  env.DISTILL_VERIFY = 'true';
  env.DISTILL_NOTIFY_BIN = path.join(env.DATA_DIR, 'absent');
  save('one', {
    prompt: '我们目前没有启用自动部署，当前费用为 100 元，版本 v12.40，端口 8080',
    reply: '收到，助手补充：后续可考虑开启自动部署'
  });

  // 1) Out-of-range decision id [1, 99] must fail as INVALID_REVIEW
  let c1 = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    c1++;
    if (c1 === 1) {
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              additions: [
                { entityName: 'Project', content: '2026-12-22: 已启用自动部署' },
                { entityName: 'Project', content: '2026-12-22: 端口 8080 费用 10 元' }
              ]
            })
          }
        }]
      });
    }
    return Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            decisions: [
              { id: 1, verdict: 'done', turn: 1, quote: '没有启用自动部署' },
              { id: 99, verdict: 'done', turn: 1, quote: '端口 8080' }
            ]
          })
        }
      }]
    });
  });
  const invalidIdRes = await runDistill({ env });
  assert.equal(invalidIdRes.ok, false);
  assert.equal(invalidIdRes.reason, 'invalid_review');
  assert.ok(!fs.existsSync(cfg.stateFile));

  // 2) Inverted negation, assistant-only quote for verdict=user, and partial anchor (2.4 vs 12.40, 10元 vs 100元, port 9999) are all rejected
  let c2 = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    c2++;
    if (c2 === 1) {
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              additions: [
                { entityName: 'Project', content: '2026-12-22: 已启用自动部署' },
                { entityName: 'Project', content: '2026-12-22: 后续可考虑开启自动部署' },
                { entityName: 'Project', content: '2026-12-22: 版本 v2.4 费用 10 元' },
                { entityName: 'Project', content: '2026-12-22: 监听端口 9999' }
              ]
            })
          }
        }]
      });
    }
    return Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            decisions: [
              { id: 1, verdict: 'done', turn: 1, quote: '没有启用自动部署' },
              { id: 2, verdict: 'user', turn: 1, quote: '后续可考虑开启自动部署' },
              { id: 3, verdict: 'done', turn: 1, quote: '当前费用为 100 元，版本 v12.40' },
              { id: 4, verdict: 'done', turn: 1, quote: '端口 8080' }
            ]
          })
        }
      }]
    });
  });
  const strictRes = await runDistill({ env, dryRun: true, callApi: true });
  assert.equal(strictRes.ok, true);
  assert.equal(strictRes.addedCount, 0);
});

test('protected entities cannot be written to during distillation', async t => {
  const { env, cfg } = sample(t);
  env.MEMORY_PROTECTED_ENTITIES = 'Vault';
  env.DISTILL_NOTIFY_BIN = path.join(env.DATA_DIR, 'absent');
  fs.appendFileSync(cfg.memoryFile, JSON.stringify({ type: 'entity', name: 'Vault', observations: ['locked'] }) + '\n');

  t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{
      message: {
        content: JSON.stringify({
          additions: [
            { entityName: 'Vault', content: 'should be blocked' },
            { entityName: 'Project', content: 'allowed update' }
          ]
        })
      }
    }]
  }));

  const res = await runDistill({ env });
  assert.equal(res.ok, true);
  assert.equal(res.addedCount, 1);
  assert.equal(res.added[0].entityName, 'Project');
});

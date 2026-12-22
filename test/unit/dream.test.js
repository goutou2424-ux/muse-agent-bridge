'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('../helpers');
const { sha256 } = require('../../src/memory-privacy');
const {
  runDream,
  validateMergeFidelity,
  archiveBlockReason,
  validateEntityPlan,
  recoverPendingTransaction,
  parseArgs
} = require('../../src/dream');

test('validateMergeFidelity blocks invented or dropped technical anchors and allows superseded replacements', () => {
  const today = '2026-12-22';
  const orig = [
    '2026-12-10: Bridge runs on 10.0.0.5:8787 at /opt/app/bridge.js (v0.4.0).',
    '2026-12-15: Upgraded bridge to v0.5.0 and added lesson learned: never skip flock.'
  ];
  assert.equal(validateMergeFidelity(orig, '2026-12-15: Bridge runs on 10.0.0.5:8787 at /opt/app/bridge.js (v0.5.0); lesson: never skip flock.', today), null);
  assert.equal(validateMergeFidelity(orig, '2026-12-15: Bridge runs on 10.0.0.9:8787 at /opt/app/bridge.js (v0.5.0); lesson: never skip flock.', today), 'merge_invented_ip');
  assert.equal(validateMergeFidelity(orig, '2026-12-15: Bridge runs at /opt/app/bridge.js (v0.5.0); lesson: never skip flock.', today), 'merge_lost_ip');
  assert.equal(validateMergeFidelity(orig, '2026-12-15: Bridge runs on 10.0.0.5:8787 (v0.5.0); lesson: never skip flock.', today), 'merge_lost_path');
  assert.equal(validateMergeFidelity(orig, '2026-12-15: Bridge runs on 10.0.0.5:8787 at /opt/app/bridge.js (v0.4.0); lesson: never skip flock.', today), 'merge_lost_version');
  assert.equal(validateMergeFidelity(orig, '2026-12-15: Bridge runs on 10.0.0.5:8787 at /opt/app/bridge.js (v0.5.0).', today), 'merge_lost_lesson');

  const replaced = [
    '2026-12-10: Bridge service bound to 10.0.0.5:8787.',
    '2026-12-20: Bridge service migrated to 10.0.0.8:8789.'
  ];
  assert.equal(validateMergeFidelity(replaced, '2026-12-20: Bridge service migrated to 10.0.0.8:8789.', today), null);

  // Cross-service anchor replacement, IP prefix substring, and distinct DB subjects must NOT drop old IPs
  const crossService = [
    '2026-12-01: 生产数据库运行在 10.0.0.5:5432',
    '2026-12-21: 监控服务已迁移至 10.0.0.50:9090'
  ];
  assert.equal(validateMergeFidelity(crossService, '2026-12-21: 监控服务已迁移至 10.0.0.50:9090', today), 'merge_lost_ip');
  assert.equal(validateMergeFidelity(crossService, '2026-12-21: 生产数据库仍在 10.0.0.5:5432，监控服务已迁移至 10.0.0.50:9090', today), null);

  const distinctDb = [
    '2026-12-01: 订单数据库运行在 10.0.0.5，版本 v1.2.3',
    '2026-12-21: 库存数据库已迁移至 10.0.0.9，版本 v1.2.3'
  ];
  assert.equal(validateMergeFidelity(distinctDb, '2026-12-21: 库存数据库已迁移至 10.0.0.9，版本 v1.2.3', today), 'merge_lost_ip');

  const sharedPrefixCluster = [
    '2026-12-01: 华东生产集群：部署记录库运行在 10.0.0.5',
    '2026-12-21: 华东生产集群：部署配置库已迁移至 10.0.0.9'
  ];
  assert.equal(validateMergeFidelity(sharedPrefixCluster, '2026-12-21: 华东生产集群：部署配置库已迁移至 10.0.0.9', today), 'merge_lost_ip');

  // Co-occurrence of old + new IP where old IP is still running must NOT count as superseded
  const coOccurStillRunning = [
    '2026-12-01: 订单数据库运行在 10.0.0.5',
    '2026-12-21: 库存数据库已迁移至 10.0.0.9，订单数据库仍运行在 10.0.0.5'
  ];
  assert.equal(validateMergeFidelity(coOccurStillRunning, '2026-12-21: 库存数据库已迁移至 10.0.0.9', today), 'merge_lost_ip');

  // Cross-clause NFKC comma separation, English sentence period, negated migration, and "with" co-occurrence must NOT count as transition
  const crossClause = [
    '2026-12-01: 订单数据库运行在 10.0.0.5，库存数据库已迁移至 10.0.0.9',
    '2026-12-21: Compare 10.0.0.5 with 10.0.0.9 latency.'
  ];
  assert.equal(validateMergeFidelity(crossClause, '2026-12-21: 库存数据库已迁移至 10.0.0.9', today), 'merge_lost_ip');

  const englishSentences = [
    '2026-12-01: Order DB 10.0.0.5 is online. DB2 migrated to 10.0.0.9',
    '2026-12-21: DB2 upgraded to v1.0.0.'
  ];
  assert.equal(validateMergeFidelity(englishSentences, '2026-12-21: DB2 migrated to 10.0.0.9 (v1.0.0).', today), 'merge_lost_ip');

  const negatedMigration = [
    '2026-12-01: 订单数据库运行在 10.0.0.5',
    '2026-12-21: 订单数据库 10.0.0.5 尚未迁移至 10.0.0.9'
  ];
  assert.equal(validateMergeFidelity(negatedMigration, '2026-12-21: 订单数据库迁移目标为 10.0.0.9', today), 'merge_lost_ip');

  // Same-subject explicit keep-alive (both prefix and postfix forms) must veto dropping old IP
  const sameSubjectKeepAlive = [
    '2026-12-01: 订单数据库运行在 10.0.0.5',
    '2026-12-21: 订单数据库已迁移至新机房，10.0.0.5 仍在运行，库存数据库运行在 10.0.0.9'
  ];
  assert.equal(validateMergeFidelity(sameSubjectKeepAlive, '2026-12-21: 订单数据库已迁移至新机房，库存数据库运行在 10.0.0.9', today), 'merge_lost_ip');

  // Explicit directional old->new transition IS allowed
  const explicitDir = [
    '2026-12-01: 订单数据库运行在 10.0.0.5',
    '2026-12-21: 原 10.0.0.5 已迁移至 10.0.0.9'
  ];
  assert.equal(validateMergeFidelity(explicitDir, '2026-12-21: 订单数据库已迁移至 10.0.0.9', today), null);

  // Trailing punctuation on semver, /data/ & Windows paths, invented path, and unrelated replacement
  const extraPaths = [
    '2026-12-10: Data stored in /data/app/db.sqlite and C:\\srv\\app.conf at v1.2.3.',
    '2026-12-15: Updated UI theme color.'
  ];
  assert.equal(validateMergeFidelity(extraPaths, '2026-12-15: Data stored in /data/app/db.sqlite and C:\\srv\\app.conf at v1.2.3; updated UI theme.', today), null);
  assert.equal(validateMergeFidelity(extraPaths, '2026-12-15: Data stored in /data/app/db.sqlite and C:\\srv\\app.conf; updated UI theme.', today), 'merge_lost_version');
  assert.equal(validateMergeFidelity(extraPaths, '2026-12-15: Data stored in /data/app/db.sqlite and /data/invented/x.log at v1.2.3.', today), 'merge_invented_path');
  assert.equal(validateMergeFidelity(extraPaths, '2026-12-15: Data stored in C:\\srv\\app.conf at v1.2.3.', today), 'merge_lost_path');
});

test('archiveBlockReason enforces strict allowlist for archive operations', () => {
  const today = '2026-12-22';
  assert.equal(archiveBlockReason('2026-12-10: [deprecated] Legacy prototype', today), null);
  assert.equal(archiveBlockReason('2026-12-10: 每日签到已完成', today), null);
  assert.equal(archiveBlockReason('2026-12-22: 每日签到已完成', today), 'archive_not_eligible');
  assert.equal(archiveBlockReason('2026-12-10: Old config', today, { hasValidSuperseder: true }), null);
  assert.equal(archiveBlockReason('2026-12-10: Renew cert before 2027-01-15', today, { hasValidSuperseder: true }), 'archive_future_date');
  assert.equal(archiveBlockReason('2026-12-10: 踩坑：不要关闭文件锁', today, { hasValidSuperseder: true }), 'archive_lesson');
  assert.equal(archiveBlockReason('Base undated preference', today, { hasValidSuperseder: true }), 'archive_base_anchor');
});

test('validateEntityPlan enforces ratio guardrails and rejects pinned indices', () => {
  const obs = [
    '2026-12-01: password=secretvalue',
    '2026-12-02: [deprecated] Item 1',
    '2026-12-03: [deprecated] Item 2',
    '2026-12-04: Active note 3',
    '2026-12-05: Active note 4',
    '2026-12-06: Active note 5'
  ];
  const badPinned = validateEntityPlan(obs, { operations: [{ op: 'archive', idx: [0], reason: 'old' }] }, { today: '2026-12-22' });
  assert.equal(badPinned.ok, false);
  assert.equal(badPinned.invalidDetail, 'out_of_range_or_pinned_idx');

  const tooMany = validateEntityPlan(obs, { operations: [{ op: 'archive', idx: [1, 2], reason: 'deprecated' }] }, { today: '2026-12-22', maxArchiveRatio: 0.20 });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.skippedReason, 'ratio_guard_exceeded');
});

test('validateEntityPlan rejects unrelated, cross-service, IP-prefix, co-occurring, compound-noun, or self-archived supersededBy targets', () => {
  const obs = [
    '2026-12-01: 华东生产集群：部署记录库运行在 10.0.0.5:5432，版本 v1.2.3',
    '2026-12-05: 备份脚本每天凌晨执行',
    '2026-12-10: 日志保留 14 天',
    '2026-12-12: 监控服务已迁移至 10.0.0.50:9090',
    '2026-12-20: 华东生产集群：部署配置库已迁移至 10.0.0.9:5433，版本 v1.2.3',
    '2026-12-20: 库存数据库已迁移至 10.0.0.9，部署记录库仍运行在 10.0.0.5',
    '2026-12-21: 华东生产集群：部署记录库已迁移至 10.0.0.8:5434，版本 v1.2.3'
  ];
  // Path A: IP prefix substring (10.0.0.5 inside 10.0.0.50) across different services must NOT supersede
  const ipPrefixSup = validateEntityPlan(obs, {
    operations: [{ op: 'archive', idx: [0], supersededBy: 3, reason: 'migrated' }]
  }, { today: '2026-12-22' });
  assert.equal(ipPrefixSup.ok, true);
  assert.equal(ipPrefixSup.archived, 0);
  assert.equal(ipPrefixSup.droppedOps[0].detail, 'archive_not_eligible');

  // Path B: Compound noun containing verb ("部署记录库" vs "部署配置库") + shared prefix + shared semver must NOT supersede
  const compoundNounSup = validateEntityPlan(obs, {
    operations: [{ op: 'archive', idx: [0], supersededBy: 4, reason: 'migrated' }]
  }, { today: '2026-12-22' });
  assert.equal(compoundNounSup.ok, true);
  assert.equal(compoundNounSup.archived, 0);
  assert.equal(compoundNounSup.droppedOps[0].detail, 'archive_not_eligible');

  // Co-occurrence where old IP is explicitly still running must NOT supersede
  const coOccurSup = validateEntityPlan(obs, {
    operations: [{ op: 'archive', idx: [0], supersededBy: 5, reason: 'migrated' }]
  }, { today: '2026-12-22' });
  assert.equal(coOccurSup.ok, true);
  assert.equal(coOccurSup.archived, 0);
  assert.equal(coOccurSup.droppedOps[0].detail, 'archive_not_eligible');

  // Target being archived in the same plan cannot act as superseder
  const selfArchivedSup = validateEntityPlan(obs, {
    operations: [
      { op: 'archive', idx: [0], supersededBy: 6, reason: 'migrated' },
      { op: 'archive', idx: [6], reason: 'also archive' }
    ]
  }, { today: '2026-12-22', maxArchiveRatio: 0.5 });
  assert.equal(selfArchivedSup.archived, 0);

  // Same-subject explicit keep-alive (postfix) & negated migration must veto archiving
  const keepAliveObs = [
    '2026-12-01: 订单数据库运行在 10.0.0.5',
    '2026-12-05: 备份脚本每天凌晨执行',
    '2026-12-10: 日志保留 14 天',
    '2026-12-12: 监控告警接入 webhook',
    '2026-12-21: 订单数据库已迁移至新机房，10.0.0.5 仍在运行，库存数据库运行在 10.0.0.9',
    '2026-12-21: 订单数据库 10.0.0.5 尚未迁移至 10.0.0.9'
  ];
  const keepAliveRes = validateEntityPlan(keepAliveObs, {
    operations: [{ op: 'archive', idx: [0], supersededBy: 4, reason: 'migrated' }]
  }, { today: '2026-12-22' });
  assert.equal(keepAliveRes.ok, true);
  assert.equal(keepAliveRes.archived, 0);
  assert.equal(keepAliveRes.droppedOps[0].detail, 'archive_not_eligible');

  const negatedRes = validateEntityPlan(keepAliveObs, {
    operations: [{ op: 'archive', idx: [0], supersededBy: 5, reason: 'migrated' }]
  }, { today: '2026-12-22' });
  assert.equal(negatedRes.ok, true);
  assert.equal(negatedRes.archived, 0);
  assert.equal(negatedRes.droppedOps[0].detail, 'archive_not_eligible');

  // Genuine replacement of the exact same qualified subject ("华东生产集群：部署记录库") is allowed
  const genuine = validateEntityPlan(obs, {
    operations: [{ op: 'archive', idx: [0], supersededBy: 6, reason: 'migrated to new host' }]
  }, { today: '2026-12-22' });
  assert.equal(genuine.ok, true);
  assert.equal(genuine.archived, 1);
});

test('runDream excludes sensitive observations before outbound client and preserves unparseable archive lines', async (t) => {
  const dir = tempDir(t);
  const env = { DATA_DIR: dir };
  const memFile = path.join(dir, 'memory.json');
  const archiveFile = path.join(dir, 'memory-archive.jsonl');
  fs.writeFileSync(archiveFile, 'corrupt-historical-line-keep-me\n');
  fs.writeFileSync(memFile, JSON.stringify({
    type: 'entity',
    name: 'App',
    entityType: 'Project',
    observations: [
      '2026-12-01: password is mysecret123',
      '2026-12-02: Authorization: Basic dXNlcjpwYXNz',
      '2026-12-03: 请勿记录这段私人信息',
      '2026-12-04: [deprecated] Legacy toggle',
      '2026-12-05: Active service note 1',
      '2026-12-06: Active service note 2',
      '2026-12-07: Active service note 3',
      '2026-12-08: Active service note 4'
    ]
  }) + '\n');

  let seenTexts = [];
  const res = await runDream({
    env,
    today: '2026-12-22',
    notify: () => {},
    client: async (rows) => {
      seenTexts = rows.map((r) => r.text);
      return JSON.stringify({
        operations: [{ op: 'archive', idx: [3], reason: 'deprecated' }]
      });
    }
  });
  assert.equal(res.ok, true);
  assert.equal(seenTexts.length, 5);
  assert.ok(seenTexts.every((s) => !/mysecret123|dXNlcjpwYXNz|请勿记录/.test(s)));
  const archiveText = fs.readFileSync(archiveFile, 'utf8');
  assert.match(archiveText, /corrupt-historical-line-keep-me/);
  assert.match(archiveText, /Legacy toggle/);
});

test('runDream performs local dry-run, transactional commit with backup & archive, and unchanged skip', async (t) => {
  const dir = tempDir(t);
  const env = { DATA_DIR: dir, MEMORY_PROTECTED_ENTITIES: 'Vault' };
  const memFile = path.join(dir, 'memory.json');
  const entities = [
    {
      type: 'entity',
      name: 'Vault',
      entityType: 'Secret',
      observations: ['a', 'b', 'c', 'd', 'e']
    },
    {
      type: 'entity',
      name: 'Bridge_App',
      entityType: 'Project',
      observations: [
        '2026-12-01: [deprecated] Old staging flag',
        '2026-12-05: Deployed bridge v0.4.0 on port 8787.',
        '2026-12-10: Upgraded bridge to v0.5.0 on port 8787.',
        '2026-12-12: Added SSE stream resume.',
        '2026-12-15: Added mobile bottom sheet.',
        '2026-12-18: Verified 53 automated tests.'
      ]
    }
  ];
  fs.writeFileSync(memFile, entities.map((e) => JSON.stringify(e)).join('\n') + '\n');

  // Local dryRun makes zero client/API calls and does not touch files
  const dry = await runDream({ env, dryRun: true, today: '2026-12-22' });
  assert.equal(dry.ok, true);
  assert.equal(dry.entities.find((e) => e.entityName === 'Vault').skippedReason, 'protected');
  assert.equal(dry.entities.find((e) => e.entityName === 'Bridge_App').skippedReason, 'dry_run_local_preview');
  assert.ok(!fs.existsSync(path.join(dir, 'dream-state.json')));

  // Real transactional commit with mock client
  let calls = 0;
  const mockClient = async () => {
    calls++;
    return JSON.stringify({
      operations: [
        { op: 'archive', idx: [0], reason: 'explicitly deprecated' },
        { op: 'merge', idx: [1, 2], content: '2026-12-10: Upgraded bridge to v0.5.0 on port 8787.', reason: 'consolidate version history' }
      ]
    });
  };
  const res = await runDream({ env, client: mockClient, notify: () => {}, today: '2026-12-22' });
  assert.equal(res.ok, true);
  assert.equal(res.changedEntities, 1);
  assert.equal(res.archived, 1);
  assert.equal(res.merged, 2);
  assert.equal(res.before, 11);
  assert.equal(res.after, 9);
  assert.ok(fs.existsSync(path.join(dir, 'memory-archive.jsonl')));
  assert.ok(!fs.existsSync(path.join(dir, 'dream-pending.json')));
  assert.equal(fs.readdirSync(path.join(dir, 'memory-backups')).length, 1);

  // Second run skips unchanged entity without invoking client
  const res2 = await runDream({ env, client: mockClient, notify: () => {}, today: '2026-12-22' });
  assert.equal(calls, 1);
  assert.equal(res2.entities.find((e) => e.entityName === 'Bridge_App').skippedReason, 'unchanged');
});

test('recoverPendingTransaction handles uncommitted discard, post-rename recovery, and ambiguous halt', (t) => {
  const dir = tempDir(t);
  const files = {
    memory: path.join(dir, 'memory.json'),
    archive: path.join(dir, 'memory-archive.jsonl'),
    state: path.join(dir, 'dream-state.json'),
    pending: path.join(dir, 'dream-pending.json')
  };
  const beforeRaw = '{"type":"entity","name":"A","observations":["old"]}\n';
  const afterRaw = '{"type":"entity","name":"A","observations":["new"]}\n';
  const archiveLines = [JSON.stringify({ txId: 'tx-1', seq: 0, total: 1, entityName: 'A', observation: 'old' })];
  const writePending = () => fs.writeFileSync(files.pending, JSON.stringify({
    txId: 'tx-1',
    beforeHash: sha256(beforeRaw),
    afterHash: sha256(afterRaw),
    archiveCount: 1,
    archiveHash: sha256(archiveLines.join('\n')),
    archive: archiveLines,
    nextState: { lastDreamAt: '2026-12-22T00:00:00Z', entities: {} }
  }));

  // 1. Crash before rename -> discard pending
  fs.writeFileSync(files.memory, beforeRaw);
  writePending();
  const s1 = {};
  assert.equal(recoverPendingTransaction(files, s1).status, 'discarded');
  assert.ok(!fs.existsSync(files.pending));

  // 2. Crash after rename -> recover archive + state idempotently
  fs.writeFileSync(files.memory, afterRaw);
  writePending();
  const s2 = {};
  assert.equal(recoverPendingTransaction(files, s2).status, 'recovered');
  assert.ok(!fs.existsSync(files.pending));
  assert.match(fs.readFileSync(files.archive, 'utf8'), /tx-1/);
  assert.ok(fs.existsSync(files.state));

  // 3. External mutation -> ambiguous halt, keep pending file intact
  fs.writeFileSync(files.memory, '{"type":"entity","name":"A","observations":["mutated"]}\n');
  writePending();
  const s3 = { ok: true };
  assert.equal(recoverPendingTransaction(files, s3).status, 'ambiguous');
  assert.equal(s3.ok, false);
  assert.ok(fs.existsSync(files.pending));
});

test('parseArgs validates flags and ratios', () => {
  assert.deepEqual(parseArgs(['--dry-run', '--force', '--entity', 'Project']), {
    dryRun: true, force: true, entity: 'Project', maxArchiveRatio: 0.20, maxNetReductionRatio: 0.35
  });
  assert.throws(() => parseArgs(['--max-archive-ratio', '2']), /Invalid ratio/);
  assert.throws(() => parseArgs(['--unknown', '1']), /Unknown option/);
});

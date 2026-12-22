'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('../helpers');
const {
  parseProtectedEntities,
  isProtectedEntity,
  isOptOutTurn,
  pinReason,
  isPinnedObservation,
  isTransientUsage,
  isDailyRoutineLog,
  atomicWriteFile,
  withFileLock
} = require('../../src/memory-privacy');

test('protected entity matching is configurable, normalized, and empty by default', () => {
  assert.equal(isProtectedEntity('Project_A'), false);
  assert.equal(isProtectedEntity(''), true);
  const set = parseProtectedEntities('Secret_Vault, Personal_Keys');
  assert.equal(isProtectedEntity('Secret_Vault', set), true);
  assert.equal(isProtectedEntity('secret_vault', set), true);
  assert.equal(isProtectedEntity('Project_A', set), false);
});

test('pinReason protects credentials, emails, cards, opt-out phrases, while allowing ordinary tech notes', () => {
  assert.equal(pinReason('-----BEGIN RSA PRIVATE KEY----- abc'), 'private_key');
  assert.equal(pinReason('Use sk-1234567890abcdef for auth'), 'credential');
  assert.equal(pinReason('Authorization: Basic dXNlcjpwYXNz'), 'credential');
  assert.equal(pinReason('Contact admin@example.com for access'), 'email');
  assert.equal(pinReason('password=mysecretvalue'), 'sensitive_value');
  assert.equal(pinReason('password is abc123'), 'sensitive_value');
  assert.equal(pinReason('密码 abcdef'), 'sensitive_value');
  assert.equal(pinReason('Do not remember this private note'), 'opt_out');
  assert.equal(pinReason('请勿记录这段私人信息'), 'opt_out');
  assert.equal(pinReason('2026-12-22: Upgraded bridge to v0.6.0 on port 8787.'), null);
  assert.equal(isPinnedObservation('2026-12-22: Upgraded bridge to v0.6.0 on port 8787.'), false);
  assert.equal(isOptOutTurn('Please do not save this secret'), true);
  assert.equal(isOptOutTurn('请不要记录这条临时对话'), true);
  assert.equal(isOptOutTurn('请勿记录这段私人信息'), true);
  assert.equal(isOptOutTurn('Normal engineering question'), false);
});

test('transient usage and daily routine filters ignore ephemeral telemetry while keeping durable changes', () => {
  assert.equal(isTransientUsage('2026-12-22: Codex 5h remaining 82%'), true);
  assert.equal(isTransientUsage('2026-12-22: 今日剩余配额 66%'), true);
  assert.equal(isTransientUsage('2026-12-22: 本周额度剩余 45%'), true);
  assert.equal(isTransientUsage('2026-12-22: 本周完成数据库迁移，性能提升 30%'), false);
  assert.equal(isTransientUsage('2026-12-22: Upgraded quota parser to v0.6.0'), false);
  assert.equal(isDailyRoutineLog('2026-12-22: 每日签到已完成'), true);
  assert.equal(isDailyRoutineLog('2026-12-22: 修复了每日签到脚本的超时重试问题'), false);
});

test('atomicWriteFile writes 0600 private files with rename hook and withFileLock serializes access', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'state.json');
  let renamed = false;
  withFileLock(file, () => {
    atomicWriteFile(file, '{"ok":true}\n', null, { onRenamed: () => { renamed = true; } });
  });
  assert.equal(renamed, true);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"ok":true}\n');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

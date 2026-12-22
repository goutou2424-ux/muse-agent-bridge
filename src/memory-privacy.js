'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const FLOCK_BIN = process.platform === 'linux' && fs.existsSync('/usr/bin/flock') ? '/usr/bin/flock' : null;

const SENSITIVE_KEY = /(?:api[_-]?key|x-token|access[_-]?token|refresh[_-]?token|token|secret|password|passphrase|passwd|pwd|otp|\bpin|私钥|密码|口令|密钥|密匙|密文|验证码|动态码|校验码|安全码|登录码|短信码|恢复码|助记词|令牌|访问凭证|授权码|临时码|暗号)/i;
const SAFE_PLACEHOLDER_VALUE = /^(?:无|空|null|none|empty|未设置|未配置|未填写|未启用|免key|已脱敏|已隐藏|已移除|已删除|已清空|参数|不填|待填|\[redacted(?:_[a-z0-9_]+)?\]|\[(?:标识|邮箱|链接|数字|地址|脱敏|隐去|masked|removed)\])$/i;
const ASSIGNMENT = new RegExp(SENSITIVE_KEY.source + String.raw`["']?(?:\s*[:：=是为]\s*|\s+is\s+)["']?([^\s"']{3,})`, 'gi');
const SPACED_CODE = new RegExp(SENSITIVE_KEY.source + String.raw`\s+([^\s"'.,;，。；]{3,})`, 'gi');
const COMPACT_CODE = /(?:验证码|动态码|校验码|安全码|登录码|短信码|otp|pin|口令|密码)\s*(\d{4,10})\b/i;
const OPT_OUT_RE = /\[LOCAL_REVIEW_NO_MEMORY\]|(?:请勿|切勿|勿|不(?:要|用|许|可|想|得)|别|禁止|无需)\s*(?:再|被|自动|把.{0,16}?)?\s*(?:记录|记住|蒸馏|保存|写入|存入|记入)|(?:do not|don['’]t)\s+(?:save|remember|record|distill|store)/i;
const SAFE_NOUN_WORDS = /^(?:config|secret|format|string|number|object|manual|change|update|rotate|policy|helper|system|length|status|verify|enable|disable|always|prompt|script|header|field|value|check|guard|rules|layer|store|token|missing|invalid|required|optional|default|setting|settings|manager|handler|service|expired|refreshed|removed|deleted|cleared|masked|redacted|protected|encrypted)$/i;

function normalizeKey(str) {
  return String(str || '').normalize('NFKC').replace(/\p{Cf}/gu, '').trim();
}

function parseProtectedEntities(raw) {
  const out = new Set();
  if (!raw) return out;
  const items = raw instanceof Set || Array.isArray(raw)
    ? Array.from(raw)
    : String(raw).split(',');
  for (const item of items) {
    const n = normalizeKey(item);
    if (n) out.add(n.toLowerCase());
  }
  return out;
}

function isProtectedEntity(name, protectedEntities) {
  if (typeof name !== 'string') return true;
  const normalized = normalizeKey(name);
  if (!normalized) return true;
  const set = protectedEntities instanceof Set ? protectedEntities : parseProtectedEntities(protectedEntities);
  if (set.size === 0) return false;
  return set.has(normalized) || set.has(normalized.toLowerCase());
}

function isOptOutTurn(text) {
  if (typeof text !== 'string' || !text) return false;
  const s = text.normalize('NFKC').replace(/\p{Cf}/gu, '');
  return OPT_OUT_RE.test(s);
}

function hasCardNumber(s) {
  // Exclude timestamped backup names and uploaded media filenames only.
  const plain = s
    .replace(/(?<![\w-])[A-Za-z_][\w-]*-20\d{6}-\d{6}\b/g, '')
    .replace(/\b\d{13}-[\w-]+\.(?:mp3|wav|m4a|mp4)\b/gi, '');
  return /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/.test(plain);
}

// Evaluate distilled observations without blocking ordinary technical notes.
function pinReason(text) {
  if (typeof text !== 'string') return 'invalid';
  const s = normalizeKey(text);
  if (/-----BEGIN (?:[\w-]+ )*PRIVATE KEY-----/i.test(s)) return 'private_key';
  if (/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]+|AKIA[0-9A-Z]{16}|AIza[\w-]{20,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|:\/\/[^/\s@]+:[^/\s@]+@|\bbearer\s+\S{8,}|\bbasic\s+[A-Za-z0-9+/=]{6,}/i.test(s)) return 'credential';
  if (s.includes('@') && /[\w.%+-]+@[\w.-]+\.[a-z]{2,}/i.test(s)) return 'email';
  if (/暗号(?:\s*[:是为]|\s+\S)/.test(s)) return 'passcode';
  if (/^(?:私钥|验证码)$/.test(s) || COMPACT_CODE.test(s)) return 'sensitive_value';
  for (const [, val] of s.matchAll(ASSIGNMENT)) {
    const cleaned = val.replace(/[.,;，。；）)》】]+$/, '');
    if (cleaned.length >= 3 && !SAFE_PLACEHOLDER_VALUE.test(cleaned)) {
      return 'sensitive_value';
    }
  }
  for (const [, rawCode] of s.matchAll(SPACED_CODE)) {
    const code = rawCode.replace(/[.,;，。；）)》】]+$/, '');
    if (!code || SAFE_PLACEHOLDER_VALUE.test(code)) continue;
    if (
      (code.length >= 3 && /^\d+$/.test(code)) ||
      (code.length >= 4 && /[\d!@#$%^&*+=_\-:]|^[A-Z]+$/.test(code)) ||
      (code.length >= 6 && /^[A-Za-z]+$/.test(code) && !SAFE_NOUN_WORDS.test(code))
    ) {
      return 'sensitive_value';
    }
  }
  if (hasCardNumber(s)) return 'card_pattern';
  if (/(?<![\w+\/-])(?:[a-f\d]{32,}|[\w+]{40,}={0,2})(?![\w+\/-]|\.[a-z\d]{1,10}\b)/i.test(s)) return 'long_token';
  if (OPT_OUT_RE.test(s)) return 'opt_out';
  return null;
}

function isPinnedObservation(text) {
  return pinReason(text) !== null;
}

// Ephemeral quota/telemetry snapshots should not pollute durable memory.
function isTransientUsage(text) {
  const s = String(text || '');
  if (!s) return false;
  if (/(?:上限|限制|配额规则|策略|改为|升级|重构|架构|方案|修复|部署|性能|迁移|refactor|architect|upgrade|migrated|policy|limit\s+rule)/i.test(s)) {
    return false;
  }
  if (/(?:剩余配额|剩余额度|额度剩余|配额剩余|remaining\s+quota|quota\s+remaining|5\s*小时.{0,12}(?:配额|额度|剩余|已用)?.*?\d{1,3}%|本周.{0,12}(?:配额|额度|用量|剩余|已用|消耗|limit|usage|quota).*?\d{1,3}%|5h\s+remaining.*?\d{1,3}%)/i.test(s)) {
    return true;
  }
  if (/(?:当前|今日|本日|目前).{0,16}(?:剩余|已用|可用).{0,12}\d+(?:\.\d+)?\s*(?:%|次|条|tokens?|K|M|GB|MB)/i.test(s)) {
    return true;
  }
  return false;
}

// Routine daily check-in/heartbeat logs with no durable architectural or preference change.
function isDailyRoutineLog(text) {
  const s = String(text || '');
  if (!s) return false;
  if (/(?:升级|修复|重构|配置|规则|架构|策略|改为|新增|踩坑|教训|迁移|上线|发布|fix|refactor|config|deploy|release)/i.test(s)) {
    return false;
  }
  return /(?:每日签到|今日签到|已完成今日|完成今日打卡|日常任务已完成|例行巡检正常|巡检无异常|心跳正常|签到成功|daily\s+check-?in\s+(?:done|complete)|routine\s+heartbeat\s+ok)/i.test(s);
}

function formatOffsetIso(ms = Date.now(), tzOffsetHours = 8) {
  const off = Number.isFinite(Number(tzOffsetHours)) ? Number(tzOffsetHours) : 8;
  return new Date(ms + off * 3600 * 1000).toISOString();
}

function formatOffsetDate(ms = Date.now(), tzOffsetHours = 8) {
  return formatOffsetIso(ms, tzOffsetHours).slice(0, 10);
}

function formatOffsetReadable(ms = Date.now(), tzOffsetHours = 8) {
  const off = Number.isFinite(Number(tzOffsetHours)) ? Number(tzOffsetHours) : 8;
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const hh = String(Math.floor(abs)).padStart(2, '0');
  const mm = String(Math.round((abs - Math.floor(abs)) * 60)).padStart(2, '0');
  return `${formatOffsetIso(ms, off).slice(0, 19).replace('T', ' ')}${sign}${hh}:${mm}`;
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function openPrivate(file, flags) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const fd = fs.openSync(file, flags | noFollow | fs.constants.O_CREAT, 0o600);
  try {
    try { fs.fchmodSync(fd, 0o600); } catch {}
    return fd;
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

function syncDirectory(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if (err && (err.code === 'EINVAL' || err.code === 'EPERM' || err.code === 'EISDIR' || err.code === 'EBADF')) {
      return;
    }
    throw err;
  }
}

function writePrivate(file, data) {
  const fd = openPrivate(file, fs.constants.O_WRONLY | fs.constants.O_EXCL);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function atomicWriteFile(file, data, beforeRename, hooks) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writePrivate(tmp, data);
    beforeRename?.();
    fs.renameSync(tmp, file);
    hooks?.onRenamed?.();
    syncDirectory(path.dirname(file));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

// Acquire a non-blocking exclusive flock on lockPath. Never unlinks the .flock inode.
function acquireFlock(lockPath) {
  if (!FLOCK_BIN) return null;
  const fd = openPrivate(lockPath, fs.constants.O_RDWR);
  try {
    const result = spawnSync(FLOCK_BIN, ['-n', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd]
    });
    if (result.status === 0) return fd;
    if (result.status !== 1) throw result.error || new Error(`Cannot acquire flock: ${lockPath}`);
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
  fs.closeSync(fd);
  return null;
}

function parseLockMeta(raw) {
  const trimmed = String(raw || '').trim();
  const [pidPart] = trimmed.split(':');
  const pid = Number(pidPart);
  return {
    raw: trimmed,
    pid: Number.isInteger(pid) && pid > 0 ? pid : null
  };
}

function releaseOwnedLockFile(lockPath, expectedOwner) {
  try {
    const current = fs.readFileSync(lockPath, 'utf8').trim();
    if (current === expectedOwner) {
      fs.unlinkSync(lockPath);
    }
  } catch {}
}

function tryCleanStaleLockFile(lockPath, staleMs) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const st = fs.statSync(lockPath);
    const meta = parseLockMeta(raw);
    // Never steal a lock owned by a live PID regardless of age
    if (meta.pid !== null) {
      if (isPidAlive(meta.pid)) return false;
      // Dead PID: verify content did not change before removing
      if (fs.readFileSync(lockPath, 'utf8').trim() === meta.raw) {
        fs.unlinkSync(lockPath);
        return true;
      }
      return false;
    }
    // Corrupt/empty lock file: clean only after staleMs
    if (Date.now() - st.mtimeMs > staleMs) {
      fs.unlinkSync(lockPath);
      return true;
    }
  } catch {}
  return false;
}

// Non-blocking single-instance lock returning a release function or null if busy.
function tryAcquireInstanceLock(lockPath, staleMs = 300000) {
  const resolved = path.resolve(lockPath);
  if (FLOCK_BIN) {
    const fd = acquireFlock(resolved);
    if (fd === null) return null;
    return () => {
      try { fs.closeSync(fd); } catch {}
    };
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const owner = `${process.pid}:${randomUUID()}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(resolved, 'wx', 0o600);
      fs.writeFileSync(fd, `${owner}\n`, 'utf8');
      fs.closeSync(fd);
      return () => releaseOwnedLockFile(resolved, owner);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (tryCleanStaleLockFile(resolved, staleMs)) continue;
      return null;
    }
  }
  return null;
}

// Unified exclusive blocking lock keyed on normalized targetPath.
function withFileLock(targetPath, fn, timeoutMs = 5000) {
  const resolved = path.resolve(targetPath);
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const sleepArr = new Int32Array(new SharedArrayBuffer(4));

  if (FLOCK_BIN) {
    const lockPath = `${resolved}.flock`;
    let fd = null;
    while (fd === null) {
      fd = acquireFlock(lockPath);
      if (fd !== null) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out acquiring file lock: ${lockPath}`);
      }
      Atomics.wait(sleepArr, 0, 0, Math.min(25, remaining));
    }
    try {
      return fn();
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  }

  // Fallback O_EXCL lock with PID liveness & ownership check for non-Linux platforms
  const lockPath = `${resolved}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const owner = `${process.pid}:${randomUUID()}`;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, `${owner}\n`, 'utf8');
      fs.closeSync(fd);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (tryCleanStaleLockFile(lockPath, 30000)) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out acquiring file lock: ${lockPath}`);
      }
      Atomics.wait(sleepArr, 0, 0, Math.min(25, remaining));
    }
  }
  try {
    return fn();
  } finally {
    releaseOwnedLockFile(lockPath, owner);
  }
}

module.exports = {
  normalizeKey,
  parseProtectedEntities,
  isProtectedEntity,
  isOptOutTurn,
  pinReason,
  isPinnedObservation,
  isTransientUsage,
  isDailyRoutineLog,
  formatOffsetIso,
  formatOffsetDate,
  formatOffsetReadable,
  sha256,
  openPrivate,
  syncDirectory,
  writePrivate,
  atomicWriteFile,
  acquireFlock,
  tryAcquireInstanceLock,
  withFileLock
};

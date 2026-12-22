'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const MAX_LINE_BYTES = 1024 * 1024; // 1 MiB per JSONL line guard
const MAX_CANDIDATE_TURNS = 2000;
const OVERLAP_MS = 300000; // 5 minutes

function expandHome(rawPath) {
  const s = String(rawPath || '').trim();
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

function sensitive(s) {
  const normalized = String(s || '').normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '');
  return /(?:\[LOCAL_REVIEW_NO_MEMORY\]|-----BEGIN|-----END|PRIVATE KEY|密码|口令|验证码|动态码|校验码|安全码|私钥|银行卡|卡号|密钥|身份证|(?:不(?:要|用|许|可|想)|别|禁止|无需)\s*(?:再|被|自动|把.{0,16}?)?\s*(?:记录|记住|蒸馏|保存|写入|存入|记入)|do\s+not\s+(?:save|record|remember|distill|store)|don['’]t\s+(?:save|record|remember|distill|store)|password|passphrase|passwd|\botp\b|one.time\s+(?:code|password)|verification\s+code|登录码|短信码|恢复码|助记词|\bcvv\b|\bcvc\b|\bpin\s*[:=：]\s*\S|authorization|cookie|bearer\s|api[ _-]?key|(?:token|secret|key)\s*(?:is|[:=：])\s*\S|[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:sk-|gh[pousr]_|github_pat_|AKIA|AIza|AQ\.)[\w.-]{6,}|(?:\d[ -]?){13,19}|\b(?!20[0-9]{2}-[01][0-9]-[0-3][0-9])\d{4,8}\b|[a-z0-9_+/=-]{32,}|<environment_context>|<INSTRUCTIONS>|# AGENTS\.md)/i.test(normalized);
}

function formatOffsetTime(tsMs, tzOffsetHours = 8) {
  const d = new Date(tsMs + tzOffsetHours * 3600 * 1000);
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

function isInsideRoot(realRoot, realTarget) {
  return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
}

async function* walkSessionLogs(dir, realRoot, level = 0) {
  let dirStat;
  try {
    dirStat = await fs.promises.lstat(dir);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return;
    throw err;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;

  let realDir;
  try {
    realDir = await fs.promises.realpath(dir);
  } catch {
    return;
  }
  if (!isInsideRoot(realRoot, realDir)) return;

  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return;
    throw err;
  }

  for (const e of entries) {
    if (e.isSymbolicLink && e.isSymbolicLink()) continue;
    const file = path.join(dir, e.name);
    if (level < 3 && e.isDirectory() && (level ? /^\d{2}$/ : /^\d{4}$/).test(e.name)) {
      yield* walkSessionLogs(file, realRoot, level + 1);
    }
    if (level === 3 && e.isFile() && /^rollout-.*\.jsonl$/.test(e.name)) {
      yield file;
    }
  }
}

async function collect(state, options = {}) {
  const rawRoot = options.root ? expandHome(options.root) : path.join(os.homedir(), '.codex', 'sessions');
  const root = path.resolve(rawRoot);

  let rootStat;
  try {
    rootStat = await fs.promises.lstat(root);
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Codex sessions root must be a real directory (symlinks rejected)');
  }
  const realRoot = await fs.promises.realpath(root);

  const sinceMs = Number.isFinite(options.sinceMs) ? options.sinceMs : 0;
  const lookbackHours = Math.max(1, Number(options.lookbackHours) || 24);
  const lookbackCutoff = Date.now() - lookbackHours * 3600 * 1000;
  const maxTurns = Math.max(1, Number(options.maxTurns) || 40);
  const tzOffsetHours = Number.isFinite(options.tzOffsetHours) ? options.tzOffsetHours : 8;
  const cutoff = Math.max(sinceMs, lookbackCutoff, (state.through || 0) - OVERLAP_MS);

  const seen = new Set(state.ids || []);
  const turns = [];
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);

  for await (const file of walkSessionLogs(root, realRoot)) {
    let st;
    try {
      st = await fs.promises.lstat(file);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile() || st.mtimeMs < cutoff) continue;

    let realFile;
    try {
      realFile = await fs.promises.realpath(file);
    } catch {
      continue;
    }
    if (!isInsideRoot(realRoot, realFile)) continue;

    let stream;
    try {
      stream = fs.createReadStream(realFile, { flags: openFlags });
    } catch {
      continue;
    }
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let first = true;
    let turn = null;
    try {
      for await (const line of lines) {
        if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
          turn = null;
          continue;
        }
        let r;
        try {
          r = JSON.parse(line);
        } catch {
          if (first) break;
          turn = null;
          continue;
        }
        const p = r?.payload || {};
        if (first) {
          first = false;
          if (r.type !== 'session_meta' || !['vscode', 'cli'].includes(p.source) || p.forked_from_id) break;
          continue;
        }
        if (r.type !== 'event_msg') continue;
        if (p.type === 'task_started') {
          turn = { id: p.turn_id, user: [], reply: '' };
          continue;
        }
        if (!turn) continue;
        if (p.type === 'turn_aborted') {
          turn = null;
          continue;
        }
        if (p.type === 'item_completed') {
          const item = p.item || {};
          if (item.type !== 'UserMessage' && !(item.type === 'AgentMessage' && item.phase === 'final_answer')) continue;
          const text = (item.content || [])
            .filter(c => ['Text', 'text'].includes(c.type) && typeof c.text === 'string')
            .map(c => c.text)
            .join('\n')
            .trim();
          if (item.type === 'UserMessage') turn.user.push(text);
          else turn.reply = text;
        }
        if (p.type !== 'task_complete') continue;
        const { id, user, reply } = turn;
        turn = null;
        const ts = Date.parse(r.timestamp);
        const prompt = user.join('\n').trim();
        if (!id || id !== p.turn_id || seen.has(id) || !Number.isFinite(ts) || ts < cutoff || ts > Date.now() + 60000 || !prompt || !reply) {
          continue;
        }
        seen.add(id);
        if (sensitive(`${prompt}\n${reply}`)) continue;
        turns.push({
          id,
          ts,
          source: 'codex',
          localTime: formatOffsetTime(ts, tzOffsetHours),
          prompt: prompt.slice(0, 300),
          reply: reply.slice(0, 450)
        });
        if (turns.length >= MAX_CANDIDATE_TURNS) break;
      }
    } catch {
      // Skip unreadable/symlink-rejected files safely
    } finally {
      lines.close();
      stream.destroy();
    }
    if (turns.length >= MAX_CANDIDATE_TURNS) break;
  }
  return turns.sort((a, b) => a.ts - b.ts).slice(0, maxTurns);
}

function loadCodexState(filename) {
  if (!fs.existsSync(filename)) {
    return { through: 0, ids: [], idTs: {}, lastBatch: 0 };
  }
  const raw = fs.readFileSync(filename, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Corrupt Codex distillation state file');
  }
  return {
    through: Number(parsed.through) || 0,
    ids: Array.isArray(parsed.ids) ? parsed.ids : [],
    idTs: parsed.idTs && typeof parsed.idTs === 'object' ? parsed.idTs : {},
    lastBatch: Number(parsed.lastBatch) || 0
  };
}

function commit(filename, state, turns) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const through = Math.max(state.through || 0, ...turns.map(t => t.ts));
  const windowFloor = through - OVERLAP_MS;
  const idTs = { ...(state.idTs || {}) };
  for (const t of turns) {
    idTs[t.id] = t.ts;
  }
  // Keep all IDs inside the overlap window; only prune expired IDs older than windowFloor
  const mergedIds = [...new Set([...(state.ids || []), ...turns.map(t => t.id)])];
  const ids = mergedIds.filter(id => {
    const ts = idTs[id];
    return ts === undefined || ts >= windowFloor;
  });
  for (const id of Object.keys(idTs)) {
    if (idTs[id] < windowFloor) delete idTs[id];
  }
  const rand = crypto.randomBytes(8).toString('hex');
  const tmp = `${filename}.${process.pid}.${rand}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ through, ids, idTs, lastBatch: turns.length }) + '\n', {
    flag: 'wx',
    mode: 0o600
  });
  fs.renameSync(tmp, filename);
}

module.exports = { collect, loadCodexState, commit, sensitive, expandHome };

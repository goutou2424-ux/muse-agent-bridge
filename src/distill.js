#!/usr/bin/env node
'use strict';

const {
  parseProtectedEntities,
  isProtectedEntity,
  isOptOutTurn,
  isPinnedObservation,
  isTransientUsage,
  isDailyRoutineLog,
  sha256,
  atomicWriteFile,
  tryAcquireInstanceLock,
  withFileLock
} = require('./memory-privacy');
const { containsSensitiveData, redactSensitiveData } = require('./bridge/redaction');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const codexTurns = require('./codex-turns');

const ROOT_DIR = path.resolve(__dirname, '..');
const ENV_FILE = path.resolve(process.env.ENV_FILE || path.join(ROOT_DIR, '.env'));

function parseDotEnv(filePath) {
  const env = {};
  if (!fs.existsSync(filePath)) return env;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m) {
      env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
  return env;
}

function getConfig(env = process.env) {
  const fileEnv = env === process.env ? parseDotEnv(ENV_FILE) : {};
  const pick = (key, fallback = '') => {
    if (env[key] !== undefined && env[key] !== '') return env[key];
    if (fileEnv[key] !== undefined && fileEnv[key] !== '') return fileEnv[key];
    return fallback;
  };

  const dataDir = path.resolve(pick('DATA_DIR', path.join(ROOT_DIR, 'data')));
  const tzOffsetHours = Number(pick('DISTILL_TZ_OFFSET_HOURS', '8'));
  const rawTranscriptDirs = pick('TRANSCRIPT_DIRS', '');
  const transcriptDirs = rawTranscriptDirs
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(d => path.resolve(d));
  const sinceRaw = pick('DISTILL_TRANSCRIPT_SINCE', '');
  const transcriptSinceMs = sinceRaw ? (Date.parse(sinceRaw) || 0) : 0;
  const codexSinceRaw = pick('CODEX_DISTILL_SINCE', '');
  let codexSinceMs = 0;
  if (codexSinceRaw) {
    codexSinceMs = Date.parse(codexSinceRaw);
    if (!Number.isFinite(codexSinceMs)) {
      throw new Error('Invalid CODEX_DISTILL_SINCE timestamp');
    }
  }
  const codexSessionsDir = path.resolve(
    codexTurns.expandHome(pick('CODEX_SESSIONS_DIR', path.join(os.homedir(), '.codex', 'sessions')))
  );
  const codexStateFile = path.resolve(
    codexTurns.expandHome(pick('CODEX_DISTILL_STATE_FILE', path.join(dataDir, 'distill-codex-state.json')))
  );
  const codexEnabled = /^(true|1|yes|on)$/i.test(pick('CODEX_DISTILL_ENABLED', 'false').trim());
  const verify = /^(true|1|yes|on)$/i.test(pick('DISTILL_VERIFY', 'false').trim());
  const protectedEntities = parseProtectedEntities(pick('MEMORY_PROTECTED_ENTITIES', ''));

  const fbBase = pick('DISTILL_FALLBACK_API_BASE', '').replace(/\/$/, '');
  const fbKey = pick('DISTILL_FALLBACK_API_KEY', '');
  const fbModel = pick('DISTILL_FALLBACK_MODEL', '');
  const fallback = (fbBase && fbKey && fbModel)
    ? {
        baseUrl: fbBase,
        apiKey: fbKey,
        model: fbModel,
        disableThinking: pick('DISTILL_FALLBACK_DISABLE_THINKING', 'false').toLowerCase() === 'true',
        thinkingStyle: pick('DISTILL_FALLBACK_THINKING_STYLE', 'enable_thinking')
      }
    : null;

  return {
    dataDir,
    jobsDir: path.resolve(pick('JOBS_DIR', path.join(dataDir, 'jobs'))),
    chatSessionFile: path.resolve(pick('CHAT_SESSION_FILE', path.join(dataDir, 'chat-session.json'))),
    transcriptDirs,
    transcriptSinceMs,
    codexSessionsDir,
    codexStateFile,
    codexSinceMs,
    codexEnabled,
    stateFile: path.resolve(pick('DISTILL_STATE_FILE', path.join(dataDir, 'distill-state.json'))),
    memoryFile: path.resolve(pick('MEMORY_FILE', path.join(dataDir, 'memory.json'))),
    archiveFile: path.resolve(pick('MEMORY_ARCHIVE_FILE', path.join(dataDir, 'memory-archive.jsonl'))),
    dreamStateFile: path.resolve(pick('DREAM_STATE_FILE', path.join(dataDir, 'dream-state.json'))),
    dreamPendingFile: path.resolve(pick('DREAM_PENDING_FILE', path.join(dataDir, 'dream-pending.json'))),
    protectedEntities,
    notifyBin: pick('DISTILL_NOTIFY_BIN', path.join(ROOT_DIR, 'scripts', 'notify.sh')),
    apiKey: pick('DISTILL_API_KEY', ''),
    baseUrl: pick('DISTILL_API_BASE', 'https://api.openai.com/v1').replace(/\/$/, ''),
    model: pick('DISTILL_MODEL', 'gpt-4o-mini'),
    disableThinking: pick('DISTILL_DISABLE_THINKING', 'false').toLowerCase() === 'true',
    thinkingStyle: pick('DISTILL_THINKING_STYLE', 'enable_thinking'),
    fallback,
    verify,
    tzOffsetHours: Number.isFinite(tzOffsetHours) ? tzOffsetHours : 8,
    maxTurns: Math.max(1, Number(pick('DISTILL_MAX_TURNS', '30')) || 30),
    timeoutMs: Math.max(10000, Number(pick('DISTILL_TIMEOUT_MS', '90000')) || 90000)
  };
}

const running = new Set();

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function loadState(stateFile) {
  try {
    if (fs.existsSync(stateFile)) {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    }
  } catch {}
  return { lastDistilledAt: null, processedJobIds: [], lastTranscriptDistilledAt: null, processedTranscriptTurnIds: [] };
}

function saveState(stateFile, state) {
  ensureDir(path.dirname(stateFile));
  const trimmed = {
    lastDistilledAt: state.lastDistilledAt || null,
    processedJobIds: (state.processedJobIds || []).slice(-300),
    lastTranscriptDistilledAt: state.lastTranscriptDistilledAt || null,
    processedTranscriptTurnIds: (state.processedTranscriptTurnIds || []).slice(-500),
    lastRunSummary: state.lastRunSummary || null
  };
  const tmp = `${stateFile}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, stateFile);
}

function loadMemoryGraph(memoryFile) {
  if (!fs.existsSync(memoryFile)) return [];
  const raw = fs.readFileSync(memoryFile, 'utf8');
  const items = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    try {
      items.push(JSON.parse(t));
    } catch (e) {
      throw new Error(`Corrupt JSONL in ${memoryFile} at line ${i + 1}: ${e.message}`);
    }
  }
  return items;
}

function saveMemoryGraph(memoryFile, items, beforeRename) {
  ensureDir(path.dirname(memoryFile));
  const content = items.map(x => JSON.stringify(x)).join('\n') + '\n';
  atomicWriteFile(memoryFile, content, beforeRename);
}

function formatOffsetTime(ms, offsetHours) {
  return new Date(ms + offsetHours * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

function formatOffsetDate(ms, offsetHours) {
  return new Date(ms + offsetHours * 3600 * 1000).toISOString().slice(0, 10);
}

function collectBridgeConversationIds(cfg) {
  const ids = new Set();
  try {
    if (fs.existsSync(cfg.chatSessionFile)) {
      const sess = JSON.parse(fs.readFileSync(cfg.chatSessionFile, 'utf8'));
      for (const ch of Object.values(sess || {})) {
        if (ch && ch.conversationId) ids.add(String(ch.conversationId));
      }
    }
  } catch {}
  try {
    if (fs.existsSync(cfg.jobsDir)) {
      for (const f of fs.readdirSync(cfg.jobsDir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const j = JSON.parse(fs.readFileSync(path.join(cfg.jobsDir, f), 'utf8'));
          if (j && j.conversationId) ids.add(String(j.conversationId));
        } catch {}
      }
    }
  } catch {}
  return ids;
}

function cleanTranscriptPrompt(raw) {
  let s = String(raw || '');
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (m) {
    s = m[1];
  } else {
    s = s
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '');
  }
  return s.trim();
}

function collectRecentTranscriptTurns(cfg, state, lookbackHours = 24) {
  const dirs = (cfg.transcriptDirs || []).filter(d => d && fs.existsSync(d));
  if (dirs.length === 0) return [];

  const processedSet = new Set(state.processedTranscriptTurnIds || []);
  const lookbackCutoff = Date.now() - lookbackHours * 3600 * 1000;
  const baseCutoff = state.lastTranscriptDistilledAt
    ? Math.max(Date.parse(state.lastTranscriptDistilledAt) - 5 * 60 * 1000, lookbackCutoff)
    : lookbackCutoff;
  const cutoffMs = Math.max(cfg.transcriptSinceMs || 0, baseCutoff);
  const bridgeCids = collectBridgeConversationIds(cfg);
  const turns = [];

  for (const dir of dirs) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const cid = ent.name;
      if (bridgeCids.has(cid)) continue;

      const candidates = [
        path.join(dir, cid, '.system_generated', 'logs', 'transcript.jsonl'),
        path.join(dir, cid, 'transcript.jsonl')
      ];
      const transcriptPath = candidates.find(p => fs.existsSync(p));
      if (!transcriptPath) continue;

      let stat;
      try {
        stat = fs.statSync(transcriptPath);
      } catch {
        continue;
      }
      if (stat.mtimeMs < cutoffMs) continue;

      let lines;
      try {
        lines = fs.readFileSync(transcriptPath, 'utf8').split(/\r?\n/);
      } catch {
        continue;
      }

      let currentUser = null;
      let lastReply = null;
      let lastReplyTs = 0;

      const flushTurn = () => {
        if (!currentUser || !lastReply) return;
        const ts = lastReplyTs || currentUser.ts;
        if (!ts || ts < cutoffMs) return;
        const turnId = `transcript:${cid}:${currentUser.stepIndex}`;
        if (processedSet.has(turnId)) return;
        turns.push({
          id: turnId,
          source: 'transcript',
          ts,
          localTime: formatOffsetTime(ts, cfg.tzOffsetHours),
          prompt: currentUser.prompt.slice(0, 300),
          reply: lastReply.slice(0, 450)
        });
      };

      for (const line of lines) {
        if (!line) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
          flushTurn();
          const prompt = cleanTranscriptPrompt(obj.content);
          const ts = Date.parse(obj.created_at || '') || 0;
          currentUser = prompt ? { stepIndex: obj.step_index ?? 0, ts, prompt } : null;
          lastReply = null;
          lastReplyTs = 0;
        } else if (obj.type === 'PLANNER_RESPONSE' && typeof obj.content === 'string' && obj.content.trim()) {
          if (currentUser) {
            lastReply = obj.content.trim();
            lastReplyTs = Date.parse(obj.created_at || '') || currentUser.ts;
          }
        }
      }
      flushTurn();
    }
  }

  turns.sort((a, b) => a.ts - b.ts);
  return turns;
}

function collectRecentChatTurns(cfg, state, lookbackHours = 24) {
  if (!fs.existsSync(cfg.jobsDir)) return [];
  const processedSet = new Set(state.processedJobIds || []);
  const cutoffMs = state.lastDistilledAt
    ? Math.max(Date.parse(state.lastDistilledAt) - 5 * 60 * 1000, Date.now() - lookbackHours * 3600 * 1000)
    : Date.now() - lookbackHours * 3600 * 1000;

  const files = fs.readdirSync(cfg.jobsDir).filter(f => f.endsWith('.json'));
  const turns = [];
  for (const f of files) {
    const full = path.join(cfg.jobsDir, f);
    try {
      const stat = fs.statSync(full);
      if (stat.mtimeMs < cutoffMs) continue;
      const job = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (!job || job.status !== 'done') continue;
      if (job.isChat !== true) continue;
      if (processedSet.has(job.id)) continue;
      if (job.task_key) continue;
      const reply = (job.reply || '').trim();
      const prompt = (job.prompt || '').trim();
      if (!prompt || !reply) continue;
      const ts = Date.parse(job.finishedAt || job.startedAt || '') || stat.mtimeMs;
      if (ts < cutoffMs) continue;
      turns.push({
        id: job.id,
        source: 'bridge',
        ts,
        localTime: formatOffsetTime(ts, cfg.tzOffsetHours),
        prompt: prompt.slice(0, 300),
        reply: reply.slice(0, 450)
      });
    } catch {}
  }
  turns.sort((a, b) => a.ts - b.ts);
  return turns;
}

function isContentFilterPayload(payload, rawBody = '') {
  if (payload && typeof payload === 'object') {
    const errObj = payload.error && typeof payload.error === 'object' ? payload.error : null;
    const fields = [
      errObj?.code,
      errObj?.type,
      errObj?.param,
      errObj?.message,
      payload.code,
      payload.type,
      payload.choices?.[0]?.finish_reason
    ];
    for (const f of fields) {
      if (typeof f === 'string' && /content_filter|content_management_policy|content_policy_violation|safety_block/i.test(f)) {
        return true;
      }
    }
  }
  if (typeof rawBody === 'string' && /content_filter|content_management_policy|content_policy_violation/i.test(rawBody)) {
    return true;
  }
  return false;
}

function shouldFallbackError(err) {
  if (!err) return false;
  if (err.code === 'CONTENT_FILTER') return false;
  if (['TIMEOUT', 'NETWORK_ERROR', 'EMPTY_RESPONSE', 'INCOMPLETE_RESPONSE', 'INVALID_JSON'].includes(err.code)) {
    return true;
  }
  const status = Number(err.status || 0);
  if (status === 401 || status === 402 || status === 408 || status === 429 || (status >= 500 && status <= 599)) {
    return true;
  }
  const name = String(err.name || '');
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  return false;
}

async function invokeChatCompletion(target, systemPrompt, userPrompt, timeoutMs = 90000, maxTokens = 1600, validateContent = null) {
  const payload = {
    model: target.model,
    temperature: 0.1,
    max_tokens: maxTokens,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };
  if (target.disableThinking) {
    if (target.thinkingStyle === 'thinking_object') {
      payload.thinking = { type: 'disabled' };
    } else {
      payload.enable_thinking = false;
    }
  }

  let resp;
  try {
    resp = await fetch(`${target.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${target.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    const wrapped = new Error(`Distill API request failed: ${err && err.message ? err.message : String(err)}`);
    wrapped.code = (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) ? 'TIMEOUT' : 'NETWORK_ERROR';
    throw wrapped;
  }

  const rawBody = await resp.text().catch(() => '');
  let data = null;
  try {
    data = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    data = null;
  }

  if (isContentFilterPayload(data, rawBody)) {
    const err = new Error(`Distill API blocked response by content_filter (HTTP ${resp.status})`);
    err.code = 'CONTENT_FILTER';
    err.status = resp.status;
    throw err;
  }

  if (!resp.ok) {
    const err = new Error(`Distill API HTTP ${resp.status}: ${rawBody.slice(0, 200)}`);
    err.status = resp.status;
    throw err;
  }

  if (!data || typeof data !== 'object') {
    const err = new Error('Distill API returned non-JSON HTTP response');
    err.code = 'INVALID_JSON';
    throw err;
  }

  const choice = data?.choices?.[0];
  const finish = choice?.finish_reason;
  if (finish === 'content_filter') {
    const err = new Error('Distill API blocked response by content_filter');
    err.code = 'CONTENT_FILTER';
    throw err;
  }
  if (finish === 'length') {
    const err = new Error('Distill API response truncated (finish_reason=length)');
    err.code = 'INCOMPLETE_RESPONSE';
    throw err;
  }
  const content = choice?.message?.content || '';
  if (!String(content).trim()) {
    const err = new Error('Distill API returned empty content');
    err.code = 'EMPTY_RESPONSE';
    throw err;
  }
  if (typeof validateContent === 'function' && !validateContent(content)) {
    const err = new Error('Distill API returned invalid structured JSON content');
    err.code = 'INVALID_JSON';
    err.rawContent = content;
    err.usage = data?.usage || null;
    err.model = target.model;
    throw err;
  }
  return { content, usage: data?.usage || null, model: target.model, provider: target.baseUrl };
}

async function callOpenAICompatible(cfg, systemPrompt, userPrompt, opts = {}) {
  const totalBudget = Math.max(10000, Number(opts.timeoutMs || cfg.timeoutMs || 90000));
  const maxTokens = opts.maxTokens || 1600;
  const validateContent = typeof opts.validateContent === 'function' ? opts.validateContent : null;
  const hasPrimary = Boolean(cfg.apiKey && cfg.baseUrl && cfg.model);
  const hasFallback = Boolean(cfg.fallback && cfg.fallback.apiKey && cfg.fallback.baseUrl && cfg.fallback.model);
  if (!hasPrimary && !hasFallback) {
    throw new Error('Missing DISTILL_API_KEY');
  }
  if (!hasPrimary && hasFallback) {
    const res = await invokeChatCompletion(cfg.fallback, systemPrompt, userPrompt, totalBudget, maxTokens, validateContent);
    return { ...res, fallbackUsed: true };
  }
  const primary = {
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
    disableThinking: cfg.disableThinking,
    thinkingStyle: cfg.thinkingStyle || 'enable_thinking'
  };
  const primaryBudget = hasFallback ? Math.max(1000, Math.round(totalBudget * 0.6)) : totalBudget;
  const startedAt = Date.now();
  try {
    const res = await invokeChatCompletion(primary, systemPrompt, userPrompt, primaryBudget, maxTokens, validateContent);
    return { ...res, fallbackUsed: false };
  } catch (err) {
    if (!hasFallback || !shouldFallbackError(err)) throw err;
    const remaining = totalBudget - (Date.now() - startedAt);
    if (remaining < 1000) throw err;
    const res = await invokeChatCompletion(cfg.fallback, systemPrompt, userPrompt, remaining, maxTokens, validateContent);
    return { ...res, fallbackUsed: true };
  }
}

function parseJsonPayload(raw) {
  const cleaned = String(raw || '').trim();
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fence ? fence[1].trim() : cleaned;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) return { valid: false, additions: [] };
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    if (Array.isArray(parsed.additions)) return { valid: true, additions: parsed.additions };
  } catch {}
  return { valid: false, additions: [] };
}

function parseReviewPayload(raw) {
  const cleaned = String(raw || '').trim();
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fence ? fence[1].trim() : cleaned;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) return { valid: false, decisions: [] };
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    if (Array.isArray(parsed.decisions)) return { valid: true, decisions: parsed.decisions };
  } catch {}
  return { valid: false, decisions: [] };
}

function tokenizeEntityKeywords(entity) {
  const raw = `${entity.name || ''} ${entity.entityType || ''}`;
  return raw
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9\u4e00-\u9fff]+/)
    .map(w => w.trim().toLowerCase())
    .filter(w => w.length >= 2);
}

function selectRelevantEntities(entities, turns, maxEntities = 8) {
  if (!Array.isArray(entities) || entities.length <= maxEntities) return entities || [];
  const corpus = turns.map(t => `${t.prompt || ''} ${t.reply || ''}`).join('\n').toLowerCase();
  const scored = entities.map((e, idx) => {
    const kws = tokenizeEntityKeywords(e);
    let score = 0;
    for (const kw of kws) {
      if (/^[a-z0-9]{2,3}$/.test(kw)) {
        if (new RegExp(`\\b${kw}\\b`, 'i').test(corpus)) score += 2;
      } else if (corpus.includes(kw)) {
        score += 3;
      }
    }
    return { entity: e, score, idx };
  });
  scored.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
  return scored.slice(0, maxEntities).map(x => x.entity);
}

function normalizeMatchText(s) {
  return String(s || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function extractAnchorVersions(text) {
  const withoutIps = String(text || '').replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, ' ');
  const set = new Set();
  for (const m of withoutIps.matchAll(/(?<![\d.])v?(\d+\.\d+(?:\.\d+)?)(?!\.\d|\d)/gi)) {
    set.add(m[1]);
  }
  return set;
}

function extractAnchorAmounts(text) {
  const set = new Set();
  for (const m of String(text || '').matchAll(/(?:([$¥€£])\s*(\d+(?:\.\d+)?)(?!\d)|(?<!\d)(\d+(?:\.\d+)?)\s*(?:(USD|EUR|GB|MB)\b|(元|美元|人民币)))/gi)) {
    if (m[1]) set.add(`${m[1].toLowerCase()}${m[2]}`);
    else set.add(`${m[3]}${(m[4] || m[5]).toLowerCase()}`);
  }
  return set;
}

function extractAnchorPorts(text) {
  const s = String(text || '').normalize('NFKC');
  const set = new Set();
  for (const m of s.matchAll(/(?:端口|port)\s*[:：=]?\s*(\d{2,5})(?!\d)/gi)) {
    const p = Number(m[1]);
    if (p >= 1 && p <= 65535) set.add(m[1]);
  }
  for (const m of s.matchAll(/(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:]+\]|[a-z0-9-]+\.[a-z]{2,}):(\d{2,5})(?!\d)/gi)) {
    const p = Number(m[1]);
    if (p >= 1 && p <= 65535) set.add(m[1]);
  }
  return set;
}

function checkKeyAnchors(claim, fullSource) {
  const src = String(fullSource || '');
  const srcDates = new Set(src.match(/\b20\d{2}-[01]\d-[0-3]\d\b/g) || []);
  const dates = claim.match(/\b20\d{2}-[01]\d-[0-3]\d\b/g) || [];
  for (let i = 0; i < dates.length; i++) {
    // Allow leading observation date prefix (index 0) to be today's date
    if (i === 0 && claim.trim().startsWith(dates[i])) continue;
    if (!srcDates.has(dates[i])) return false;
  }
  const srcVersions = extractAnchorVersions(src);
  for (const v of extractAnchorVersions(claim)) {
    if (!srcVersions.has(v)) return false;
  }
  const srcAmounts = extractAnchorAmounts(src);
  for (const a of extractAnchorAmounts(claim)) {
    if (!srcAmounts.has(a)) return false;
  }
  const srcPorts = extractAnchorPorts(src);
  for (const p of extractAnchorPorts(claim)) {
    if (!srcPorts.has(p)) return false;
  }
  return true;
}

const NEGATION_RE = /(?:不要|不再|不用|取消|停止|禁用|关闭|移除|删除|放弃|没有|尚未|未启用|未开启|不打算|disable|disabled|remove|removed|cancel|canceled|cancelled|stop|stopped|never|not\s+)/i;

function supportsFact(candidate, decision, turns) {
  const verdict = String(decision?.verdict || '').toLowerCase();
  if (!decision || !['user', 'done'].includes(verdict)) return false;
  const turnNum = Number(decision.turn);
  if (!Number.isInteger(turnNum) || turnNum < 1 || turnNum > turns.length) return false;
  const turn = turns[turnNum - 1];
  const quote = String(decision.quote || '').trim();
  if (quote.length < 4 || quote.length > 140) return false;
  // "user" verdict must be evidenced directly by the user prompt, not only the assistant reply
  const fullSource = verdict === 'user'
    ? String(turn.prompt || '')
    : `${turn.prompt || ''}\n${turn.reply || ''}`;
  const normSource = normalizeMatchText(fullSource);
  const normQuote = normalizeMatchText(quote);
  if (!normSource.includes(normQuote)) return false;
  if (!checkKeyAnchors(candidate.content, fullSource)) return false;
  const claimNeg = NEGATION_RE.test(candidate.content);
  const quoteNeg = NEGATION_RE.test(quote);
  const srcNeg = NEGATION_RE.test(fullSource);
  // Bidirectional polarity guard:
  // 1) Claim asserts negation when source has no negation -> reject
  // 2) Quote explicitly negates while claim states affirmative -> reject
  if (claimNeg && !srcNeg) return false;
  if (!claimNeg && quoteNeg) return false;
  return true;
}

async function reviewCandidates(cfg, candidates, safeTurns, existingSummary) {
  const numberedCandidates = candidates.map((c, idx) => ({
    id: idx + 1,
    entityName: c.entityName,
    content: c.content
  }));
  const convoText = safeTurns
    .map((t, i) => `#${i + 1} [${t.localTime} | ${t.source}]\nUser: ${t.prompt}\nAssistant: ${t.reply}`)
    .join('\n\n');
  const systemPrompt = `You are a strict memory fact verifier. Verify each candidate observation against the provided redacted conversation turns and existing memory summary.
Rules:
1. Return one decision for EVERY candidate id with verdict in: "user" (explicitly stated/requested by user), "done" (explicitly completed/confirmed in conversation), "duplicate" (already in existing memory), "conflict" (contradicts source), or "unsupported" (inferred, speculative, or not evidenced).
2. For "user" or "done", you MUST provide the 1-based "turn" number and a verbatim "quote" (4 to 120 characters copied exactly from that turn).
3. Output strictly valid JSON only:
{"decisions": [{"id": 1, "verdict": "done", "turn": 1, "quote": "verbatim quote from turn"}]}`;
  const userPrompt = `[Existing Memory Summary]\n${existingSummary}\n\n[Redacted Conversations]\n${convoText}\n\n[Candidate Observations]\n${JSON.stringify(numberedCandidates, null, 2)}`;
  const res = await callOpenAICompatible(cfg, systemPrompt, userPrompt, {
    maxTokens: 1400,
    validateContent: (c) => parseReviewPayload(c).valid
  });
  const parsed = parseReviewPayload(res.content);
  if (!parsed.valid) {
    const err = new Error('INVALID_REVIEW: reviewer returned invalid JSON');
    err.code = 'INVALID_REVIEW';
    throw err;
  }
  const byId = new Map();
  for (const d of parsed.decisions) {
    const id = d?.id;
    if (!Number.isInteger(id) || id < 1 || id > numberedCandidates.length || byId.has(id)) {
      const err = new Error('INVALID_REVIEW: invalid or duplicate decision id');
      err.code = 'INVALID_REVIEW';
      throw err;
    }
    byId.set(id, d);
  }
  if (byId.size !== numberedCandidates.length) {
    const err = new Error('INVALID_REVIEW: decision count mismatch');
    err.code = 'INVALID_REVIEW';
    throw err;
  }
  const approved = [];
  for (const c of numberedCandidates) {
    const d = byId.get(c.id);
    if (supportsFact(c, d, safeTurns)) {
      approved.push({ entityName: c.entityName, content: c.content });
    }
  }
  return { approved, usage: res.usage, fallbackUsed: res.fallbackUsed };
}

function tryAcquireRunLock(lockPath, staleMs = 300000) {
  return tryAcquireInstanceLock(lockPath, staleMs);
}

function recoverPendingDreamIfPresent(cfg) {
  if (!cfg.dreamPendingFile || !fs.existsSync(cfg.dreamPendingFile)) return;
  const { recoverPendingTransaction } = require('./dream');
  const summary = {};
  const rec = recoverPendingTransaction({
    memoryFile: cfg.memoryFile,
    archiveFile: cfg.archiveFile,
    stateFile: cfg.dreamStateFile,
    pendingFile: cfg.dreamPendingFile
  }, summary);
  if (rec && rec.status === 'ambiguous') {
    throw new Error(`Ambiguous pending dream transaction (${rec.txId || 'unknown'}); refusing to overwrite memory.json`);
  }
}

async function runDistill(options = {}) {
  const { dryRun = false, lookbackHours = 24, reason = 'manual', codexOnly = false } = options;
  const cfg = getConfig(options.env);
  if (running.has(cfg.dataDir)) {
    return { ok: true, skipped: true, reason: 'already_running', ...(codexOnly ? { source: 'codex' } : {}) };
  }
  running.add(cfg.dataDir);
  let releaseCodexLock = null;
  try {
    if (codexOnly && !cfg.codexEnabled) {
      return { ok: true, skipped: true, reason: 'codex_disabled', source: 'codex', added: [] };
    }
    if (codexOnly) {
      releaseCodexLock = tryAcquireRunLock(`${cfg.codexStateFile}.run.lock`);
      if (!releaseCodexLock) {
        return { ok: true, skipped: true, reason: 'already_running', source: 'codex', added: [] };
      }
    }
    if (!cfg.apiKey) {
      throw new Error('Missing DISTILL_API_KEY (set via environment variable or .env)');
    }

    const state = codexOnly ? codexTurns.loadCodexState(cfg.codexStateFile) : loadState(cfg.stateFile);
    const turns = codexOnly
      ? await codexTurns.collect(state, {
          root: cfg.codexSessionsDir,
          sinceMs: cfg.codexSinceMs,
          lookbackHours,
          maxTurns: cfg.maxTurns,
          tzOffsetHours: cfg.tzOffsetHours
        })
      : [...collectRecentChatTurns(cfg, state, lookbackHours), ...collectRecentTranscriptTurns(cfg, state, lookbackHours)]
          .sort((a, b) => a.ts - b.ts)
          .slice(0, cfg.maxTurns);

    if (turns.length === 0) {
      return { ok: true, skipped: true, reason: 'no_new_turns', ...(codexOnly ? { source: 'codex' } : {}), added: [] };
    }

    const graph = loadMemoryGraph(cfg.memoryFile);
    const entities = graph.filter(x =>
      x.type === 'entity' &&
      !isProtectedEntity(x.name, cfg.protectedEntities) &&
      (!codexOnly || !codexTurns.sensitive(x.name))
    );
    if (entities.length === 0) {
      return { ok: true, skipped: true, reason: 'no_entities_in_memory', ...(codexOnly ? { source: 'codex' } : {}), added: [] };
    }

    // Strict pre-outbound privacy filter: drop private keys and explicit opt-out turns before any external LLM call
    const safeTurns = turns
      .filter(t => {
        const combined = `${t.prompt}\n${t.reply}`;
        if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(combined)) return false;
        if (isOptOutTurn(combined)) return false;
        return true;
      })
      .map(t => ({
        ...t,
        prompt: redactSensitiveData(t.prompt),
        reply: redactSensitiveData(t.reply)
      }));

    if (safeTurns.length === 0) {
      if (!dryRun && !codexOnly) {
        const bridgeBatch = turns.filter(t => t.source === 'bridge');
        const transcriptBatch = turns.filter(t => t.source === 'transcript');
        const newBridgeIds = bridgeBatch.map(t => t.id);
        const newTranscriptIds = transcriptBatch.map(t => t.id);
        const maxBridgeTs = bridgeBatch.length > 0 ? Math.max(...bridgeBatch.map(t => t.ts)) : 0;
        const maxTranscriptTs = transcriptBatch.length > 0 ? Math.max(...transcriptBatch.map(t => t.ts)) : 0;
        saveState(cfg.stateFile, {
          lastDistilledAt: maxBridgeTs > 0 ? new Date(maxBridgeTs).toISOString() : (state.lastDistilledAt || null),
          processedJobIds: [...new Set([...(state.processedJobIds || []), ...newBridgeIds])],
          lastTranscriptDistilledAt: maxTranscriptTs > 0 ? new Date(maxTranscriptTs).toISOString() : (state.lastTranscriptDistilledAt || null),
          processedTranscriptTurnIds: [...new Set([...(state.processedTranscriptTurnIds || []), ...newTranscriptIds])],
          lastRunSummary: state.lastRunSummary || null
        });
      }
      return { ok: true, skipped: true, reason: 'all_turns_sensitive', ...(codexOnly ? { source: 'codex' } : {}), added: [] };
    }

    const relevantEntities = selectRelevantEntities(entities, safeTurns, 8);
    const entityNames = relevantEntities.map(e => redactSensitiveData(e.name));
    const existingSummary = relevantEntities.map(e => {
      const obs = (e.observations || [])
        .slice(-12)
        .filter(o => !isPinnedObservation(o) && (!codexOnly || !codexTurns.sensitive(o)))
        .map(o => `  - ${redactSensitiveData(o)}`)
        .join('\n');
      return `[${redactSensitiveData(e.name)} (${redactSensitiveData(e.entityType || 'Note')})]\n${obs}`;
    }).join('\n\n');

    if (dryRun && !options.callApi) {
      return {
        ok: true,
        dryRun: true,
        reason,
        ...(codexOnly ? { source: 'codex' } : {}),
        model: cfg.model,
        turnsScanned: safeTurns.length,
        addedCount: 0,
        added: [],
        note: 'dryRun local preview only (no external API call made)'
      };
    }

    const convoText = safeTurns.map((t, i) => `#${i + 1} [${t.localTime} | ${t.source}]\nUser: ${t.prompt}\nAssistant: ${t.reply}`).join('\n\n');
    const todayStr = formatOffsetDate(Date.now(), cfg.tzOffsetHours);

    const systemPrompt = `You are a long-term memory distiller. Extract only durable, high-value facts from recent conversations that are NOT already recorded in the existing memory graph.

Strict rules:
1. Keep only long-term useful facts: user preferences/habits, ongoing projects or unresolved items with latest status, lessons learned, important configuration or architectural decisions.
2. Never record: small talk, generic Q&A, ephemeral quota/usage percentages, routine daily check-ins, one-off news/lists, or facts already covered in the existing memory.
3. Security red line: NEVER output API keys (e.g. sk-...), passwords, verification codes, OTPs, private keys, full card numbers, or personal ID numbers.
4. Assign each fact to one of the existing entities: ${entityNames.join(', ')}. Do not invent new entities.
5. Start each observation with "${todayStr}: " (or "${todayStr}：") and keep it concise (under 120 characters).
6. If nothing is worth saving, return {"additions": []}.
7. Output strictly valid JSON only:
{"additions": [{"entityName": "ExistingEntity", "content": "${todayStr}: concise factual summary"}]}`;

    const userPrompt = `[Existing Memory Summary]\n${existingSummary}\n\n[Recent Undistilled Conversations (${safeTurns.length} turns)]\n${convoText}`;

    let llmRes;
    try {
      llmRes = await callOpenAICompatible(cfg, systemPrompt, userPrompt, {
        validateContent: (c) => parseJsonPayload(c).valid
      });
    } catch (err) {
      if (err && (err.code === 'EMPTY_RESPONSE' || err.code === 'INVALID_JSON')) {
        return {
          ok: false,
          dryRun,
          reason,
          model: err.model || cfg.model,
          turnsScanned: safeTurns.length,
          error: 'Distill model returned invalid JSON; state watermark not advanced',
          addedCount: 0,
          added: [],
          usage: err.usage || null
        };
      }
      throw err;
    }
    const { content, usage, fallbackUsed } = llmRes;
    const parsed = parseJsonPayload(content);
    if (!parsed.valid) {
      return {
        ok: false,
        dryRun,
        reason,
        model: llmRes.model || cfg.model,
        fallbackUsed: Boolean(fallbackUsed),
        turnsScanned: safeTurns.length,
        error: 'Distill model returned invalid JSON; state watermark not advanced',
        addedCount: 0,
        added: [],
        usage
      };
    }

    // Local deterministic pre-filtering before optional 2nd-stage review & merge
    const validEntitySetInitial = new Set(entities.map(e => e.name));
    const localCandidates = [];
    const seenCandidate = new Set();
    for (const item of parsed.additions || []) {
      if (!item || typeof item.entityName !== 'string' || typeof item.content !== 'string') continue;
      const entityName = item.entityName.trim();
      const text = item.content.trim();
      if (!text || text.length < 8) continue;
      if (!validEntitySetInitial.has(entityName)) continue;
      if (isProtectedEntity(entityName, cfg.protectedEntities)) continue;
      if (containsSensitiveData(text) || isPinnedObservation(text)) continue;
      if (isTransientUsage(text) || isDailyRoutineLog(text)) continue;
      if (codexOnly && (codexTurns.sensitive(text) || text.length > 120 || (!text.startsWith(`${todayStr}:`) && !text.startsWith(`${todayStr}：`)))) {
        continue;
      }
      const key = `${entityName}::${text}`;
      if (seenCandidate.has(key)) continue;
      seenCandidate.add(key);
      localCandidates.push({ entityName, content: text });
    }

    const useVerify = options.verify !== undefined ? Boolean(options.verify) : cfg.verify;
    let approvedCandidates = localCandidates;
    let verifiedCount = localCandidates.length;
    if (useVerify && localCandidates.length > 0) {
      let reviewRes;
      try {
        reviewRes = await reviewCandidates(cfg, localCandidates, safeTurns, existingSummary);
      } catch (err) {
        if (err && (err.code === 'INVALID_REVIEW' || err.code === 'EMPTY_RESPONSE' || err.code === 'INVALID_JSON')) {
          return {
            ok: false,
            dryRun,
            reason: 'invalid_review',
            model: llmRes.model || cfg.model,
            fallbackUsed: Boolean(fallbackUsed),
            turnsScanned: safeTurns.length,
            error: err.message,
            addedCount: 0,
            added: [],
            usage
          };
        }
        throw err;
      }
      approvedCandidates = reviewRes.approved;
      verifiedCount = approvedCandidates.length;
    }

    // Re-read & merge under unified cross-process MEMORY_FILE lock with pending-dream check & hash verification
    const added = [];
    const writeWithRetry = () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          withFileLock(cfg.memoryFile, () => {
            if (!dryRun) recoverPendingDreamIfPresent(cfg);
            const rawBefore = fs.existsSync(cfg.memoryFile) ? fs.readFileSync(cfg.memoryFile, 'utf8') : '';
            const hashBefore = sha256(rawBefore);
            const latestGraph = loadMemoryGraph(cfg.memoryFile);
            const latestEntities = latestGraph.filter(x => x.type === 'entity');
            const validEntitySet = new Set(latestEntities.map(e => e.name));

            added.length = 0;
            for (const item of approvedCandidates) {
              const { entityName, content: text } = item;
              if (!validEntitySet.has(entityName) || isProtectedEntity(entityName, cfg.protectedEntities)) continue;
              const entity = latestEntities.find(e => e.name === entityName);
              if (!entity) continue;
              entity.observations = entity.observations || [];
              const duplicate = entity.observations.some(o => o === text || (text.length > 16 && o.includes(text.slice(11, 28))));
              if (duplicate) continue;

              if (!dryRun) {
                entity.observations.push(text);
              }
              added.push({ entityName, content: text });
            }

            if (!dryRun && added.length > 0) {
              saveMemoryGraph(cfg.memoryFile, latestGraph, () => {
                const rawNow = fs.existsSync(cfg.memoryFile) ? fs.readFileSync(cfg.memoryFile, 'utf8') : '';
                if (sha256(rawNow) !== hashBefore) {
                  const err = new Error('CONCURRENT_MEMORY_UPDATE');
                  err.code = 'CONCURRENT_MEMORY_UPDATE';
                  throw err;
                }
              });
            }
          });
          return;
        } catch (err) {
          if (err && err.code === 'CONCURRENT_MEMORY_UPDATE' && attempt < 2) continue;
          throw err;
        }
      }
    };
    writeWithRetry();

    if (!dryRun) {
      if (added.length > 0 && cfg.notifyBin && fs.existsSync(cfg.notifyBin)) {
        try {
          const summary = added.map(a => `[${a.entityName}] ${a.content}`).join('; ').slice(0, 260);
          const child = execFile(cfg.notifyBin, ['Memory Auto-Distilled', summary, 'info'], { timeout: 10000 }, () => {});
          if (child && typeof child.unref === 'function') child.unref();
        } catch {}
      }
      if (codexOnly) {
        withFileLock(cfg.codexStateFile, () => {
          const latestCodexState = codexTurns.loadCodexState(cfg.codexStateFile);
          codexTurns.commit(cfg.codexStateFile, latestCodexState, safeTurns);
        });
      } else {
        const bridgeBatch = turns.filter(t => t.source === 'bridge');
        const transcriptBatch = turns.filter(t => t.source === 'transcript');
        const newBridgeIds = bridgeBatch.map(t => t.id);
        const newTranscriptIds = transcriptBatch.map(t => t.id);
        const maxBridgeTs = bridgeBatch.length > 0 ? Math.max(...bridgeBatch.map(t => t.ts)) : 0;
        const maxTranscriptTs = transcriptBatch.length > 0 ? Math.max(...transcriptBatch.map(t => t.ts)) : 0;
        const nextState = {
          lastDistilledAt: maxBridgeTs > 0 ? new Date(maxBridgeTs).toISOString() : (state.lastDistilledAt || null),
          processedJobIds: [...new Set([...(state.processedJobIds || []), ...newBridgeIds])],
          lastTranscriptDistilledAt: maxTranscriptTs > 0 ? new Date(maxTranscriptTs).toISOString() : (state.lastTranscriptDistilledAt || null),
          processedTranscriptTurnIds: [...new Set([...(state.processedTranscriptTurnIds || []), ...newTranscriptIds])],
          lastRunSummary: {
            at: new Date().toISOString(),
            reason,
            model: cfg.model,
            turnsScanned: safeTurns.length,
            bridgeTurns: newBridgeIds.length,
            transcriptTurns: newTranscriptIds.length,
            addedCount: added.length,
            usage
          }
        };
        saveState(cfg.stateFile, nextState);
      }
    }

    return {
      ok: true,
      dryRun,
      reason,
      ...(codexOnly ? { source: 'codex' } : {}),
      model: llmRes.model || cfg.model,
      fallbackUsed: Boolean(fallbackUsed),
      verified: useVerify,
      verifiedCount,
      turnsScanned: safeTurns.length,
      addedCount: added.length,
      added,
      usage
    };
  } finally {
    if (releaseCodexLock) releaseCodexLock();
    running.delete(cfg.dataDir);
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const codexOnlyFlag = args.includes('--codex-only');
  const hIdx = args.indexOf('--hours');
  const lookbackHours = hIdx !== -1 ? Number(args[hIdx + 1]) || 24 : 24;
  const rIdx = args.indexOf('--reason');
  const reason = rIdx !== -1 && args[rIdx + 1] ? args[rIdx + 1] : 'cli';
  (async () => {
    if (codexOnlyFlag) {
      try {
        const res = await runDistill({ dryRun, lookbackHours, reason, codexOnly: true });
        if (res && typeof res === 'object') {
          delete res.added;
          res.source = 'codex';
        }
        console.log(JSON.stringify(res, null, 2));
        if (!res.ok) process.exitCode = 1;
      } catch (err) {
        console.error(JSON.stringify({ ok: false, error: `Codex distillation failed: ${err.name || 'Error'}` }));
        process.exitCode = 1;
      }
      return;
    }

    // Regular source (+ optional nested codex summary when invoked without flags, keeping stdout a single valid JSON object)
    try {
      const res = await runDistill({ dryRun, lookbackHours, reason, codexOnly: false });
      if (args.length === 0) {
        try {
          const codexRes = await runDistill({ dryRun, lookbackHours, reason, codexOnly: true });
          if (codexRes && codexRes.reason !== 'codex_disabled') {
            delete codexRes.added;
            codexRes.source = 'codex';
            res.codex = codexRes;
          }
        } catch (ce) {
          res.codex = { ok: false, source: 'codex', error: `Codex distillation failed: ${ce.name || 'Error'}` };
          process.exitCode = 1;
        }
      }
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
    } catch (err) {
      console.error(JSON.stringify({ ok: false, error: err.message }));
      process.exitCode = 1;
    }
  })();
}

module.exports = {
  runDistill, getConfig, containsSensitiveData, redactSensitiveData,
  cleanTranscriptPrompt, parseJsonPayload, parseReviewPayload, formatOffsetDate,
  collectRecentChatTurns, callOpenAICompatible, shouldFallbackError,
  selectRelevantEntities, checkKeyAnchors, supportsFact, reviewCandidates
};

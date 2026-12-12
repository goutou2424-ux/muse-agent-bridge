#!/usr/bin/env node
'use strict';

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

function getConfig() {
  const fileEnv = parseDotEnv(ENV_FILE);
  const pick = (key, fallback = '') => {
    if (process.env[key] !== undefined && process.env[key] !== '') return process.env[key];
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
    notifyBin: pick('DISTILL_NOTIFY_BIN', path.join(ROOT_DIR, 'scripts', 'notify.sh')),
    apiKey: pick('DISTILL_API_KEY', ''),
    baseUrl: pick('DISTILL_API_BASE', 'https://api.openai.com/v1').replace(/\/$/, ''),
    model: pick('DISTILL_MODEL', 'gpt-4o-mini'),
    disableThinking: pick('DISTILL_DISABLE_THINKING', 'false').toLowerCase() === 'true',
    tzOffsetHours: Number.isFinite(tzOffsetHours) ? tzOffsetHours : 8,
    maxTurns: Math.max(1, Number(pick('DISTILL_MAX_TURNS', '30')) || 30),
    timeoutMs: Math.max(10000, Number(pick('DISTILL_TIMEOUT_MS', '90000')) || 90000)
  };
}

let running = false;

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

function withFileLock(targetPath, fn, timeoutMs = 5000) {
  const lockPath = `${targetPath}.lock`;
  ensureDir(path.dirname(lockPath));
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > 30000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring file lock: ${lockPath}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }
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

function saveMemoryGraph(memoryFile, items) {
  ensureDir(path.dirname(memoryFile));
  const content = items.map(x => JSON.stringify(x)).join('\n') + '\n';
  const tmp = `${memoryFile}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, memoryFile);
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

const SENSITIVE_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /(?:api[_\s-]?key|x-token|access[_\s-]?token|refresh[_\s-]?token|token|secret|password|密码|验证码|otp|私钥)\s*[:：=]\s*\S{4,}/gi,
  /\b\d{16,19}\b/g
];

function containsSensitiveData(text) {
  const s = String(text || '');
  return SENSITIVE_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(s);
  });
}

function redactSensitiveData(text) {
  let out = String(text || '');
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]');
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_GH_TOKEN]');
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GH_TOKEN]');
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]');
  out = out.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED_TOKEN]');
  out = out.replace(/((?:api[_\s-]?key|x-token|access[_\s-]?token|refresh[_\s-]?token|token|secret|password|密码|验证码|otp|私钥)\s*[:：=]\s*)\S+/gi, '$1[REDACTED]');
  out = out.replace(/\b\d{16,19}\b/g, '[REDACTED_NUMBER]');
  return out;
}

async function callOpenAICompatible(cfg, systemPrompt, userPrompt) {
  const payload = {
    model: cfg.model,
    temperature: 0.1,
    max_tokens: 1200,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };
  if (cfg.disableThinking) {
    payload.enable_thinking = false;
  }

  const resp = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(cfg.timeoutMs)
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`Distill API HTTP ${resp.status}: ${body.slice(0, 200)}`);
  }
  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content || '';
  return { content, usage: data?.usage || null };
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

function tryAcquireRunLock(lockPath, staleMs = 300000) {
  ensureDir(path.dirname(lockPath));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
      fs.closeSync(fd);
      return () => {
        try { fs.unlinkSync(lockPath); } catch {}
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      return null;
    }
  }
  return null;
}

async function runDistill(options = {}) {
  const { dryRun = false, lookbackHours = 24, reason = 'manual', codexOnly = false } = options;
  if (running) {
    return { ok: true, skipped: true, reason: 'already_running', ...(codexOnly ? { source: 'codex' } : {}) };
  }
  running = true;
  let releaseCodexLock = null;
  try {
    const cfg = getConfig();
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
    const entities = graph.filter(x => x.type === 'entity' && (!codexOnly || !codexTurns.sensitive(x.name)));
    if (entities.length === 0) {
      return { ok: true, skipped: true, reason: 'no_entities_in_memory', ...(codexOnly ? { source: 'codex' } : {}), added: [] };
    }

    const entityNames = entities.map(e => redactSensitiveData(e.name));
    const existingSummary = entities.map(e => {
      const obs = (e.observations || [])
        .slice(-12)
        .filter(o => !codexOnly || !codexTurns.sensitive(o))
        .map(o => `  - ${redactSensitiveData(o)}`)
        .join('\n');
      return `[${redactSensitiveData(e.name)} (${redactSensitiveData(e.entityType || 'Note')})]\n${obs}`;
    }).join('\n\n');

    const safeTurns = turns.filter(t => !/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(`${t.prompt}\n${t.reply}`));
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

    const convoText = safeTurns.map((t, i) => `#${i + 1} [${t.localTime} | ${t.source}]\nUser: ${redactSensitiveData(t.prompt)}\nAssistant: ${redactSensitiveData(t.reply)}`).join('\n\n');
    const todayStr = formatOffsetDate(Date.now(), cfg.tzOffsetHours);

    const systemPrompt = `You are a long-term memory distiller. Extract only durable, high-value facts from recent conversations that are NOT already recorded in the existing memory graph.

Strict rules:
1. Keep only long-term useful facts: user preferences/habits, ongoing projects or unresolved items with latest status, lessons learned, important configuration or architectural decisions.
2. Never record: small talk, generic Q&A, one-off news/lists, or facts already covered in the existing memory.
3. Security red line: NEVER output API keys (e.g. sk-...), passwords, verification codes, OTPs, private keys, full card numbers, or personal ID numbers.
4. Assign each fact to one of the existing entities: ${entityNames.join(', ')}. Do not invent new entities.
5. Start each observation with "${todayStr}: " (or "${todayStr}：") and keep it concise (under 120 characters).
6. If nothing is worth saving, return {"additions": []}.
7. Output strictly valid JSON only:
{"additions": [{"entityName": "ExistingEntity", "content": "${todayStr}: concise factual summary"}]}`;

    const userPrompt = `[Existing Memory Summary]\n${existingSummary}\n\n[Recent Undistilled Conversations (${turns.length} turns)]\n${convoText}`;

    const { content, usage } = await callOpenAICompatible(cfg, systemPrompt, userPrompt);
    const parsed = parseJsonPayload(content);
    if (!parsed.valid) {
      return {
        ok: false,
        dryRun,
        reason,
        model: cfg.model,
        turnsScanned: turns.length,
        error: 'Distill model returned invalid JSON; state watermark not advanced',
        addedCount: 0,
        added: [],
        usage
      };
    }

    // Re-read & merge under cross-process file lock so concurrent updates are never clobbered
    const added = [];
    withFileLock(cfg.memoryFile, () => {
      const latestGraph = loadMemoryGraph(cfg.memoryFile);
      const latestEntities = latestGraph.filter(x => x.type === 'entity');
      const validEntitySet = new Set(latestEntities.map(e => e.name));

      for (const item of parsed.additions || []) {
        if (!item || typeof item.entityName !== 'string' || typeof item.content !== 'string') continue;
        const entityName = item.entityName.trim();
        const text = item.content.trim();
        if (!text || text.length < 8) continue;
        if (!validEntitySet.has(entityName)) continue;
        if (containsSensitiveData(text)) continue;
        if (codexOnly && (codexTurns.sensitive(text) || text.length > 120 || (!text.startsWith(`${todayStr}:`) && !text.startsWith(`${todayStr}：`)))) {
          continue;
        }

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
        saveMemoryGraph(cfg.memoryFile, latestGraph);
      }
    });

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
      model: cfg.model,
      turnsScanned: safeTurns.length,
      addedCount: added.length,
      added,
      usage
    };
  } finally {
    if (releaseCodexLock) releaseCodexLock();
    running = false;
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

module.exports = { runDistill };

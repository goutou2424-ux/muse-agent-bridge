#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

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

  return {
    dataDir,
    jobsDir: path.resolve(pick('JOBS_DIR', path.join(dataDir, 'jobs'))),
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
  return { lastDistilledAt: null, processedJobIds: [] };
}

function saveState(stateFile, state) {
  ensureDir(path.dirname(stateFile));
  const trimmed = {
    lastDistilledAt: state.lastDistilledAt,
    processedJobIds: (state.processedJobIds || []).slice(-300),
    lastRunSummary: state.lastRunSummary || null
  };
  const tmp = stateFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, stateFile);
}

function loadMemoryGraph(memoryFile) {
  if (!fs.existsSync(memoryFile)) return [];
  const raw = fs.readFileSync(memoryFile, 'utf8');
  const items = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      items.push(JSON.parse(t));
    } catch {}
  }
  return items;
}

function saveMemoryGraph(memoryFile, items) {
  ensureDir(path.dirname(memoryFile));
  const content = items.map(x => JSON.stringify(x)).join('\n') + '\n';
  const tmp = memoryFile + '.tmp';
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, memoryFile);
}

function formatOffsetTime(ms, offsetHours) {
  return new Date(ms + offsetHours * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

function formatOffsetDate(ms, offsetHours) {
  return new Date(ms + offsetHours * 3600 * 1000).toISOString().slice(0, 10);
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
      if (processedSet.has(job.id)) continue;
      // Skip scheduled/automation jobs with a task_key; only distill interactive /chat turns
      if (job.task_key) continue;
      const reply = (job.reply || '').trim();
      const prompt = (job.prompt || '').trim();
      if (!prompt || !reply) continue;
      const ts = Date.parse(job.finishedAt || job.startedAt || '') || stat.mtimeMs;
      if (ts < cutoffMs) continue;
      turns.push({
        id: job.id,
        ts,
        localTime: formatOffsetTime(ts, cfg.tzOffsetHours),
        prompt: prompt.slice(0, 300),
        reply: reply.slice(0, 450)
      });
    } catch {}
  }
  turns.sort((a, b) => a.ts - b.ts);
  return turns.slice(-cfg.maxTurns);
}

function containsSensitiveData(text) {
  const s = String(text || '');
  if (/sk-[A-Za-z0-9_-]{12,}/.test(s)) return true;
  if (/(?:api[_\s-]?key|secret|password|密码|验证码|otp|私钥)\s*[:：=]\s*\S{4,}/i.test(s)) return true;
  if (/\b\d{16,19}\b/.test(s)) return true;
  return false;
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
  if (start === -1 || end === -1) return { additions: [] };
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    if (Array.isArray(parsed.additions)) return parsed;
  } catch {}
  return { additions: [] };
}

async function runDistill(options = {}) {
  const { dryRun = false, lookbackHours = 24, reason = 'manual' } = options;
  if (running) {
    return { ok: true, skipped: true, reason: 'already_running' };
  }
  running = true;
  try {
    const cfg = getConfig();
    if (!cfg.apiKey) {
      throw new Error('Missing DISTILL_API_KEY (set via environment variable or .env)');
    }

    const state = loadState(cfg.stateFile);
    const turns = collectRecentChatTurns(cfg, state, lookbackHours);
    if (turns.length === 0) {
      return { ok: true, skipped: true, reason: 'no_new_turns', added: [] };
    }

    const graph = loadMemoryGraph(cfg.memoryFile);
    const entities = graph.filter(x => x.type === 'entity');
    if (entities.length === 0) {
      return { ok: true, skipped: true, reason: 'no_entities_in_memory', added: [] };
    }

    const entityNames = entities.map(e => e.name);
    const existingSummary = entities.map(e => {
      const obs = (e.observations || []).slice(-12).map(o => `  - ${o}`).join('\n');
      return `[${e.name} (${e.entityType || 'Note'})]\n${obs}`;
    }).join('\n\n');

    const convoText = turns.map((t, i) => `#${i + 1} [${t.localTime}]\nUser: ${t.prompt}\nAssistant: ${t.reply}`).join('\n\n');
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
    const validEntitySet = new Set(entityNames);

    const added = [];
    for (const item of parsed.additions || []) {
      if (!item || typeof item.entityName !== 'string' || typeof item.content !== 'string') continue;
      const entityName = item.entityName.trim();
      const text = item.content.trim();
      if (!text || text.length < 8) continue;
      if (!validEntitySet.has(entityName)) continue;
      if (containsSensitiveData(text)) continue;

      const entity = entities.find(e => e.name === entityName);
      if (!entity) continue;
      entity.observations = entity.observations || [];
      const duplicate = entity.observations.some(o => o === text || (text.length > 16 && o.includes(text.slice(11, 28))));
      if (duplicate) continue;

      if (!dryRun) {
        entity.observations.push(text);
      }
      added.push({ entityName, content: text });
    }

    if (!dryRun) {
      if (added.length > 0) {
        saveMemoryGraph(cfg.memoryFile, graph);
        if (cfg.notifyBin && fs.existsSync(cfg.notifyBin)) {
          try {
            const summary = added.map(a => `[${a.entityName}] ${a.content}`).join('; ').slice(0, 260);
            execFileSync(cfg.notifyBin, ['Memory Auto-Distilled', summary, 'info'], { timeout: 10000, stdio: 'ignore' });
          } catch {}
        }
      }
      const nextState = {
        lastDistilledAt: new Date().toISOString(),
        processedJobIds: [...new Set([...(state.processedJobIds || []), ...turns.map(t => t.id)])],
        lastRunSummary: {
          at: new Date().toISOString(),
          reason,
          model: cfg.model,
          turnsScanned: turns.length,
          addedCount: added.length,
          usage
        }
      };
      saveState(cfg.stateFile, nextState);
    }

    return {
      ok: true,
      dryRun,
      reason,
      model: cfg.model,
      turnsScanned: turns.length,
      addedCount: added.length,
      added,
      usage
    };
  } finally {
    running = false;
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const hIdx = args.indexOf('--hours');
  const lookbackHours = hIdx !== -1 ? Number(args[hIdx + 1]) || 24 : 24;
  runDistill({ dryRun, lookbackHours, reason: 'cli' })
    .then(res => {
      console.log(JSON.stringify(res, null, 2));
      process.exit(0);
    })
    .catch(err => {
      console.error(JSON.stringify({ ok: false, error: err.message }));
      process.exit(1);
    });
}

module.exports = { runDistill };

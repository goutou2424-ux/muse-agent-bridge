'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

function parseUsageOutput(stdout) {
  const result = {
    fetchedAt: Date.now(),
    gemini: { fiveHour: null, weekly: null },
    claude: { fiveHour: null, weekly: null },
    raw: String(stdout || '')
  };
  const lines = String(stdout || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r/g, '').trim();
    const m = line.match(/^(Gemini Models|Claude and GPT models)\s+(Five Hour Limit Remaining|Weekly Limit Remaining)\s+(\d+)%\s+(\S+(?:\s+\S+)*)/i);
    if (!m) continue;
    const isGemini = m[1].toLowerCase().startsWith('gemini');
    const isFiveHour = m[2].toLowerCase().startsWith('five hour');
    const pct = Number(m[3]);
    const rawReset = m[4].trim();
    let resetShort = rawReset;
    const parsedDate = Date.parse(rawReset);
    if (!Number.isNaN(parsedDate)) {
      const bj = new Date(parsedDate + 8 * 3600 * 1000).toISOString();
      resetShort = isFiveHour ? bj.slice(11, 16) : bj.slice(5, 10);
    } else {
      const dm = rawReset.match(/\d{4}-(\d{2}-\d{2})\s+(\d{2}:\d{2})/);
      if (dm) resetShort = isFiveHour ? dm[2] : dm[1];
    }
    const target = isGemini ? result.gemini : result.claude;
    if (isFiveHour) target.fiveHour = { pct, reset: resetShort, rawReset };
    else target.weekly = { pct, reset: resetShort, rawReset };
  }
  return result;
}

function renderBar(pct, width = 10) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const filled = Math.round((clamped / 100) * width);
  return '▰'.repeat(filled) + '▱'.repeat(width - filled);
}

function formatTokensK(tokens) {
  const n = Number(tokens) || 0;
  if (n >= 1000000) return `${(n / 1000000).toFixed(2)}M`;
  if (n >= 10000) return `${Math.round(n / 1000)}K`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

function createQuota({ AGY_BIN, AGY_ENV, AGY_WORKDIR, USAGE_CACHE_TTL_MS, CONTEXT_LIMIT_TOKENS }, signal) {
  let usageCache = {
    fetchedAt: 0,
    gemini: { fiveHour: null, weekly: null },
    claude: { fiveHour: null, weekly: null },
    raw: ''
  };
  let usageFetchInFlight = null;

  function refreshUsageCache(force = false) {
    const age = Date.now() - (usageCache.fetchedAt || 0);
    if (!force && usageCache.fetchedAt && age < USAGE_CACHE_TTL_MS) {
      return Promise.resolve(usageCache);
    }
    if (usageFetchInFlight) return usageFetchInFlight;
    usageFetchInFlight = new Promise((resolve) => {
      execFile(AGY_BIN, ['usage'], { signal, cwd: AGY_WORKDIR, env: AGY_ENV, timeout: 25000 }, (err, stdout) => {
        usageFetchInFlight = null;
        if (!err && stdout) {
          const parsed = parseUsageOutput(stdout);
          if (parsed.gemini.fiveHour || parsed.gemini.weekly || parsed.claude.fiveHour || parsed.claude.weekly) {
            usageCache = parsed;
          }
        }
        resolve(usageCache);
      });
    });
    return usageFetchInFlight;
  }

  let timer;
  function start() {
    refreshUsageCache(true);
    timer = setInterval(() => refreshUsageCache(true), USAGE_CACHE_TTL_MS).unref();
  }

  function close() {
    clearInterval(timer);
  }

  async function recentUsage(force = false) {
    if (force || !usageCache.fetchedAt || Date.now() - usageCache.fetchedAt > 60000) {
      await refreshUsageCache(true);
    }
    return usageCache;
  }

  function formatStatusFooter(contextTokens) {
    const lines = [];
    if (contextTokens > 0) {
      const pct = Math.min(100, Math.round((contextTokens / CONTEXT_LIMIT_TOKENS) * 100));
      lines.push(`📊 上下文 ${renderBar(pct)} ${pct}% (${formatTokensK(contextTokens)}/${formatTokensK(CONTEXT_LIMIT_TOKENS)})`);
    }
    if (usageCache.gemini.fiveHour) {
      const g5 = usageCache.gemini.fiveHour;
      lines.push(`⚡ Gemini 5h ${renderBar(g5.pct)} ${g5.pct}% (${g5.reset}重置)`);
    }
    if (usageCache.gemini.weekly) {
      const gw = usageCache.gemini.weekly;
      lines.push(`⚡ Gemini 周 ${renderBar(gw.pct)} ${gw.pct}% (${gw.reset}重置)`);
    }
    if (!usageCache.fetchedAt || (Date.now() - usageCache.fetchedAt) >= USAGE_CACHE_TTL_MS) {
      refreshUsageCache(true);
    }
    return lines.join('\n');
  }

  function fetchLiveModels() {
    return new Promise((resolve, reject) => {
      execFile(AGY_BIN, ['models'], { signal, cwd: AGY_WORKDIR, env: AGY_ENV, timeout: 20000 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr || err.message));
        const models = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.includes('\t'))
          .map((line) => {
            const [id, name] = line.split('\t');
            return { id: id.trim(), name: (name || id).trim() };
          });
        resolve(models);
      });
    });
  }

  function getCodexHome() {
    if (AGY_ENV.CODEX_HOME) return AGY_ENV.CODEX_HOME;
    const homeDir = AGY_ENV.HOME || os.homedir();
    return path.join(homeDir, '.codex');
  }

  function readCodexCachedModels() {
    try {
      const p = path.join(getCodexHome(), 'models_cache.json');
      if (!fs.existsSync(p)) return [];
      const d = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (!d || !Array.isArray(d.models)) return [];
      return d.models
        .filter((m) => m && m.visibility === 'list' && m.slug)
        .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
        .map((m) => ({ id: String(m.slug), label: String(m.display_name || m.slug) }));
    } catch {
      return [];
    }
  }

  function readCodexQuota() {
    try {
      const sessionsRoot = path.join(getCodexHome(), 'sessions');
      if (!fs.existsSync(sessionsRoot)) return null;
      const candidates = [];
      const walk = (dir, depth) => {
        if (depth > 4) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            walk(full, depth + 1);
          } else if (e.isFile() && e.name.endsWith('.jsonl')) {
            try {
              const st = fs.statSync(full);
              candidates.push({ full, mtimeMs: st.mtimeMs, size: st.size });
            } catch {}
          }
        }
      };
      walk(sessionsRoot, 0);
      if (!candidates.length) return null;
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const file of candidates.slice(0, 8)) {
        const readLen = Math.min(file.size, 131072);
        if (readLen <= 0) continue;
        const fd = fs.openSync(file.full, 'r');
        const buf = Buffer.alloc(readLen);
        try { fs.readSync(fd, buf, 0, readLen, Math.max(0, file.size - readLen)); } finally { fs.closeSync(fd); }
        const lines = buf.toString('utf8').split('\n').reverse();
        for (const line of lines) {
          if (!line.includes('rate_limits')) continue;
          try {
            const obj = JSON.parse(line);
            const rl = (obj && obj.payload && obj.payload.rate_limits) || (obj && obj.rate_limits);
            if (rl && (rl.primary || rl.secondary)) {
              const toRem = (p) => (p && typeof p.used_percent === 'number' ? Math.max(0, Math.min(100, Math.round(100 - p.used_percent))) : null);
              const toIso = (p) => (p && typeof p.resets_at === 'number' ? new Date(p.resets_at * 1000).toISOString() : null);
              const windows = [rl.primary, rl.secondary].filter(Boolean);
              let fiveWin = windows.find((w) => typeof w.window_minutes === 'number' && w.window_minutes <= 600) || null;
              let weekWin = windows.find((w) => typeof w.window_minutes === 'number' && w.window_minutes > 600) || null;
              if (!fiveWin && !weekWin) {
                fiveWin = rl.primary || null;
                weekWin = rl.secondary || null;
              }
              const evTs = (obj && obj.timestamp) || new Date(file.mtimeMs).toISOString();
              return {
                planType: rl.plan_type || null,
                fiveHour: toRem(fiveWin),
                fiveHourReset: toIso(fiveWin),
                weekly: toRem(weekWin),
                weeklyReset: toIso(weekWin),
                updatedAt: evTs
              };
            }
          } catch {}
        }
      }
    } catch {}
    return null;
  }

  let liveModelsCache = { at: 0, agy: [] };

  async function getModels(force) {
    let agyModels = liveModelsCache.agy;
    if (force || !agyModels.length || (Date.now() - liveModelsCache.at > 300000)) {
      try {
        agyModels = await fetchLiveModels();
        liveModelsCache = { at: Date.now(), agy: agyModels };
      } catch {
        agyModels = liveModelsCache.agy || [];
      }
    }
    const codexModels = readCodexCachedModels();
    const claudeModels = [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
      { id: 'opus', label: 'opus (Alias)' },
      { id: 'sonnet', label: 'sonnet (Alias)' },
      { id: 'haiku', label: 'haiku (Alias)' },
      { id: 'opusplan', label: 'opusplan (Plan→Exec)' }
    ];
    return {
      count: agyModels.length,
      models: agyModels,
      byBackend: {
        agy: agyModels.map((m) => ({ id: m.id || m, label: m.label || m.name || m.id || m })),
        codex: codexModels,
        'claude-code': claudeModels
      }
    };
  }

  return { start, close, recentUsage, refreshUsageCache, formatStatusFooter, getModels, readCodexQuota };
}

module.exports = { createQuota, parseUsageOutput, renderBar, formatTokensK };

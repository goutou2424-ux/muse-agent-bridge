'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const SUPPORTED_BACKENDS = ['agy', 'codex', 'claude-code'];

function normalizeBackend(raw, fallback = 'agy') {
  const v = String(raw || '').trim().toLowerCase();
  if (!v) return fallback;
  if (v === 'agy' || v === 'antigravity') return 'agy';
  if (v === 'codex' || v === 'openai-codex') return 'codex';
  if (v === 'claude' || v === 'claude-code' || v === 'claudecode') return 'claude-code';
  return fallback;
}

function resolveBinary(bin, env) {
  if (!bin) return null;
  if (bin.includes(path.sep)) {
    return fs.existsSync(bin) ? bin : null;
  }
  const pathEnv = (env && env.PATH) || process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function getBinaryVersion(binPath, args, env) {
  if (!binPath) return null;
  try {
    return execFileSync(binPath, args, {
      env,
      timeout: 3000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim().split(/\r?\n/)[0] || null;
  } catch {
    return null;
  }
}

function getBackendConfig(config = {}) {
  return {
    defaultBackend: normalizeBackend(config.defaultBackend || process.env.AGENT_BACKEND, 'agy'),
    agyBin: config.agyBin || process.env.AGY_BIN || 'agy',
    codexBin: config.codexBin || process.env.CODEX_BIN || 'codex',
    codexModel: config.codexModel || process.env.CODEX_MODEL || '',
    codexSandbox: config.codexSandbox || process.env.CODEX_SANDBOX || 'workspace-write',
    codexFullAuto: String(config.codexFullAuto ?? process.env.CODEX_FULL_AUTO ?? 'true').toLowerCase() !== 'false',
    codexExtraArgs: config.codexExtraArgs || process.env.CODEX_EXTRA_ARGS || '',
    claudeBin: config.claudeBin || process.env.CLAUDE_BIN || 'claude',
    claudeModel: config.claudeModel || process.env.CLAUDE_MODEL || '',
    claudePermissionMode: config.claudePermissionMode || process.env.CLAUDE_PERMISSION_MODE || ''
  };
}

function listBackends(config = {}, env = process.env) {
  const cfg = getBackendConfig(config);
  const agyPath = resolveBinary(cfg.agyBin, env);
  const codexPath = resolveBinary(cfg.codexBin, env);
  const claudePath = resolveBinary(cfg.claudeBin, env);

  return {
    default: cfg.defaultBackend,
    backends: {
      agy: {
        name: 'Antigravity CLI',
        available: Boolean(agyPath),
        bin: agyPath || cfg.agyBin,
        version: getBinaryVersion(agyPath, ['--version'], env),
        features: ['warm-session', 'stream-json', 'sse', 'attachments', 'mcp']
      },
      codex: {
        name: 'OpenAI Codex CLI',
        available: Boolean(codexPath),
        bin: codexPath || cfg.codexBin,
        version: getBinaryVersion(codexPath, ['--version'], env),
        sandbox: cfg.codexSandbox,
        features: ['exec-json', 'resume-thread', 'sse', 'images', 'mcp']
      },
      'claude-code': {
        name: 'Claude Code CLI',
        available: Boolean(claudePath),
        bin: claudePath || cfg.claudeBin,
        version: getBinaryVersion(claudePath, ['--version'], env),
        features: ['stream-json', 'resume-session', 'sse', 'mcp']
      }
    }
  };
}

function killChildTree(child) {
  if (!child || !child.pid) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch {}
  }
  setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
  }, 2000).unref();
}

function extractTextFromClaudeContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (!block) return '';
      if (typeof block === 'string') return block;
      if (block.type === 'text' && typeof block.text === 'string') return block.text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function runCodexTurn(opts) {
  const {
    prompt,
    conversationId,
    model,
    effort,
    workdir,
    files = [],
    timeoutSec = 900,
    env = process.env,
    config = {},
    onProgress,
    onDelta,
    onSpawn
  } = opts;

  const cfg = getBackendConfig(config);
  const bin = resolveBinary(cfg.codexBin, env) || cfg.codexBin;
  const args = ['exec'];

  if (conversationId) {
    args.push('resume', conversationId);
  }
  args.push('--json', '--skip-git-repo-check');

  if (!conversationId && cfg.codexSandbox) {
    args.push('-s', cfg.codexSandbox);
  } else if (conversationId && cfg.codexSandbox) {
    args.push('-c', `sandbox_mode="${String(cfg.codexSandbox).replace(/"/g, '')}"`);
  }
  if (cfg.codexFullAuto) {
    args.push('-c', 'approval_policy="never"');
  }

  const chosenModel = model || cfg.codexModel;
  if (chosenModel) {
    args.push('-m', chosenModel);
  }
  if (effort) {
    args.push('-c', `model_reasoning_effort="${String(effort).replace(/"/g, '')}"`);
  }
  if (workdir && !conversationId) {
    args.push('-C', workdir);
  }

  for (const f of files) {
    if (f && typeof f === 'string' && /\.(png|jpe?g|webp|gif)$/i.test(f) && fs.existsSync(f)) {
      args.push('-i', f);
    }
  }

  if (cfg.codexExtraArgs) {
    for (const tok of cfg.codexExtraArgs.split(/\s+/).filter(Boolean)) {
      args.push(tok);
    }
  }

  args.push('--', prompt);

  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(bin, args, {
      cwd: workdir || process.cwd(),
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    if (typeof onSpawn === 'function') onSpawn(child);

    let stdoutBuf = '';
    let stderrText = '';
    let threadId = conversationId || null;
    let finalReply = '';
    let usage = null;
    const steps = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child);
    }, Math.max(10, Number(timeoutSec) || 900) * 1000);

    const recordStep = (label, detail = '') => {
      const step = {
        at: new Date().toISOString(),
        label,
        detail: String(detail || '').slice(0, 200)
      };
      steps.push(step);
      if (typeof onProgress === 'function') {
        onProgress(step, steps);
      }
    };

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (ev.type === 'thread.started' && ev.thread_id) {
        threadId = ev.thread_id;
        recordStep('codex.thread', `thread=${threadId}`);
      } else if (ev.type === 'turn.started') {
        recordStep('codex.turn', 'Thinking...');
      } else if (ev.type === 'item.started' && ev.item) {
        const t = ev.item.type || 'item';
        if (t === 'command_execution') {
          recordStep('codex.command', ev.item.command || 'Running shell command');
        } else if (t === 'mcp_tool_call') {
          recordStep('codex.mcp', `${ev.item.server || 'mcp'}.${ev.item.tool || 'call'}`);
        } else if (t === 'reasoning') {
          recordStep('codex.reasoning', 'Reasoning...');
        }
      } else if (ev.type === 'item.completed' && ev.item) {
        const t = ev.item.type || '';
        if (t === 'agent_message' && typeof ev.item.text === 'string') {
          finalReply = ev.item.text;
          if (typeof onDelta === 'function') onDelta(finalReply);
        } else if (t === 'command_execution') {
          recordStep('codex.command.done', `${ev.item.command || ''} (exit=${ev.item.exit_code ?? '?'})`);
        } else if (t === 'mcp_tool_call') {
          recordStep('codex.mcp.done', `${ev.item.server || 'mcp'}.${ev.item.tool || 'call'}`);
        }
      } else if (ev.type === 'turn.completed' && ev.usage) {
        usage = {
          input_tokens: ev.usage.input_tokens || 0,
          cached_input_tokens: ev.usage.cached_input_tokens || 0,
          output_tokens: ev.usage.output_tokens || 0,
          reasoning_output_tokens: ev.usage.reasoning_output_tokens || 0
        };
      } else if (ev.type === 'error' || ev.type === 'turn.failed') {
        const msg = ev.message || (ev.error && ev.error.message) || JSON.stringify(ev);
        stderrText += `\n${msg}`;
      }
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        handleLine(line);
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrText += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      const durationSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
      if (timedOut) {
        return reject(Object.assign(new Error(`Codex timed out after ${timeoutSec}s`), { timedOut: true, steps, durationSec }));
      }
      if (code !== 0) {
        return reject(Object.assign(new Error(stderrText.trim() || `Codex exited with code ${code}`), { code, steps, durationSec, partialReply: finalReply.trim() }));
      }
      resolve({
        backend: 'codex',
        reply: finalReply.trim(),
        conversationId: threadId,
        usage,
        steps,
        durationSec,
        exitCode: code
      });
    });
  });
}

function runClaudeCodeTurn(opts) {
  const {
    prompt,
    conversationId,
    model,
    workdir,
    timeoutSec = 900,
    env = process.env,
    config = {},
    onProgress,
    onDelta,
    onSpawn
  } = opts;

  const cfg = getBackendConfig(config);
  const bin = resolveBinary(cfg.claudeBin, env) || cfg.claudeBin;
  const args = ['--output-format', 'stream-json', '--verbose'];

  if (conversationId) {
    args.push('--resume', conversationId);
  }
  const chosenModel = model || cfg.claudeModel;
  if (chosenModel) {
    args.push('--model', chosenModel);
  }
  if (cfg.claudePermissionMode) {
    args.push('--permission-mode', cfg.claudePermissionMode);
  }
  args.push('-p', '--', prompt);

  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(bin, args, {
      cwd: workdir || process.cwd(),
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    if (typeof onSpawn === 'function') onSpawn(child);

    let stdoutBuf = '';
    let stderrText = '';
    let sessionId = conversationId || null;
    let finalReply = '';
    let usage = null;
    const steps = [];
    let timedOut = false;
    let protocolError = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child);
    }, Math.max(10, Number(timeoutSec) || 900) * 1000);

    const recordStep = (label, detail = '') => {
      const step = { at: new Date().toISOString(), label, detail: String(detail || '').slice(0, 200) };
      steps.push(step);
      if (typeof onProgress === 'function') onProgress(step, steps);
    };

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (ev.session_id) sessionId = ev.session_id;
      if (ev.type === 'system' && ev.subtype === 'init') {
        recordStep('claude.init', `model=${ev.model || 'default'}`);
      } else if (ev.type === 'assistant' && ev.message) {
        const text = extractTextFromClaudeContent(ev.message.content);
        if (text) {
          finalReply = text;
          if (typeof onDelta === 'function') onDelta(finalReply);
        }
        if (Array.isArray(ev.message.content)) {
          for (const b of ev.message.content) {
            if (b && b.type === 'tool_use') {
              recordStep('claude.tool', b.name || 'tool_use');
            }
          }
        }
      } else if (ev.type === 'result') {
        if (typeof ev.result === 'string' && ev.result.trim()) {
          finalReply = ev.result.trim();
        }
        if (ev.usage) usage = ev.usage;
        if (ev.is_error) {
          protocolError = true;
          stderrText += `\n${ev.result || 'Claude Code returned an error'}`;
        }
      }
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        handleLine(line);
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrText += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      const durationSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
      if (timedOut) {
        return reject(Object.assign(new Error(`Claude Code timed out after ${timeoutSec}s`), { timedOut: true, steps, durationSec }));
      }
      if (code !== 0 || protocolError) {
        return reject(Object.assign(new Error(stderrText.trim() || `Claude Code exited with code ${code}`), { code, steps, durationSec, partialReply: finalReply.trim() }));
      }
      resolve({
        backend: 'claude-code',
        reply: finalReply.trim(),
        conversationId: sessionId,
        usage,
        steps,
        durationSec,
        exitCode: code
      });
    });
  });
}

async function runAdapterTurn(backend, opts) {
  const b = normalizeBackend(backend, 'agy');
  if (b === 'codex') return runCodexTurn(opts);
  if (b === 'claude-code') return runClaudeCodeTurn(opts);
  throw new Error(`Backend '${b}' is handled by the native agy engine`);
}

module.exports = {
  SUPPORTED_BACKENDS,
  normalizeBackend,
  resolveBinary,
  getBackendConfig,
  listBackends,
  runAdapterTurn,
  killChildTree
};

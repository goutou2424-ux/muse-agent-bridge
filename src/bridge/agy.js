'use strict';

function parseAgyJsonOutput(rawOutput) {
  const lines = String(rawOutput || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj && (typeof obj.response === 'string' || typeof obj.conversation_id === 'string')) {
          return obj;
        }
      } catch (_) {}
    }
  }
  return null;
}

function shortBasename(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  const parts = s.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || s;
}

function buildAgyToolStep(su) {
  const name = String(su.tool_name || (su.tool_info && su.tool_info.name) || '').trim();
  if (!name || name === 'update_steps' || name === 'update_focus') return null;
  const params = (su.tool_info && su.tool_info.parameters) || {};
  const output = su.tool_info && su.tool_info.output != null ? String(su.tool_info.output) : '';
  const isDone = String(su.state || '').toUpperCase() === 'DONE';
  const durationSec = typeof su.duration_seconds === 'number' ? Number(su.duration_seconds.toFixed(2)) : undefined;
  const id = su.step_index != null ? `agy-${su.step_index}` : undefined;

  let kind = 'tool';
  let target = name;
  let range = '';
  let detail = '';

  if (name === 'read_file' || name === 'view_file') {
    kind = 'read';
    const fp = params.Path || params.AbsolutePath || params.path || '';
    target = shortBasename(fp) || fp || 'file';
    const sLine = params.StartLine ?? params.start_line;
    const eLine = params.EndLine ?? params.end_line;
    if (sLine != null && eLine != null) range = `#L${sLine}-${eLine}`;
    else if (sLine != null) range = `#L${sLine}`;
    detail = output ? output.slice(0, 180) : fp;
  } else if (['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file'].includes(name)) {
    kind = 'edit';
    const fp = params.Path || params.TargetFile || params.path || '';
    target = shortBasename(fp) || fp || name;
    detail = output ? output.slice(0, 180) : fp;
  } else if (name === 'run_command') {
    kind = 'command';
    const summary = String(params.toolSummary || '').trim();
    const cmd = String(params.CommandLine || params.command || '').trim();
    target = summary || cmd.slice(0, 72) || 'shell command';
    detail = cmd ? `${cmd.slice(0, 260)}${output ? '\n' + output.slice(0, 240) : ''}` : output.slice(0, 240);
  } else if (['grep_search', 'find_by_name', 'search_web', 'list_dir'].includes(name)) {
    kind = 'search';
    target = String(params.Query || params.query || params.Pattern || params.DirectoryPath || name).slice(0, 72);
    detail = output.slice(0, 180);
  } else if (name === 'call_mcp_tool') {
    kind = 'mcp';
    target = `${params.ServerName || 'mcp'}.${params.ToolName || 'call'}`;
    detail = output.slice(0, 180);
  } else {
    detail = output ? output.slice(0, 180) : JSON.stringify(params).slice(0, 140);
  }

  return {
    ...(id ? { id } : {}),
    at: new Date().toISOString(),
    kind,
    target: String(target).slice(0, 100),
    range,
    detail: String(detail || '').slice(0, 320),
    state: isDone ? 'done' : 'running',
    ...(durationSec != null ? { durationSec } : {}),
    label: `agy.${kind}`,
  };
}

function upsertJobStep(job, step) {
  if (!Array.isArray(job.steps)) job.steps = [];
  if (step.id) {
    const idx = job.steps.findIndex((s) => s && s.id === step.id);
    if (idx !== -1) {
      job.steps[idx] = { ...job.steps[idx], ...step };
      return job.steps[idx];
    }
  }
  job.steps.push(step);
  if (job.steps.length > 60) job.steps = job.steps.slice(-60);
  return step;
}

function buildAgyArgs({ prompt, model, effort, conversationId, chat, warm }) {
  const args = warm
    ? ['--mode', 'auto', '--input-format', 'stream-json', '--output-format', 'stream-json', '-p=']
    : ['-p', prompt, '--mode', 'auto'];
  if (chat && !warm) args.push('--output-format', 'json');
  if (conversationId) args.push('--conversation', conversationId);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  return args;
}

module.exports = { parseAgyJsonOutput, buildAgyToolStep, upsertJobStep, buildAgyArgs };

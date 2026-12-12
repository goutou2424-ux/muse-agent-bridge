'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { tempDir, fakeCLI } = require('../helpers');
const { normalizeBackend, runAdapterTurn, listBackends } = require('../../src/adapters');
const { buildAgyArgs, buildAgyToolStep, upsertJobStep, parseAgyJsonOutput } = require('../../src/bridge/agy');

test('aliases and executable discovery use the selected environment', t => {
  assert.equal(normalizeBackend(' OPENAI-codex '), 'codex');
  assert.equal(normalizeBackend('ClaudeCode'), 'claude-code');
  assert.equal(normalizeBackend('Antigravity'), 'agy');
  assert.equal(normalizeBackend('unknown', 'codex'), 'codex');
  const dir = tempDir(t);
  const info = listBackends({}, { PATH: dir, AGY_BIN: fakeCLI(dir), AGENT_BACKEND: 'claude' });
  assert.equal(info.default, 'claude-code');
  assert.equal(info.backends.agy.version, 'fixture 1');
  assert.ok(!info.backends.codex.available);
});

test('native Antigravity builds cold, warm and resumed chat arguments', () => {
  assert.deepEqual(buildAgyArgs({ prompt: 'two words' }), ['-p', 'two words', '--mode', 'auto']);
  const config = { chat: true, prompt: 'question', conversationId: 'abc', model: 'm', effort: 'high' };
  assert.deepEqual(buildAgyArgs(config), ['-p', 'question', '--mode', 'auto', '--output-format', 'json',
    '--conversation', 'abc', '--model', 'm', '--effort', 'high']);
  assert.deepEqual(buildAgyArgs({ ...config, warm: true }), ['--mode', 'auto', '--input-format', 'stream-json',
    '--output-format', 'stream-json', '-p=', '--conversation', 'abc', '--model', 'm', '--effort', 'high']);
});

test('Antigravity selects the last response and updates bounded tool activity by step ID', () => {
  assert.deepEqual(parseAgyJsonOutput('banner\n{"response":"first"}\n{"response":"last"}\n{broken}\n{}'), { response: 'last' });
  assert.equal(parseAgyJsonOutput('{bad}'), null);
  const job = {};
  const step = { step_index: 0, tool_name: 'read_file', tool_info: { parameters: { Path: 'C:\\docs\\test.md', StartLine: 2, EndLine: 5 } } };
  upsertJobStep(job, buildAgyToolStep(step));
  upsertJobStep(job, buildAgyToolStep({ ...step, state: 'DONE', duration_seconds: 1.234 }));
  assert.equal(job.steps.length, 1);
  assert.equal(job.steps[0].target, 'test.md');
  assert.equal(job.steps[0].range, '#L2-5');
  assert.equal(job.steps[0].state, 'done');
  assert.equal(job.steps[0].durationSec, 1.23);
  assert.equal(buildAgyToolStep({ tool_name: 'update_focus' }), null);
  for (let i = 0; i < 65; i++) upsertJobStep(job, { id: String(i) });
  assert.equal(job.steps.length, 60);
  assert.equal(job.steps[0].id, '5');
});

async function adapter(t, backend, events, options = {}) {
  const workdir = tempDir(t);
  const bin = fakeCLI(workdir);
  const file = path.join(workdir, 'args.json');
  const image = path.join(workdir, 'a.png');
  fs.writeFileSync(image, '');
  const plans = [], deltas = [], progress = [];
  const result = await runAdapterTurn(backend, {
    workdir, prompt: '--literal prompt', files: [image, file, image + '.jpg'],
    env: { ARGV_FILE: file, EVENTS: JSON.stringify(events), CODEX_BIN: bin, CLAUDE_BIN: bin },
    onPlan: steps => plans.push(steps), onDelta: text => deltas.push(text),
    onProgress: step => progress.push(step), ...options
  });
  return { result, plans, deltas, progress, workdir, image, args: JSON.parse(fs.readFileSync(file)) };
}

test('Codex arguments preserve a literal prompt, skip non-images and select sandbox and model', async t => {
  const { args, image, workdir } = await adapter(t, 'codex', [], { effort: 'high', model: 'demo', config: { codexExtraArgs: '--color never' } });
  assert.deepEqual(args, ['exec', '--json', '--skip-git-repo-check', '-s', 'workspace-write', '-c', 'approval_policy="never"',
    '-m', 'demo', '-c', 'model_reasoning_effort="high"', '-C', workdir, '-i', image, '--color', 'never', '--', '--literal prompt']);
});

test('Codex resumes a thread, merges tool updates and parses plans, usage and the final JSON fragment', async t => {
  const item = { type: 'command_execution', id: 'one', command: 'echo hello' };
  const { args, plans, progress, deltas, result } = await adapter(t, 'codex', [
    { type: 'thread.started', thread_id: 'new-id' },
    { type: 'item.started', item },
    { type: 'item.completed', item: { ...item, exit_code: 1 } },
    { type: 'item.completed', item: { type: 'mcp_tool_call', server: 'memory', tool: 'list' } },
    { type: 'item.completed', item: { type: 'todo_list', items: [null, { text: 'one', completed: true }, { title: 'two', status: 'in_progress' }, { text: 'three' }] } },
    { type: 'item.completed', item: { type: 'agent_message', text: '完成' } },
    { type: 'turn.completed', usage: { input_tokens: 22 } }
  ], { conversationId: 'resume-id', config: { codexFullAuto: false } });
  assert.deepEqual(args.slice(0, 7), ['exec', 'resume', 'resume-id', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="workspace-write"']);
  assert.ok(!args.includes('-C') && !args.includes('approval_policy="never"'));
  assert.equal(result.conversationId, 'new-id');
  assert.equal(result.usage.input_tokens, 22);
  assert.deepEqual(deltas, ['完成']);
  assert.deepEqual(plans[0].map(p => p.status), ['done', 'in_progress', 'pending']);
  assert.equal(progress[1].state, 'running');
  assert.equal(result.steps.filter(s => s.kind === 'command').length, 1);
  assert.equal(result.steps[1].state, 'error');
  assert.equal(result.steps[2].target, 'memory.list');
});

test('Claude Code builds resume command and extracts text, TodoWrite, read ranges and shell activity', async t => {
  const { args, plans, deltas, result } = await adapter(t, 'claude', [
    { type: 'system', subtype: 'init', session_id: 'session' },
    { type: 'assistant', message: { content: [
      { type: 'text', text: 'first' }, 'second',
      { type: 'tool_use', name: 'TodoWrite', input: { todos: [{ content: 'a', status: 'completed' }, { title: 'b' }] } },
      { type: 'tool_use', name: 'Read', input: { file_path: '/docs/info', offset: 7, limit: 3 } },
      { type: 'tool_use', name: 'Bash', input: { command: 'pwd' } }
    ] } },
    { type: 'result', result: 'final', usage: { output_tokens: 7 } }
  ], { conversationId: 'original', model: 'sonnet', config: { claudePermissionMode: 'plan' } });
  assert.deepEqual(args, ['--output-format', 'stream-json', '--verbose', '--resume', 'original', '--model', 'sonnet',
    '--permission-mode', 'plan', '-p', '--', '--literal prompt']);
  assert.deepEqual(deltas, ['first\nsecond']);
  assert.equal(result.conversationId, 'session');
  assert.equal(result.reply, 'final');
  assert.equal(result.usage.output_tokens, 7);
  assert.deepEqual(plans[0], [{ title: 'a', status: 'done' }, { title: 'b', status: 'pending' }]);
  assert.equal(result.steps[1].range, '#L7-9');
  assert.equal(result.steps[2].kind, 'command');
});

test('protocol failures reject even on exit code zero', async t => {
  await assert.rejects(adapter(t, 'codex', [{ type: 'turn.failed', error: { message: 'turn failed' } }]), /turn failed/);
  await assert.rejects(adapter(t, 'claude-code', [{ type: 'result', is_error: true, result: 'bad response' }]), /bad response/);
});

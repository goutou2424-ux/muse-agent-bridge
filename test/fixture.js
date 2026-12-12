'use strict';

// An executable fixture for the three CLI protocols. No credentials or network.
const fs = require('node:fs');
const args = process.argv.slice(2);
const emit = obj => console.log(JSON.stringify(obj));
if (process.env.ARGV_FILE) fs.writeFileSync(process.env.ARGV_FILE, JSON.stringify(args));
if (args[0] === '--version') {
  console.log('fixture 1');
} else if (args[0] === 'usage') {
  console.log('Gemini Models Five Hour Limit Remaining 75% 2026-01-01T04:00:00Z');
} else if (args[0] === 'models') {
  console.log('test-model\tTest Model');
} else if (process.env.EVENTS) {
  // Include noise, a partial line across writes, and an unterminated last event.
  const data = JSON.parse(process.env.EVENTS).map(JSON.stringify).join('\r\n');
  process.stdout.write('banner\n{broken}\n' + data.slice(0, 9));
  setImmediate(() => process.stdout.write(data.slice(9)));
} else if (args.includes('--input-format')) {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const text = JSON.parse(line).message.content;
    emit({ event: 'init', conversation_id: 'warm-chat' });
    const step = step_update => emit({ event: 'step_update', step_update });
    step({ step_type: 'tool', tool_name: 'update_steps', tool_info: { parameters: {
      steps: [{ title: 'read', status: 'done' }, { title: 'write', status: 'other' }]
    } } });
    step({ step_type: 'tool', tool_name: 'update_focus', tool_info: { parameters: { focus: 'testing' } } });
    step({ step_type: 'tool', tool_name: 'read_file', step_index: 1 });
    step({ step_type: 'agent_response', text_delta: 'part' });
    if (text !== 'hold') emit({ event: 'result', result: {
      conversation_id: 'warm-chat', status: text === 'fail' ? 'ERROR' : 'SUCCESS',
      response: 'reply ' + text, usage: { input_tokens: 30, cache_read_tokens: 12 }
    } });
  });
} else if (args[0] === 'exec' && args.at(-1) === 'hold') {
  setInterval(() => {}, 1000);
} else if (args[0] === 'exec') {
  emit({ type: 'thread.started', thread_id: 'test-thread' });
  emit({ type: 'item.completed', item: { type: 'agent_message', text: args.at(-1) } });
} else if (args[1] === 'hold') {
  setInterval(() => {}, 1000);
} else {
  emit({ args, hasToken: Boolean(process.env.BRIDGE_TOKEN) });
}

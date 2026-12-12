'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../../src/ui.html'), 'utf8');
const script = new vm.Script(html.match(/<script>([\s\S]+)<\/script>/)[1]);

// Run the actual inline controller without starting the DOMContentLoaded network requests.
function ui() {
  const elements = new Map();
  function element() {
    return {
      value: '', children: [], events: {}, attributes: {},
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(key, fn) { this.events[key] = fn; },
      appendChild(child) { this.children.push(child); child.parent = this; },
      get childElementCount() { return this.children.length; },
      get firstElementChild() { return this.children[0]; },
      remove() { this.parent.children = this.parent.children.filter(c => c !== this); },
      matches() { return false; },
      setAttribute(k, v) { this.attributes[k] = v; }
    };
  }
  const context = vm.createContext({
    navigator: { language: 'en' }, localStorage: { getItem: () => null },
    document: {
      addEventListener() {}, createElement: element,
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
      }
    },
    setTimeout() {}, clearTimeout() {}
  });
  script.runInContext(context);
  const run = source => vm.runInContext(source, context);
  run(`
    token = 'local';
    const sent = [];
    renderQueueBanner = renderAttachments = () => {};
    sendChat = item => sent.push(item.prompt);
    $('chatBackend').value = 'codex';
    $('chatModel').value = 'initial';
    $('chatEffort').value = 'high';
    function submit(text) {
      $('chatPrompt').value = text;
      dispatchComposerSubmission();
    }
  `);
  return run;
}

test('streaming composer snapshots settings and sends one follow-up per successful completion', () => {
  const run = ui();
  run(`activeAbortController = {}; uploadedFiles = [{ path: '/test' }]; submit('one'); submit('two');`);
  assert.equal(run('sent.length'), 0);
  assert.equal(run("$('chatPrompt').value"), '');
  run(`$('chatModel').value = 'other'; activeAbortController = null; finishQueueTurn(currentChannel, true)`);
  assert.equal(run('sendingFollowUp.model'), 'initial');
  assert.equal(run('sendingFollowUp.files[0].path'), '/test');
  assert.equal(run('sent.join()'), 'one');
  run('finishQueueTurn(currentChannel, true)');
  assert.equal(run('sent.join()'), 'one,two');
  run('finishQueueTurn(currentChannel, true)');
  assert.equal(run('followUpQueue.length'), 0);
});

test('error or abort retains the failed item at the front and requires explicit resume', () => {
  const run = ui();
  run(`activeAbortController = {}; submit('retry'); submit('next'); activeAbortController = null;
    finishQueueTurn(currentChannel, true); finishQueueTurn(currentChannel, false);`);
  assert.equal(run('followUpQueue.length'), 2);
  assert.ok(run('pausedQueues.has(currentChannel)'));
  run('finishQueueTurn(currentChannel, true)');
  assert.equal(run('sent.join()'), 'retry');
  run('flushNextQueueItem(); finishQueueTurn(currentChannel, true)');
  assert.equal(run('sent.join()'), 'retry,retry,next');
});

test('switching channels never dispatches a hidden prompt and clearing affects only that channel', () => {
  const run = ui();
  run(`activeAbortController = {}; submit('keep'); currentChannel = 'other'; submit('a'); submit('b');
    removeQueueItem(followUpQueue[1].id); activeAbortController = null; finishQueueTurn('web-ui', true)`);
  assert.equal(run('sent.length'), 0);
  assert.equal(run('followUpQueue[1].prompt'), 'b');
  run('clearChannelQueue()');
  assert.equal(run('followUpQueue.map(q => q.prompt).join()'), 'keep');
});

test('toasts limit stack size, escape content, distinguish alerts and support manual dismissal', () => {
  const run = ui();
  const host = run(`for (let i = 0; i < 5; i++) showToast('ok'); showToast('<b>error</b>', 'err'); $('toastHost')`);
  assert.equal(host.childElementCount, 4);
  assert.equal(host.firstElementChild.attributes.role, 'status');
  const alert = host.children.at(-1);
  assert.equal(alert.attributes.role, 'alert');
  assert.match(alert.innerHTML, /&lt;b&gt;error/);
  const close = alert.firstElementChild;
  assert.equal(close.attributes['aria-label'], 'Dismiss notification');
  close.events.click();
  assert.equal(host.childElementCount, 3);
});

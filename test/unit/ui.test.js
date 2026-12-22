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

test('v0.5 UI removes stale hardcoded version/vars and wires unified model pill, edit/regenerate, and compare parallel flag', async () => {
  assert.ok(!html.includes('v0.2.2'), 'stale v0.2.2 removed');
  assert.ok(!html.includes('var(--text-1)'), 'undefined --text-1 removed');
  assert.match(html, /id="authOverlay"/);
  assert.match(html, /id="modelPillBtn"/);
  assert.match(html, /rel="manifest" href="\/ui\/manifest\.json"/);
  assert.match(html, /parallel:\s*true/);
  assert.match(html, /function attachToJobStream\(/);

  const run = ui();
  run(`
    $('chatBackend').value = 'codex';
    $('chatModel').value = 'gpt-6.3-astra';
    $('chatEffort').value = 'high';
    updateModelPillLabel();
  `);
  assert.match(run("$('modelPillText').textContent"), /Codex/);
  assert.match(run("$('modelPillText').textContent"), /High/);

  run(`editAndResendPrompt('retry this exact prompt');`);
  assert.equal(run("$('chatPrompt').value"), 'retry this exact prompt');

  run(`
    let regenPayload = null;
    sendChat = (arg) => { regenPayload = arg; };
    activeAbortController = null;
    $('chatPrompt').value = 'unsent draft';
    uploadedFiles = [{ path: '/keep-me.png' }];
    regeneratePrompt('regen me');
    globalThis.__regenPayload = regenPayload;
  `);
  assert.equal(run('globalThis.__regenPayload.prompt'), 'regen me');
  assert.equal(run('globalThis.__regenPayload.files.length'), 0);
  assert.equal(run("$('chatPrompt').value"), 'unsent draft');
  assert.equal(run('uploadedFiles.length'), 1);

  // Stale 401 ignored; open auth modal must not overwrite user typing.
  run(`
    let hidden = true;
    $('authOverlay').classList = {
      add(c) { if (c === 'hidden') hidden = true; },
      remove(c) { if (c === 'hidden') hidden = false; },
      contains(c) { return c === 'hidden' ? hidden : false; },
      toggle(c, v) { if (c === 'hidden') hidden = v === undefined ? !hidden : Boolean(v); }
    };
    authEpoch = 2;
    handleUnauthorized(1);
    globalThis.__hiddenAfterStale = hidden;
    handleUnauthorized(2);
    $('tokenInput').value = 'typing-new-tok';
    handleUnauthorized(2);
    globalThis.__typedTok = $('tokenInput').value;
  `);
  assert.equal(run('globalThis.__hiddenAfterStale'), true);
  assert.equal(run('globalThis.__typedTok'), 'typing-new-tok');

  // Switching channel during normal sendChat must not bump streamSeq.
  run(`
    streamSeq = 10;
    isAttachingStream = false;
    activeStreamReconnectTimer = null;
    activeAbortController = { abort() {} };
    loadChatHistory = () => {};
    renderChannelTabs = () => {};
    hideSelQuoteBar = () => {};
    localStorage.setItem = () => {};
    switchChannel('other-ch');
    globalThis.__seqAfterSwitch = streamSeq;
  `);
  assert.equal(run('globalThis.__seqAfterSwitch'), 10);

  // attachToJobStream must not preempt an active normal send on another channel.
  run(`
    let aborted = false;
    streamSeq = 20;
    authEpoch = 3;
    token = 'local';
    currentChannel = 'ch-b';
    activeChatChannel = 'ch-a';
    isAttachingStream = false;
    activeAbortController = { abort() { aborted = true; } };
    attachToJobStream({ id: 'job-b', status: 'running', chatChannel: 'ch-b' }, { channel: 'ch-b' });
    globalThis.__preemptAborted = aborted;
    globalThis.__preemptSeq = streamSeq;
  `);
  assert.equal(run('globalThis.__preemptAborted'), false);
  assert.equal(run('globalThis.__preemptSeq'), 20);

  // insertComparePrefix should not duplicate /compare when clicked twice.
  run(`
    switchTab = () => {};
    $('chatPrompt').value = '';
    insertComparePrefix();
    insertComparePrefix();
    globalThis.__cmpVal = $('chatPrompt').value;
  `);
  assert.equal(run('globalThis.__cmpVal'), '/compare ');

  // Product polish regression checks: natural title length (Unicode-safe), command palette grouping/recency, error callout, auth lock, diff highlight & SVG copy race safety.
  assert.equal(run(`extractNaturalTitle('Check why the nightly dream job dropped 4 ops')`), 'Check why the nightly dream job droppe…');
  assert.equal(run(`extractNaturalTitle('🚀'.repeat(40))`), '🚀'.repeat(38) + '…');
  run(`
    channels = ['older-ch', 'newest-ch', 'pinned-ch'];
    pinnedChannels = ['pinned-ch'];
    channelPreviews = { 'older-ch': { title: 'Old', ts: 1000 }, 'newest-ch': { title: 'New', ts: 9000 }, 'pinned-ch': { title: 'Pin', ts: 500 } };
    const entries = getCmdEntries();
    globalThis.__firstGroup = entries[0].group;
    globalThis.__chatOrder = entries.filter(e => e.group === 'chats').map(e => e.label);
  `);
  assert.equal(run('globalThis.__firstGroup'), 'actions');
  assert.equal(run("globalThis.__chatOrder.join('|')"), 'Pin|New|Old');
  assert.equal(run(`buildErrorCallout('boom').className`), 'reply-error-box');
  assert.equal(run(`buildErrorCallout('boom').attributes.role`), 'alert');
  assert.equal(run(`isInternalSystemJob({ chatChannel: 'abc-title-tmp' })`), true);
  assert.equal(run(`isInternalSystemJob({ chatChannel: 'optimize-dream' })`), false);

  // Stop mode updates sendBtn aria-label properly.
  run(`setSendingState(true); globalThis.__stopAria = $('sendBtn').attributes['aria-label']; setSendingState(false); globalThis.__sendAria = $('sendBtn').attributes['aria-label'];`);
  assert.equal(run('globalThis.__stopAria'), 'Stop generating');
  assert.equal(run('globalThis.__sendAria'), 'Send');

  // Unauthenticated closeAuthModal refuses dismissal unless forced; authenticated close resets password type.
  run(`
    let authHidden = false;
    $('authOverlay').classList = {
      add(c) { if (c === 'hidden') authHidden = true; },
      remove(c) { if (c === 'hidden') authHidden = false; },
      contains(c) { return c === 'hidden' ? authHidden : false; },
      toggle(c, v) { if (c === 'hidden') authHidden = v === undefined ? !authHidden : Boolean(v); }
    };
    token = '';
    isAuthed = false;
    closeAuthModal();
    globalThis.__closedWhileUnauth = authHidden;
    token = 'local';
    isAuthed = true;
    $('tokenInput').type = 'text';
    closeAuthModal();
    globalThis.__closedWhileAuth = authHidden;
    globalThis.__tokTypeAfterClose = $('tokenInput').type;
  `);
  assert.equal(run('globalThis.__closedWhileUnauth'), false);
  assert.equal(run('globalThis.__closedWhileAuth'), true);
  assert.equal(run('globalThis.__tokTypeAfterClose'), 'password');

  // Error diagnosis must not misclassify 'blocked' as file lock contention.
  assert.ok(!/lock/i.test(run(`diagnoseErrorHint('Request blocked by upstream policy')`)));
  assert.match(run(`diagnoseErrorHint('simulated timeout while acquiring .flock')`), /timed out|lock/i);

  // Thinking timeline filters out placeholder session/thinking steps on finish and clears running state.
  run(`
    const cleaned = getCleanFinishedSteps([
      { kind: 'think', target: 'Codex Session', state: 'done' },
      { kind: 'think', target: 'Thinking...', state: 'running' },
      { kind: 'read', target: 'memory-dream.js', state: 'running' }
    ]);
    globalThis.__cleanLen = cleaned.length;
    globalThis.__cleanState = cleaned[0] && cleaned[0].state;
    const cleanedFailed = getCleanFinishedSteps([
      { kind: 'read', target: 'a.js', state: 'done' },
      { kind: 'command', target: 'npm test', state: 'running' },
      { kind: 'edit', target: 'b.js', state: 'failed' }
    ], false);
    globalThis.__failStates = cleanedFailed.map(x => x.state).join('|');
    globalThis.__onlyPlaceholders = getCleanFinishedSteps([{ kind: 'think', target: 'Codex Session' }, { kind: 'think', target: 'Thinking...' }]).length;
  `);
  assert.equal(run('globalThis.__cleanLen'), 1);
  assert.equal(run('globalThis.__cleanState'), 'done');
  assert.equal(run('globalThis.__failStates'), 'done|error|failed');
  assert.equal(run('globalThis.__onlyPlaceholders'), 0);
  assert.match(run(`buildQuotaCellHtml(80)`), /80%/);
  assert.match(run(`buildQuotaCellHtml(null)`), /—/);

  // Rapid repeated copyText clicks preserve original SVG icon without timer race.
  const copyRestored = await (async () => {
    const timers = new Map();
    let tid = 0;
    const ctx = vm.createContext({
      navigator: { language: 'en', clipboard: { writeText: async () => {} } },
      localStorage: { getItem: () => null },
      document: {
        addEventListener() {},
        createElement: () => ({ classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, addEventListener() {}, appendChild() {}, children: [] }),
        getElementById: () => ({ classList: { add() {}, remove() {}, toggle() {} }, appendChild() {}, children: [], childElementCount: 0 })
      },
      setTimeout(fn) { const id = ++tid; timers.set(id, fn); return id; },
      clearTimeout(id) { timers.delete(id); }
    });
    script.runInContext(ctx);
    const btn = {
      innerHTML: '<svg id="orig"></svg>',
      classList: { add() {}, remove() {} },
      querySelector: (s) => (s === 'svg' ? {} : null)
    };
    ctx.__btn = btn;
    vm.runInContext(`showToast = () => {}; copyText(__btn, 'abc');`, ctx);
    await new Promise(r => setImmediate(r));
    vm.runInContext(`copyText(__btn, 'abc');`, ctx);
    await new Promise(r => setImmediate(r));
    for (const fn of Array.from(timers.values())) fn();
    return btn.innerHTML;
  })();
  assert.equal(copyRestored, '<svg id="orig"></svg>');
});

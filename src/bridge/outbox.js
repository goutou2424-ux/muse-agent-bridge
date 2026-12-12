'use strict';

const fs = require('node:fs');
const { atomicWriteJson } = require('./files');
const { json, readBody } = require('./http');

function createOutbox({ OUTBOX_FILE, NOTIFY_DEFAULT_TITLE, NOTIFY_DEFAULT_SOURCE }) {
  function loadOutbox() {
    try {
      if (fs.existsSync(OUTBOX_FILE)) {
        const data = JSON.parse(fs.readFileSync(OUTBOX_FILE, 'utf8'));
        if (data && Array.isArray(data.messages)) {
          return {
            nextId: Number(data.nextId) || (data.messages.reduce((m, x) => Math.max(m, Number(x.id) || 0), 0) + 1),
            messages: data.messages
          };
        }
      }
    } catch (_) {}
    return { nextId: 1, messages: [] };
  }

  const outbox = loadOutbox();
  const outboxWaiters = new Set();

  function wakeOutboxWaiters() {
    for (const wake of Array.from(outboxWaiters)) {
      wake();
    }
  }

  function saveOutbox() {
    try {
      atomicWriteJson(OUTBOX_FILE, outbox);
    } catch (e) {
      console.error('Failed to save outbox:', e.message);
    }
  }

  function sinceId(since) {
    const messages = outbox.messages.filter((m) => m.id > since);
    const latestId = outbox.messages.length ? outbox.messages[outbox.messages.length - 1].id : 0;
    return { latest_id: latestId, count: messages.length, messages };
  }

  function notify(parsed) {
    const title = String(parsed.title || '').trim();
    const message = String(parsed.message || '').trim();
    const validLevels = ['info', 'warn', 'alert'];
    const level = validLevels.includes(parsed.level) ? parsed.level : 'info';
    if (!title && !message) {
      throw new Error('Missing title or message');
    }
    const item = {
      id: outbox.nextId++,
      title: title || NOTIFY_DEFAULT_TITLE,
      message,
      level,
      source: String(parsed.source || NOTIFY_DEFAULT_SOURCE),
      createdAt: new Date().toISOString()
    };
    outbox.messages.push(item);
    if (outbox.messages.length > 200) {
      outbox.messages = outbox.messages.slice(-200);
    }
    saveOutbox();
    wakeOutboxWaiters();
    return item;
  }

  async function handleOutbox(req, res, url) {
    if (req.method === 'GET' && url.pathname === '/outbox') {
      const since = Math.max(Number(url.searchParams.get('since') || 0) || 0, 0);
      const waitSec = Math.min(Math.max(Number(url.searchParams.get('wait') || 0) || 0, 0), 55);
      const buildPayload = () => sinceId(since);
      const immediate = buildPayload();
      if (immediate.count > 0 || waitSec <= 0) {
        return json(res, 200, immediate);
      }
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        outboxWaiters.delete(finish);
        if (!res.writableEnded) {
          json(res, 200, buildPayload());
        }
      };
      const timer = setTimeout(finish, waitSec * 1000);
      outboxWaiters.add(finish);
      res.on('close', () => {
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          outboxWaiters.delete(finish);
        }
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/notify') {
      try {
        const raw = await readBody(req);
        const parsed = raw ? JSON.parse(raw) : {};
        const item = notify(parsed);
        return json(res, 200, { ok: true, item });
      } catch (e) {
        return json(res, (e && e.statusCode) || 400, { error: String(e.message || e) });
      }
    }
    return false;
  }

  return { sinceId, notify, handleOutbox, close: wakeOutboxWaiters };
}

module.exports = { createOutbox };

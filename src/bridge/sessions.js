'use strict';

const fs = require('node:fs');
const { atomicWriteJson } = require('./files');

function createSessions({ CHAT_SESSION_FILE }) {
  function loadChatSessions() {
    try {
      if (fs.existsSync(CHAT_SESSION_FILE)) {
        const data = JSON.parse(fs.readFileSync(CHAT_SESSION_FILE, 'utf8'));
        if (data && typeof data === 'object') return data;
      }
    } catch (_) {}
    return {};
  }

  function saveChatSessions(sessions) {
    try {
      atomicWriteJson(CHAT_SESSION_FILE, sessions);
    } catch (e) {
      console.error('Failed to save chat sessions:', e.message);
    }
  }

  return { loadChatSessions, saveChatSessions };
}

module.exports = { createSessions };

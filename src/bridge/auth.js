'use strict';

const crypto = require('node:crypto');

function safeTokenEqual(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a || ''), 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(String(b || ''), 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function authorized(req, url, token) {
  const auth = req.headers['x-token']
    || (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '')
    || (url.pathname.endsWith('/stream') ? (url.searchParams.get('token') || '') : '');
  return safeTokenEqual(auth, token);
}

module.exports = { authorized, safeTokenEqual };

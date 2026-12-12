'use strict';

const http = require('node:http');
const https = require('node:https');

function json(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        req.pause();
        const err = new Error(`Body too large (limit ${maxBytes} bytes)`);
        err.statusCode = 413;
        return reject(err);
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function checkChromeCdp(CHROME_CDP_URL) {
  if (!CHROME_CDP_URL) return Promise.resolve(null);
  const client = CHROME_CDP_URL.startsWith('https://') ? https : http;
  return new Promise((resolve) => {
    const req = client.get(`${CHROME_CDP_URL}/json/version`, { timeout: 2000 }, (r) => {
      let data = '';
      r.on('data', (c) => (data += c));
      r.on('end', () => resolve(r.statusCode === 200));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function requestListener(handleRequest) {
  return async (req, res) => {
    try {
      await handleRequest(req, res);
    } catch (e) {
      if (!res.headersSent) {
        const status = (e && e.statusCode) || (e instanceof URIError ? 400 : 500);
        json(res, status, { error: String((e && e.message) || e) });
      } else if (!res.writableEnded && !res.destroyed) {
        try { res.end(); } catch (_) {}
      }
    }
  };
}

module.exports = { json, readBody, checkChromeCdp, requestListener };

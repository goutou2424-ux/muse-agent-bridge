'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { json, readBody } = require('./http');

function createUploads({ UPLOADS_DIR }) {
  const UPLOADS_REAL_DIR = fs.realpathSync(UPLOADS_DIR);
  function resolveSafeUploadPath(inputPathOrName, isBasename = false) {
    try {
      const target = isBasename
        ? path.join(UPLOADS_REAL_DIR, path.basename(String(inputPathOrName || '')))
        : path.resolve(String(inputPathOrName || ''));
      if (!fs.existsSync(target)) return null;
      const real = fs.realpathSync(target);
      if (!real.startsWith(UPLOADS_REAL_DIR + path.sep)) return null;
      const st = fs.statSync(real);
      if (!st.isFile()) return null;
      return real;
    } catch {
      return null;
    }
  }

  async function handleUploads(req, res, url) {
    if (req.method === 'POST' && url.pathname === '/upload') {
      try {
        const raw = await readBody(req, 28 * 1024 * 1024);
        const parsed = raw ? JSON.parse(raw) : {};
        const origName = String(parsed.filename || 'file.bin').trim() || 'file.bin';
        const mimeType = String(parsed.mimeType || 'application/octet-stream').trim();
        const b64 = String(parsed.dataBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
        if (!b64) return json(res, 400, { error: 'Missing dataBase64' });
        const buf = Buffer.from(b64, 'base64');
        if (!buf.length) return json(res, 400, { error: 'Empty file' });
        const ext = path.extname(origName).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12);
        const base = path.basename(origName, path.extname(origName)).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_').slice(0, 40) || 'upload';
        const savedName = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${base}${ext}`;
        const fullPath = path.join(UPLOADS_DIR, savedName);
        fs.writeFileSync(fullPath, buf);
        return json(res, 200, {
          ok: true,
          path: fullPath,
          savedName,
          filename: origName,
          mimeType,
          size: buf.length,
          url: `/uploads/${encodeURIComponent(savedName)}`
        });
      } catch (e) {
        return json(res, (e && e.statusCode) || 400, { error: String(e.message || e) });
      }
    }

    if (req.method === 'GET' && url.pathname.startsWith('/uploads/')) {
      const savedName = path.basename(decodeURIComponent(url.pathname.slice('/uploads/'.length)));
      const fullPath = resolveSafeUploadPath(savedName, true);
      if (!fullPath) {
        return json(res, 404, { error: 'Upload not found' });
      }
      const ext = path.extname(savedName).toLowerCase();
      const mimeMap = {
        '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
        '.webp': 'image/webp', '.gif': 'image/gif', '.pdf': 'application/pdf',
        '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8'
      };
      res.writeHead(200, {
        'Content-Type': mimeMap[ext] || 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff'
      });
      const stream = fs.createReadStream(fullPath);
      stream.on('error', () => {
        if (!res.writableEnded && !res.destroyed) res.end();
      });
      stream.pipe(res);
      return;
    }
    return false;
  }

  return { resolveSafeUploadPath, handleUploads };
}

module.exports = { createUploads };

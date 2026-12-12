'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { createConfig } = require('../src/bridge/config');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function settings(t, extra = {}) {
  const dir = tempDir(t);
  const config = createConfig({
    DATA_DIR: dir, HOME: dir, BRIDGE_TOKEN: randomUUID(), ...extra
  });
  for (const folder of [config.JOBS_DIR, config.LEDGERS_DIR, config.UPLOADS_DIR]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  return config;
}

function fakeCLI(dir) {
  const bin = path.join(dir, 'test-cli');
  fs.writeFileSync(bin, '#!' + process.execPath + '\n' + fs.readFileSync(path.join(__dirname, 'fixture.js')), { mode: 0o700 });
  return bin;
}

module.exports = { tempDir, settings, fakeCLI };

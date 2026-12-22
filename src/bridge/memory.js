'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { withFileLock } = require('./files');
const { atomicWriteFile } = require('../memory-privacy');
const { json, readBody } = require('./http');
const { redactSensitiveData } = require('./redaction');

function createMemory({ MEMORY_FILE, DATA_DIR, MEMORY_ARCHIVE_FILE, DREAM_STATE_FILE, DREAM_PENDING_FILE }, runMemoryDistill, runMemoryDream) {
  function recoverPendingDreamLocked() {
    const baseDir = DATA_DIR || path.dirname(MEMORY_FILE);
    const pendingFile = path.resolve(DREAM_PENDING_FILE || path.join(baseDir, 'dream-pending.json'));
    if (!fs.existsSync(pendingFile)) return;
    const { recoverPendingTransaction } = require('../dream');
    const summary = {};
    const rec = recoverPendingTransaction({
      memoryFile: MEMORY_FILE,
      archiveFile: path.resolve(MEMORY_ARCHIVE_FILE || path.join(baseDir, 'memory-archive.jsonl')),
      stateFile: path.resolve(DREAM_STATE_FILE || path.join(baseDir, 'dream-state.json')),
      pendingFile
    }, summary);
    if (rec.status === 'ambiguous') {
      throw new Error(`Ambiguous pending dream transaction (${rec.txId || 'unknown'}); refusing to write memory.json`);
    }
  }
  function loadMemoryGraph() {
    const entities = [];
    const relations = [];
    try {
      if (fs.existsSync(MEMORY_FILE)) {
        const lines = fs.readFileSync(MEMORY_FILE, 'utf8').split(/\r?\n/).filter((l) => l.trim());
        for (const line of lines) {
          const obj = JSON.parse(line);
          if (obj.type === 'entity') {
            entities.push({
              name: obj.name,
              entityType: obj.entityType || 'Note',
              observations: Array.isArray(obj.observations) ? obj.observations : []
            });
          } else if (obj.type === 'relation') {
            relations.push({
              from: obj.from,
              to: obj.to,
              relationType: obj.relationType
            });
          }
        }
      }
    } catch (e) {
      throw new Error('Failed to load memory.json: ' + e.message);
    }
    return { entities, relations };
  }

  function saveMemoryGraph(graph) {
    const lines = [
      ...graph.entities.map((e) => JSON.stringify({ type: 'entity', ...e })),
      ...graph.relations.map((r) => JSON.stringify({ type: 'relation', ...r }))
    ];
    atomicWriteFile(MEMORY_FILE, lines.join('\n') + '\n');
  }

  function observe(entityName, entityType, observations) {
    return withFileLock(MEMORY_FILE, () => {
      recoverPendingDreamLocked();
      const graph = loadMemoryGraph();
      let entity = graph.entities.find((e) => e.name === entityName);
      if (!entity) {
        entity = { name: entityName, entityType, observations: [] };
        graph.entities.push(entity);
      }
      const added = [];
      for (const value of observations) {
        const obs = redactSensitiveData(value);
        if (!entity.observations.includes(obs)) {
          entity.observations.push(obs);
          added.push(obs);
        }
      }
      if (added.length > 0) saveMemoryGraph(graph);
      return { added, totalObservations: entity.observations.length };
    });
  }

  function relate(from, to, relationType) {
    return withFileLock(MEMORY_FILE, () => {
      recoverPendingDreamLocked();
      const graph = loadMemoryGraph();
      const exists = graph.relations.some((r) => r.from === from && r.to === to && r.relationType === relationType);
      if (!exists) {
        graph.relations.push({ from, to, relationType });
        saveMemoryGraph(graph);
      }
      return !exists;
    });
  }

  async function handleMemory(req, res, url) {
    if (req.method === 'GET' && url.pathname === '/memory') {
      try {
        const graph = loadMemoryGraph();
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        if (!q) {
          return json(res, 200, graph);
        }
        const entities = graph.entities.filter(
          (e) =>
            e.name.toLowerCase().includes(q) ||
            e.entityType.toLowerCase().includes(q) ||
            e.observations.some((o) => String(o).toLowerCase().includes(q))
        );
        const names = new Set(entities.map((e) => e.name));
        const relations = graph.relations.filter((r) => names.has(r.from) || names.has(r.to));
        return json(res, 200, { query: q, entities, relations });
      } catch (e) {
        return json(res, 500, { error: String(e.message || e) });
      }
    }

    if (req.method === 'POST' && url.pathname === '/memory/observe') {
      try {
        const raw = await readBody(req);
        const parsed = raw ? JSON.parse(raw) : {};
        const entityName = String(parsed.entityName || parsed.name || '').trim();
        const entityType = String(parsed.entityType || 'Note').trim();
        const rawObs = Array.isArray(parsed.observations)
          ? parsed.observations
          : (parsed.observation ? [parsed.observation] : []);
        const observations = rawObs.map((s) => String(s).trim()).filter(Boolean);
        if (!entityName || !observations.length) {
          return json(res, 400, { error: 'Missing entityName or observations' });
        }
        const result = observe(entityName, entityType, observations);
        return json(res, 200, { ok: true, entityName, ...result });
      } catch (e) {
        return json(res, (e && e.statusCode) || 400, { error: String(e.message || e) });
      }
    }

    if (req.method === 'POST' && url.pathname === '/memory/relation') {
      try {
        const raw = await readBody(req);
        const parsed = raw ? JSON.parse(raw) : {};
        const from = String(parsed.from || '').trim();
        const to = String(parsed.to || '').trim();
        const relationType = String(parsed.relationType || '').trim();
        if (!from || !to || !relationType) {
          return json(res, 400, { error: 'Missing from, to, or relationType' });
        }
        const added = relate(from, to, relationType);
        return json(res, 200, { ok: true, added, relation: { from, to, relationType } });
      } catch (e) {
        return json(res, (e && e.statusCode) || 400, { error: String(e.message || e) });
      }
    }

    if (req.method === 'POST' && url.pathname === '/memory/dream') {
      if (!runMemoryDream) {
        return json(res, 501, { error: 'memory-dream module not loaded' });
      }
      let parsed;
      try {
        const raw = await readBody(req);
        parsed = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return json(res, 400, { ok: false, error: 'Request body must be a JSON object' });
        }
      } catch (e) {
        return json(res, (e && e.statusCode) || 400, { ok: false, error: String(e.message || e) });
      }
      for (const field of ['dryRun', 'callApi', 'force']) {
        if (parsed[field] !== undefined && typeof parsed[field] !== 'boolean') {
          return json(res, 400, { ok: false, error: `Field "${field}" must be a boolean` });
        }
      }
      if (parsed.entity !== undefined && typeof parsed.entity !== 'string') {
        return json(res, 400, { ok: false, error: 'Field "entity" must be a string' });
      }
      try {
        const opts = {
          dryRun: parsed.dryRun === true,
          callApi: parsed.callApi === true,
          force: parsed.force === true
        };
        if (typeof parsed.entity === 'string' && parsed.entity.trim()) {
          opts.entity = parsed.entity.trim();
        }
        const result = await runMemoryDream(opts);
        return json(res, result && result.ok === false ? 500 : 200, result);
      } catch (e) {
        return json(res, (e && e.statusCode) || 500, { ok: false, error: String(e.message || e) });
      }
    }

    if (req.method === 'POST' && url.pathname === '/memory/distill') {
      if (!runMemoryDistill) {
        return json(res, 501, { error: 'memory-distill module not loaded' });
      }
      try {
        const raw = await readBody(req);
        const parsed = raw ? JSON.parse(raw) : {};
        const dryRun = parsed.dryRun === true;
        const lookbackHours = Number(parsed.lookbackHours) || 24;
        if (parsed.codexOnly === true) {
          try {
            const codexRes = await runMemoryDistill({ dryRun, lookbackHours, reason: 'api', codexOnly: true });
            if (codexRes && typeof codexRes === 'object') {
              delete codexRes.added;
              codexRes.source = 'codex';
            }
            return json(res, 200, codexRes);
          } catch (ce) {
            return json(res, 500, { ok: false, source: 'codex', error: 'Codex distillation failed: ' + (ce && ce.name ? ce.name : 'Error') });
          }
        }
        const result = await runMemoryDistill({ dryRun, lookbackHours, reason: 'api' });
        if (parsed.includeCodex !== false) {
          try {
            const codexRes = await runMemoryDistill({ dryRun, lookbackHours, reason: 'api', codexOnly: true });
            if (codexRes && typeof codexRes === 'object' && codexRes.reason !== 'codex_disabled') {
              delete codexRes.added;
              codexRes.source = 'codex';
              result.codex = codexRes;
            }
          } catch (ce) {
            result.codex = { ok: false, source: 'codex', error: 'Codex distillation failed: ' + (ce && ce.name ? ce.name : 'Error') };
          }
        }
        return json(res, 200, result);
      } catch (e) {
        return json(res, 500, { error: String(e.message || e) });
      }
    }
    return false;
  }

  return { loadMemoryGraph, observe, relate, handleMemory };
}

module.exports = { createMemory };

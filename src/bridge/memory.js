'use strict';

const fs = require('node:fs');
const { withFileLock } = require('./files');
const { json, readBody } = require('./http');
const { redactSensitiveData } = require('./redaction');

function createMemory({ MEMORY_FILE }, runMemoryDistill) {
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
    const tmpFile = `${MEMORY_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmpFile, lines.join('\n') + '\n', 'utf8');
    fs.renameSync(tmpFile, MEMORY_FILE);
  }

  function observe(entityName, entityType, observations) {
    return withFileLock(MEMORY_FILE, () => {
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

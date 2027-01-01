'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');

const SCHEMA = 1;
const MAX_ENTRIES = 60000;
const MAX_FILE_BYTES = 16 * 1024 * 1024;

function normalizeRoot(root) {
  const resolved = path.resolve(root);
  try { return fs.realpathSync(resolved); } catch { return resolved; }
}

function insideRoot(rootWithSep, candidate) {
  return candidate.startsWith(rootWithSep);
}

function createResolveCache({ runtimeRoot, cachePath, cacheKey, enabled = true }) {
  if (!enabled || !runtimeRoot || !cachePath || !cacheKey) {
    return {
      active: false,
      lookup: () => null,
      record: () => {},
      flush: () => ({ written: false, entries: 0 }),
      stats: () => ({ active: false, hits: 0, misses: 0, entries: 0 })
    };
  }
  const canonicalRoot = normalizeRoot(runtimeRoot);
  const rootWithSep = canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep;
  const entries = new Map();
  let dirty = false;
  let hits = 0;
  let misses = 0;

  try {
    const stat = fs.lstatSync(cachePath);
    if (!stat.isSymbolicLink() && stat.isFile() && stat.size > 0 && stat.size <= MAX_FILE_BYTES) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (parsed && parsed.schema === SCHEMA && parsed.key === cacheKey && parsed.entries && typeof parsed.entries === 'object') {
        for (const [k, value] of Object.entries(parsed.entries)) {
          if (Array.isArray(value) && typeof value[0] === 'string' && value[0].length > 0 && !value[0].startsWith('..') && !path.isAbsolute(value[0])) {
            entries.set(k, value);
          }
        }
      }
    }
  } catch {
    // Missing, oversized or corrupt cache: start cold.
  }

  function parentToRel(parentURL) {
    if (typeof parentURL !== 'string' || !parentURL.startsWith('file://')) return null;
    try {
      const p = fileURLToPath(parentURL);
      if (!insideRoot(rootWithSep, p)) return null;
      return p.slice(rootWithSep.length).split(path.sep).join('/');
    } catch { return null; }
  }

  function conditionsTag(conditions) {
    if (!Array.isArray(conditions) || conditions.length === 0) return '';
    return conditions.join(',');
  }

  function makeKey(specifier, parentRel, conditions) {
    return parentRel + '\0' + specifier + '\0' + conditionsTag(conditions);
  }

  function lookup(specifier, context) {
    if (typeof specifier !== 'string' || !specifier || specifier.startsWith('node:') || specifier.startsWith('data:')) return null;
    const parentRel = parentToRel(context?.parentURL);
    if (!parentRel) return null;
    const key = makeKey(specifier, parentRel, context?.conditions);
    const hit = entries.get(key);
    if (!hit) { misses++; return null; }
    hits++;
    const full = path.join(canonicalRoot, hit[0]);
    const url = pathToFileURL(full).href;
    const out = { url, shortCircuit: true };
    if (typeof hit[1] === 'string' && hit[1]) out.format = hit[1];
    return out;
  }

  function record(specifier, context, resolved) {
    if (entries.size >= MAX_ENTRIES || !resolved || typeof resolved.url !== 'string' || !resolved.url.startsWith('file://')) return;
    if (typeof specifier !== 'string' || !specifier || specifier.startsWith('node:') || specifier.startsWith('data:')) return;
    const parentRel = parentToRel(context?.parentURL);
    if (!parentRel) return;
    let targetPath;
    try { targetPath = fileURLToPath(resolved.url); } catch { return; }
    if (!insideRoot(rootWithSep, targetPath)) return;
    const rel = targetPath.slice(rootWithSep.length).split(path.sep).join('/');
    if (!rel || rel.startsWith('..')) return;
    const key = makeKey(specifier, parentRel, context?.conditions);
    const next = resolved.format ? [rel, String(resolved.format)] : [rel];
    const prev = entries.get(key);
    if (prev && prev[0] === next[0] && prev[1] === next[1]) return;
    entries.set(key, next);
    dirty = true;
  }

  function flush() {
    if (!dirty || entries.size === 0) return { written: false, entries: entries.size };
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      const payload = JSON.stringify({
        schema: SCHEMA,
        key: cacheKey,
        entries: Object.fromEntries(entries)
      });
      const tmp = cachePath + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, payload);
      fs.renameSync(tmp, cachePath);
      dirty = false;
      return { written: true, entries: entries.size };
    } catch {
      return { written: false, entries: entries.size };
    }
  }

  return {
    active: true,
    lookup,
    record,
    flush,
    stats: () => ({ active: true, hits, misses, entries: entries.size })
  };
}

module.exports = { createResolveCache };
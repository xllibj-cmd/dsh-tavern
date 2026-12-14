'use strict';

const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

function normalizePathArg(input) {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object' && input.protocol === 'file:') {
    try { return fileURLToPath(input); } catch { return null; }
  }
  return null;
}

function installFsProbeCache(runtimeRoot, { enabled = true } = {}) {
  if (!enabled || !runtimeRoot) {
    return { active: false, uninstall: () => {}, stats: () => ({ active: false, hits: 0, misses: 0 }) };
  }
  const canonicalRoot = (() => {
    const resolved = path.resolve(runtimeRoot);
    try { return fs.realpathSync(resolved); } catch { return resolved; }
  })();
  const rootWithSep = canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep;
  const origExistsSync = fs.existsSync;
  const origStatSync = fs.statSync;
  const origLstatSync = fs.lstatSync;
  const origRealpathSync = fs.realpathSync;

  const existsMap = new Map();
  const statMap = new Map();
  const lstatMap = new Map();
  const realpathMap = new Map();
  const MAX_KEYS = 80000;
  let installed = true;
  let hits = 0;
  let misses = 0;

  const inScope = (raw) => {
    const p = normalizePathArg(raw);
    if (!p || !path.isAbsolute(p)) return null;
    if (p === canonicalRoot || p.startsWith(rootWithSep)) return p;
    return null;
  };

  fs.existsSync = function cachedExistsSync(filePath) {
    const key = inScope(filePath);
    if (!key) return origExistsSync.call(fs, filePath);
    const cached = existsMap.get(key);
    if (cached !== undefined) { hits++; return cached; }
    misses++;
    const result = origExistsSync.call(fs, filePath);
    if (existsMap.size < MAX_KEYS) existsMap.set(key, result);
    return result;
  };

  fs.statSync = function cachedStatSync(filePath, options) {
    if (options && options.bigint) return origStatSync.call(fs, filePath, options);
    const key = inScope(filePath);
    if (!key) return origStatSync.call(fs, filePath, options);
    const cached = statMap.get(key);
    if (cached !== undefined) {
      hits++;
      if (cached.error) {
        if (options && options.throwIfNoEntry === false && cached.error.code === 'ENOENT') return undefined;
        throw cached.error;
      }
      return cached.value;
    }
    misses++;
    try {
      const value = origStatSync.call(fs, filePath, options);
      if (value === undefined && options && options.throwIfNoEntry === false) {
        const err = Object.assign(new Error('ENOENT: no such file or directory, stat ' + key), { code: 'ENOENT', errno: -2, syscall: 'stat', path: key });
        if (statMap.size < MAX_KEYS) statMap.set(key, { error: err });
        return undefined;
      }
      if (statMap.size < MAX_KEYS) statMap.set(key, { value });
      return value;
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR') && statMap.size < MAX_KEYS) {
        statMap.set(key, { error });
      }
      throw error;
    }
  };

  fs.lstatSync = function cachedLstatSync(filePath, options) {
    if (options && options.bigint) return origLstatSync.call(fs, filePath, options);
    const key = inScope(filePath);
    if (!key) return origLstatSync.call(fs, filePath, options);
    const cached = lstatMap.get(key);
    if (cached !== undefined) {
      hits++;
      if (cached.error) {
        if (options && options.throwIfNoEntry === false && cached.error.code === 'ENOENT') return undefined;
        throw cached.error;
      }
      return cached.value;
    }
    misses++;
    try {
      const value = origLstatSync.call(fs, filePath, options);
      if (value === undefined && options && options.throwIfNoEntry === false) {
        const err = Object.assign(new Error('ENOENT: no such file or directory, lstat ' + key), { code: 'ENOENT', errno: -2, syscall: 'lstat', path: key });
        if (lstatMap.size < MAX_KEYS) lstatMap.set(key, { error: err });
        return undefined;
      }
      if (lstatMap.size < MAX_KEYS) lstatMap.set(key, { value });
      return value;
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR') && lstatMap.size < MAX_KEYS) {
        lstatMap.set(key, { error });
      }
      throw error;
    }
  };

  const cachedRealpathSync = function cachedRealpathSync(filePath, options) {
    if (options && (options === 'buffer' || options.encoding === 'buffer')) {
      return origRealpathSync.call(fs, filePath, options);
    }
    const key = inScope(filePath);
    if (!key) return origRealpathSync.call(fs, filePath, options);
    const cached = realpathMap.get(key);
    if (cached !== undefined) {
      hits++;
      if (cached.error) throw cached.error;
      return cached.value;
    }
    misses++;
    try {
      const value = origRealpathSync.call(fs, filePath, options);
      if (realpathMap.size < MAX_KEYS) realpathMap.set(key, { value });
      return value;
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR') && realpathMap.size < MAX_KEYS) {
        realpathMap.set(key, { error });
      }
      throw error;
    }
  };
  if (typeof origRealpathSync.native === 'function') cachedRealpathSync.native = origRealpathSync.native;
  fs.realpathSync = cachedRealpathSync;
  if (typeof syncBuiltinESMExports === 'function') syncBuiltinESMExports();

  function uninstall() {
    if (!installed) return;
    installed = false;
    fs.existsSync = origExistsSync;
    fs.statSync = origStatSync;
    fs.lstatSync = origLstatSync;
    fs.realpathSync = origRealpathSync;
    if (typeof syncBuiltinESMExports === 'function') syncBuiltinESMExports();
    existsMap.clear();
    statMap.clear();
    lstatMap.clear();
    realpathMap.clear();
  }

  return {
    active: true,
    uninstall,
    stats: () => ({ active: installed, hits, misses })
  };
}

module.exports = { installFsProbeCache };
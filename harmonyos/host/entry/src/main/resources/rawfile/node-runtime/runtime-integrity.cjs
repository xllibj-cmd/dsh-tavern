'use strict';

// Inspection only: extraction, selection and transactions belong to the caller.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const yieldTurn = () => new Promise((resolve) => setImmediate(resolve));
const CHUNK_BYTES = 64 * 1024;

function assertManagedParent(parent) {
  const absolute = path.resolve(parent);
  if (absolute !== parent) throw new Error('INVALID_MANAGED_PARENT: absolute canonical path required');
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const info = fs.lstatSync(current);
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new Error('INVALID_MANAGED_PARENT: symlink/non-directory ' + current);
  }
  if (fs.realpathSync(absolute) !== absolute) throw new Error('INVALID_MANAGED_PARENT: non-canonical path');
  return absolute;
}

async function verifyRuntimeTree(runtimeRoot, expected, { onProgress } = {}) {
  if (
    !expected ||
    !Number.isSafeInteger(expected.files) ||
    expected.files < 1 ||
    !Number.isSafeInteger(expected.bytes) ||
    expected.bytes < 0 ||
    !/^[a-f0-9]{64}$/.test(expected.treeSha256 || '') ||
    (expected.manifestSha256 !== undefined && !/^[a-f0-9]{64}$/.test(expected.manifestSha256))
  ) {
    throw new Error('INVALID_RUNTIME_EXPECTED');
  }
  const root = assertManagedParent(runtimeRoot);
  const treeHash = createHash('sha256');
  let files = 0,
    bytes = 0,
    manifestSha256,
    work = 0;
  let lastProgress = performance.now();
  const buffer = Buffer.alloc(CHUNK_BYTES);
  async function checkpoint(final = false) {
    const now = performance.now();
    if (onProgress && (final || now - lastProgress >= 200)) {
      lastProgress = now;
      await onProgress({ phase: 'verifying', files, bytes, totalFiles: expected.files, totalBytes: expected.bytes });
    }
    if (!final && ++work % 32 === 0) await yieldTurn();
  }
  async function walk(directory) {
    for (const name of fs.readdirSync(directory).sort()) {
      const absolute = path.join(directory, name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      const info = fs.lstatSync(absolute);
      if (info.isSymbolicLink()) throw new Error('RUNTIME_SYMLINK: ' + relative);
      if (info.isDirectory()) {
        await checkpoint();
        await walk(absolute);
        continue;
      }
      if (!info.isFile()) throw new Error('RUNTIME_SPECIAL_FILE: ' + relative);
      const manifest = relative === 'runtime-manifest.json';
      const hash = manifest ? createHash('sha256') : treeHash;
      if (!manifest) {
        if (files >= expected.files || info.size > expected.bytes - bytes)
          throw new Error('RUNTIME_INVENTORY_MISMATCH');
        files++;
        hash.update(relative + '\0');
      }
      // NONBLOCK prevents a raced replacement with a FIFO from blocking open.
      const fd = fs.openSync(
        absolute,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0),
      );
      try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) {
          throw new Error('RUNTIME_FILE_CHANGED: ' + relative);
        }
        let readBytes = 0;
        for (;;) {
          const count = fs.readSync(fd, buffer, 0, buffer.length, null);
          if (count <= 0) break;
          if (!manifest && count > expected.bytes - bytes) throw new Error('RUNTIME_INVENTORY_MISMATCH');
          hash.update(buffer.subarray(0, count));
          if (!manifest) bytes += count;
          readBytes += count;
          // Large files yield per chunk; tiny files yield in batches below.
          if (info.size >= CHUNK_BYTES) {
            await checkpoint();
            await yieldTurn();
          }
        }
        const after = fs.fstatSync(fd);
        const named = fs.lstatSync(absolute);
        if (
          readBytes !== info.size ||
          after.size !== info.size ||
          after.mtimeMs !== info.mtimeMs ||
          after.ctimeMs !== info.ctimeMs ||
          named.isSymbolicLink() ||
          named.dev !== info.dev ||
          named.ino !== info.ino
        ) {
          throw new Error('RUNTIME_FILE_CHANGED: ' + relative);
        }
      } finally {
        fs.closeSync(fd);
      }
      if (manifest) manifestSha256 = hash.digest('hex');
      await checkpoint();
    }
  }
  await walk(root);
  const treeSha256 = treeHash.digest('hex');
  if (!manifestSha256) throw new Error('RUNTIME_MANIFEST_MISSING');
  if (expected.manifestSha256 !== undefined && expected.manifestSha256 !== manifestSha256)
    throw new Error('RUNTIME_MANIFEST_MISMATCH');
  if (expected.files !== files || expected.bytes !== bytes) throw new Error('RUNTIME_INVENTORY_MISMATCH');
  if (expected.treeSha256 !== treeSha256) throw new Error('RUNTIME_TREE_MISMATCH');
  assertManagedParent(root);
  await checkpoint(true);
  return { files, bytes, treeSha256, manifestSha256 };
}

const FAST_TAVERN_V36_SENTINELS = [
  'node_modules/@deepseek-ai/dsh/package.json',
  'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js',
  'tavern-plugin/package.json',
  'tavern-plugin/lib/index.js',
  'tavern-plugin/lib/client.js',
];

function verifyRuntimeFast(runtimeRoot, expected, { onProgress } = {}) {
  if (
    !expected ||
    !Number.isSafeInteger(expected.files) ||
    expected.files < 1 ||
    !Number.isSafeInteger(expected.bytes) ||
    expected.bytes < 0 ||
    !/^[a-f0-9]{64}$/.test(expected.treeSha256 || '') ||
    (expected.manifestSha256 !== undefined && !/^[a-f0-9]{64}$/.test(expected.manifestSha256))
  ) {
    throw new Error('INVALID_RUNTIME_EXPECTED');
  }
  const root = assertManagedParent(runtimeRoot);
  const manifestPath = path.join(root, 'runtime-manifest.json');
  let info;
  try {
    info = fs.lstatSync(manifestPath);
  } catch {
    throw new Error('RUNTIME_MANIFEST_MISSING');
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > 2 * 1024 * 1024) {
    throw new Error('RUNTIME_MANIFEST_MISMATCH');
  }
  const bytes = fs.readFileSync(manifestPath);
  const manifestSha256 = createHash('sha256').update(bytes).digest('hex');
  if (expected.manifestSha256 !== undefined && expected.manifestSha256 !== manifestSha256) {
    throw new Error('RUNTIME_MANIFEST_MISMATCH');
  }
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('RUNTIME_MANIFEST_MISMATCH');
  }
  if (manifest.files !== expected.files || manifest.bytes !== expected.bytes) {
    throw new Error('RUNTIME_INVENTORY_MISMATCH');
  }
  if (manifest.treeSha256 !== expected.treeSha256) {
    throw new Error('RUNTIME_TREE_MISMATCH');
  }
  if (manifest.kind === 'harmony-tavern-v36') {
    for (const rel of FAST_TAVERN_V36_SENTINELS) {
      const target = path.join(root, rel);
      let stat;
      try {
        stat = fs.lstatSync(target);
      } catch {
        throw new Error('RUNTIME_SENTINEL_MISSING: ' + rel);
      }
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) {
        throw new Error('RUNTIME_SENTINEL_INVALID: ' + rel);
      }
    }
  }
  if (onProgress) {
    onProgress({
      phase: 'verifying',
      mode: 'fast',
      files: expected.files,
      bytes: expected.bytes,
      totalFiles: expected.files,
      totalBytes: expected.bytes,
    });
  }
  return {
    files: expected.files,
    bytes: expected.bytes,
    treeSha256: expected.treeSha256,
    manifestSha256,
    mode: 'fast',
  };
}

module.exports = { verifyRuntimeTree, verifyRuntimeFast, assertManagedParent };

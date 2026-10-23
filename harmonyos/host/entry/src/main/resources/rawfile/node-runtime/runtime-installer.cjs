'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { Transform, Writable } = require('node:stream');

const RUNTIME_DIRECTORY_PATTERN = /^dsh-tavern-runtime-v[0-9]+(?:-[a-f0-9]{8,16})?$/;
const SELECTION_DIRECTORY_PATTERN = /^dsh-(?:runtime|runtime-perf-v[0-9]+|tavern-runtime-(?:device|v[0-9]+(?:-[a-f0-9]{8,16})?))$/;
const INSTALL_STATE_NAME = 'dsh-runtime-install-state.json';
const SELECTION_NAME = 'dsh-host-selection.json';

function readJsonIfPresent(filename) {
  if (!fs.existsSync(filename)) return null;
  try {
    return JSON.parse(fs.readFileSync(filename, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filename, value) {
  const temporary = filename + '.tmp-' + process.pid;
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(temporary, filename);
}

function validatePayloadManifest(manifest) {
  if (!manifest || manifest.schema !== 1 || manifest.kind !== 'harmony-tavern-runtime-payload') {
    throw new Error('INVALID_RUNTIME_PAYLOAD_MANIFEST');
  }
  if (!RUNTIME_DIRECTORY_PATTERN.test(manifest.runtimeDirectory || '')) {
    throw new Error('INVALID_RUNTIME_PAYLOAD_DIRECTORY');
  }
  if (!/^[a-f0-9]{64}$/.test(manifest.archive?.sha256 || '')) {
    throw new Error('INVALID_RUNTIME_PAYLOAD_ARCHIVE_HASH');
  }
  if (!/^[a-f0-9]{64}$/.test(manifest.runtime?.treeSha256 || '')) {
    throw new Error('INVALID_RUNTIME_PAYLOAD_TREE_HASH');
  }
  if (!Number.isSafeInteger(manifest.runtime?.files) || manifest.runtime.files < 1
      || !Number.isSafeInteger(manifest.runtime?.bytes) || manifest.runtime.bytes < 1) {
    throw new Error('INVALID_RUNTIME_PAYLOAD_INVENTORY');
  }
  if (manifest.profile?.name !== 'harmony-tavern' || manifest.profile?.dataProfile !== 'tavern-mobile'
      || manifest.profile?.mobileCapabilities !== 'harmonyos-basic') {
    throw new Error('INVALID_RUNTIME_PAYLOAD_PROFILE');
  }
  return manifest;
}

function safeDestination(root, relative) {
  if (!relative || relative === '.' || relative === '' || relative.includes('\0') || relative.includes('\\')) {
    throw new Error('INVALID_TAR_PATH');
  }
  const parts = relative.split('/');
  if (parts.some(part => part === '' || part === '..' || part === '.')) {
    throw new Error('INVALID_TAR_PATH');
  }
  const absoluteRoot = path.resolve(root);
  const target = path.resolve(absoluteRoot, relative);
  if (target !== absoluteRoot && !target.startsWith(absoluteRoot + path.sep)) {
    throw new Error('INVALID_TAR_PATH');
  }
  return target;
}

function parseTarString(block, start, length) {
  let end = start + length;
  while (end > start && (block[end - 1] === 0 || block[end - 1] === 32)) end--;
  return block.toString('utf8', start, end);
}

function parseTarOctal(block, start, length) {
  const text = parseTarString(block, start, length).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error('INVALID_TAR_OCTAL');
  const value = parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('INVALID_TAR_SIZE');
  return value;
}

function parseTarHeader(block) {
  if (block.every(byte => byte === 0)) return { zero: true };
  const expected = parseTarOctal(block, 148, 8);
  let actual = 0;
  for (let index = 0; index < block.length; index++) {
    actual += index >= 148 && index < 156 ? 32 : block[index];
  }
  if (actual !== expected) throw new Error('INVALID_TAR_CHECKSUM');
  const name = parseTarString(block, 0, 100);
  const prefix = parseTarString(block, 345, 155);
  const relative = prefix ? prefix + '/' + name : name;
  const size = parseTarOctal(block, 124, 12);
  const type = String.fromCharCode(block[156]);
  const magic = parseTarString(block, 257, 6);
  const version = parseTarString(block, 263, 2);
  if (magic !== 'ustar' || version !== '00') throw new Error('UNSUPPORTED_TAR_FORMAT');
  if (type !== '0' && type !== '\0' && type !== '5') throw new Error('UNSUPPORTED_TAR_ENTRY');
  return { relative, size, isDirectory: type === '5' };
}

class TarExtractor extends Transform {
  constructor(destination, expected) {
    super();
    this.destination = path.resolve(destination);
    this.expected = expected;
    this.buffer = Buffer.alloc(0);
    this.state = 'header';
    this.paths = new Set();
    this.files = 0;
    this.bytes = 0;
    this.treeHash = crypto.createHash('sha256');
    this.currentPath = '';
    this.currentFd = -1;
    this.currentIsRuntimeManifest = false;
    this.remaining = 0;
    this.padding = 0;
  }

  _transform(chunk, encoding, callback) {
    try {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      while (this.buffer.length > 0) {
        if (this.state === 'header') {
          if (this.buffer.length < 512) break;
          const block = this.buffer.subarray(0, 512);
          this.buffer = this.buffer.subarray(512);
          const header = parseTarHeader(block);
          if (header.zero) {
            if (this.currentFd !== -1) throw new Error('TAR_ZERO_BLOCK_INSIDE_FILE');
            this.state = 'ended';
            this.buffer = Buffer.alloc(0);
            break;
          }
          this.beginEntry(header);
          continue;
        }
        if (this.state === 'data') {
          if (this.remaining > 0) {
            const count = Math.min(this.buffer.length, this.remaining);
            if (count === 0) break;
            const data = this.buffer.subarray(0, count);
            this.writeCurrent(data);
            this.buffer = this.buffer.subarray(count);
          }
          if (this.remaining === 0) {
            const count = Math.min(this.buffer.length, this.padding);
            if (count > 0) {
              this.buffer = this.buffer.subarray(count);
              this.padding -= count;
            }
            if (this.padding === 0) {
              this.finishEntry();
              this.state = 'header';
            } else if (this.buffer.length === 0) break;
          }
          continue;
        }
        break;
      }
      callback();
    } catch (error) {
      this.cleanupCurrent();
      callback(error);
    }
  }

  _flush(callback) {
    if (this.state !== 'ended' || this.currentFd !== -1 || this.remaining !== 0 || this.padding !== 0) {
      this.cleanupCurrent();
      callback(new Error('TRUNCATED_TAR_ARCHIVE'));
      return;
    }
    callback();
  }

  beginEntry(header) {
    const target = safeDestination(this.destination, header.relative);
    if (this.paths.has(header.relative)) throw new Error('DUPLICATE_TAR_ENTRY');
    this.paths.add(header.relative);
    if (header.isDirectory) {
      if (header.size !== 0) throw new Error('INVALID_TAR_DIRECTORY_SIZE');
      fs.mkdirSync(target, { recursive: true });
      return;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    this.currentPath = header.relative;
    this.currentIsRuntimeManifest = header.relative === 'runtime-manifest.json';
    this.currentFd = fs.openSync(target, 'w', 0o644);
    this.remaining = header.size;
    this.padding = header.size % 512 === 0 ? 0 : 512 - header.size % 512;
    if (!this.currentIsRuntimeManifest) this.treeHash.update(header.relative + '\0');
    this.state = 'data';
  }

  writeCurrent(data) {
    if (this.currentFd === -1) throw new Error('TAR_DATA_WITHOUT_FILE');
    let offset = 0;
    while (offset < data.length) {
      const written = fs.writeSync(this.currentFd, data, offset, data.length - offset);
      if (written <= 0) throw new Error('TAR_FILE_WRITE_FAILED');
      offset += written;
    }
    if (!this.currentIsRuntimeManifest) {
      this.treeHash.update(data);
      this.bytes += data.length;
    }
    this.remaining -= data.length;
  }

  finishEntry() {
    if (this.currentFd === -1) throw new Error('TAR_FILE_ALREADY_CLOSED');
    fs.closeSync(this.currentFd);
    this.currentFd = -1;
    if (!this.currentIsRuntimeManifest) this.files++;
    this.currentPath = '';
    this.currentIsRuntimeManifest = false;
  }

  cleanupCurrent() {
    if (this.currentFd !== -1) {
      try { fs.closeSync(this.currentFd); } catch { /* best effort */ }
      this.currentFd = -1;
    }
  }

  result() {
    if (this.files !== this.expected.files || this.bytes !== this.expected.bytes) {
      throw new Error('RUNTIME_PAYLOAD_INVENTORY_MISMATCH');
    }
    const treeSha256 = this.treeHash.digest('hex');
    if (treeSha256 !== this.expected.treeSha256) throw new Error('RUNTIME_PAYLOAD_TREE_MISMATCH');
    return { files: this.files, bytes: this.bytes, treeSha256 };
  }
}

async function hashFile(filename) {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  await pipeline(
    fs.createReadStream(filename),
    new Writable({
      write(chunk, encoding, callback) {
        hash.update(chunk);
        bytes += chunk.length;
        callback();
      }
    })
  );
  return { sha256: hash.digest('hex'), bytes };
}

async function extractRuntimeArchive(archivePath, destination, expected) {
  const extractor = new TarExtractor(destination, expected);
  await pipeline(fs.createReadStream(archivePath), zlib.createGunzip(), extractor);
  return extractor.result();
}

function validateRuntimeManifest(manifest, payload) {
  if (!manifest || manifest.dshVersion !== payload.dshVersion || manifest.kind !== 'harmony-tavern-candidate') {
    throw new Error('RUNTIME_PAYLOAD_MANIFEST_MISMATCH');
  }
  if (manifest.treeSha256 !== payload.runtime.treeSha256 || manifest.files !== payload.runtime.files
      || manifest.bytes !== payload.runtime.bytes) {
    throw new Error('RUNTIME_PAYLOAD_INVENTORY_MISMATCH');
  }
  if (manifest.profile?.name !== payload.profile?.name || manifest.profile?.dataProfile !== payload.profile?.dataProfile
      || manifest.profile?.mobileCapabilities !== payload.profile?.mobileCapabilities) {
    throw new Error('RUNTIME_PAYLOAD_PROFILE_MISMATCH');
  }
  return manifest;
}

function assertEnoughSpace(parent, requiredBytes) {
  const stats = fs.statfsSync(parent);
  const available = Number(stats.bavail) * Number(stats.bsize);
  if (!Number.isSafeInteger(available) || available < requiredBytes) {
    throw new Error('RUNTIME_INSTALL_SPACE_INSUFFICIENT');
  }
}

async function installRuntime(options = {}) {
  const payloadPath = path.resolve(options.payloadPath || '');
  const manifestPath = path.resolve(options.manifestPath || path.join(path.dirname(payloadPath), 'runtime-payload.json'));
  const parent = path.resolve(options.parentDirectory || path.dirname(payloadPath));
  if (!fs.existsSync(payloadPath) || !fs.existsSync(manifestPath)) throw new Error('RUNTIME_PAYLOAD_MISSING');
  const payload = validatePayloadManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
  const archive = await hashFile(payloadPath);
  if (archive.sha256 !== payload.archive.sha256 || archive.bytes !== payload.archive.bytes) {
    throw new Error('RUNTIME_PAYLOAD_ARCHIVE_MISMATCH');
  }
  const runtimeRoot = path.join(parent, payload.runtimeDirectory);
  const stagingRoot = path.join(parent, '.runtime-install-' + payload.archive.sha256.slice(0, 12));
  const statePath = path.join(parent, INSTALL_STATE_NAME);
  const previousState = readJsonIfPresent(statePath) || {};
  const state = {
    schema: 1,
    status: 'pending',
    runtimeDirectory: payload.runtimeDirectory,
    payloadSha256: payload.archive.sha256,
    treeSha256: payload.runtime.treeSha256,
    previousRuntimeDirectory: previousState.previousRuntimeDirectory || null,
    previousMode: previousState.previousMode || null,
    startedAt: new Date().toISOString(),
    stages: {}
  };
  const startedAtMs = Date.now();
  writeJsonAtomic(statePath, state);

  if (fs.existsSync(runtimeRoot)) {
    const existingManifest = readJsonIfPresent(path.join(runtimeRoot, 'runtime-manifest.json'));
    validateRuntimeManifest(existingManifest, payload);
    state.status = 'pending';
    state.stages.install = 'reused';
    writeJsonAtomic(statePath, state);
    return { runtimeRoot, payload, state, reused: true };
  }

  fs.rmSync(stagingRoot, { recursive: true, force: true });
  fs.mkdirSync(stagingRoot, { recursive: true });
  try {
    assertEnoughSpace(parent, payload.runtime.bytes + payload.archive.bytes + 64 * 1024 * 1024);
    state.stages.verify = { status: 'passed', durationMs: Date.now() - startedAtMs };
    writeJsonAtomic(statePath, state);
    const extracted = await extractRuntimeArchive(payloadPath, stagingRoot, payload.runtime);
    state.stages.extract = { status: 'passed', durationMs: Date.now() - startedAtMs };
    state.files = extracted.files;
    state.bytes = extracted.bytes;
    writeJsonAtomic(statePath, state);
    const runtimeManifest = readJsonIfPresent(path.join(stagingRoot, 'runtime-manifest.json'));
    validateRuntimeManifest(runtimeManifest, payload);
    state.stages.manifest = { status: 'passed', durationMs: Date.now() - startedAtMs };
    writeJsonAtomic(statePath, state);
    fs.renameSync(stagingRoot, runtimeRoot);
    state.stages.publish = { status: 'passed', durationMs: Date.now() - startedAtMs };
    writeJsonAtomic(statePath, state);
    return { runtimeRoot, payload, state, reused: false };
  } catch (error) {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
    state.status = 'failed';
    state.error = String(error && error.message || error);
    state.failedAt = new Date().toISOString();
    writeJsonAtomic(statePath, state);
    throw error;
  }
}

function selectionPathFor(root) {
  return path.join(path.dirname(root), SELECTION_NAME);
}

function installStatePathFor(root) {
  return path.join(path.dirname(root), INSTALL_STATE_NAME);
}

function readSelection(root) {
  const selection = readJsonIfPresent(selectionPathFor(root));
  if (selection && (selection.schema !== 1 || !SELECTION_DIRECTORY_PATTERN.test(selection.runtimeDirectory || '')
      || !['web', 'tavern'].includes(selection.mode))) {
    throw new Error('INVALID_RUNTIME_SELECTION');
  }
  return selection;
}

async function resolveRuntime(options = {}) {
  const root = path.resolve(options.root || '');
  const configuration = options.configuration || {};
  if (configuration.runtimeRoot && path.isAbsolute(String(configuration.runtimeRoot))) {
    const runtimeRoot = path.normalize(String(configuration.runtimeRoot));
    const manifest = readJsonIfPresent(path.join(runtimeRoot, 'runtime-manifest.json'));
    const mode = configuration.mode || (manifest?.kind === 'harmony-tavern-candidate' ? 'tavern' : 'web');
    return { runtimeRoot, mode, source: 'configuration', candidate: false };
  }

  const selection = readSelection(root);
  const parent = path.dirname(root);
  const launch = options.launch || {};
  const retry = launch.retryRuntimeInstall === true;
  const payloadPath = launch.runtimePayload ? path.resolve(parent, launch.runtimePayload) : '';
  const manifestPath = launch.runtimePayloadManifest ? path.resolve(parent, launch.runtimePayloadManifest) : '';
  const installState = readJsonIfPresent(installStatePathFor(root)) || {};

  if (selection?.mode === 'web') {
    return { runtimeRoot: path.join(parent, selection.runtimeDirectory), mode: 'web', source: 'selection', candidate: false };
  }

  if (payloadPath && manifestPath) {
    const payload = validatePayloadManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
    if (installState.status === 'failed' && installState.payloadSha256 === payload.archive.sha256
        && !retry) {
      if (selection && fs.existsSync(path.join(parent, selection.runtimeDirectory, 'runtime-manifest.json'))) {
        return { runtimeRoot: path.join(parent, selection.runtimeDirectory), mode: selection.mode, source: 'selection', candidate: false };
      }
      throw new Error('RUNTIME_INSTALL_BLOCKED_AFTER_FAILURE');
    }
    const installed = await installRuntime({ payloadPath, manifestPath, parentDirectory: parent });
    return { runtimeRoot: installed.runtimeRoot, mode: 'tavern', source: 'payload', candidate: true,
      payload: installed.payload, installState: installed.state };
  }

  if (selection && fs.existsSync(path.join(parent, selection.runtimeDirectory, 'runtime-manifest.json'))) {
    return { runtimeRoot: path.join(parent, selection.runtimeDirectory), mode: selection.mode, source: 'selection', candidate: false };
  }
  throw new Error('RUNTIME_SELECTION_MISSING');
}

function commitRuntimeSelection(root, payload) {
  const parent = path.dirname(root);
  const selectionPath = selectionPathFor(root);
  const statePath = installStatePathFor(root);
  const previousSelection = readJsonIfPresent(selectionPath);
  const state = readJsonIfPresent(statePath) || {};
  writeJsonAtomic(selectionPath, {
    schema: 1,
    runtimeDirectory: payload.runtimeDirectory,
    mode: 'tavern',
    source: 'installer',
    payloadSha256: payload.archive.sha256
  });
  writeJsonAtomic(statePath, {
    ...state,
    schema: 1,
    status: 'passed',
    runtimeDirectory: payload.runtimeDirectory,
    payloadSha256: payload.archive.sha256,
    treeSha256: payload.runtime.treeSha256,
    previousRuntimeDirectory: previousSelection?.runtimeDirectory || state.previousRuntimeDirectory || null,
    previousMode: previousSelection?.mode || state.previousMode || null,
    passedAt: new Date().toISOString()
  });
}

function markRuntimeInstallFailed(root, error) {
  const statePath = installStatePathFor(root);
  const state = readJsonIfPresent(statePath) || {};
  writeJsonAtomic(statePath, {
    ...state,
    schema: 1,
    status: 'failed',
    error: String(error && error.message || error),
    failedAt: new Date().toISOString()
  });
}

module.exports = {
  installRuntime,
  resolveRuntime,
  commitRuntimeSelection,
  markRuntimeInstallFailed,
  extractRuntimeArchive,
  validatePayloadManifest,
  validateRuntimeManifest,
  RUNTIME_DIRECTORY_PATTERN
};

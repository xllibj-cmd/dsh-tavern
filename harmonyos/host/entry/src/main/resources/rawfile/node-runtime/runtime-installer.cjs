'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { Transform, Writable } = require('node:stream');
const { assertManagedParent, verifyRuntimeTree } = require('./runtime-integrity.cjs');

const RUNTIME_DIRECTORY_PATTERN = /^dsh-tavern-runtime-v[0-9]+(?:-[a-f0-9]{8,16})?$/;
const SELECTION_DIRECTORY_PATTERN =
  /^dsh-(?:runtime|runtime-perf-v[0-9]+|tavern-runtime-(?:device|v[0-9]+(?:-[a-f0-9]{8,16})?))$/;
const SUPPORTED_DSH_VERSIONS = new Set(['0.2.2-rc.5', '0.1.5-rc.2']);
const SUPPORTED_HOST_COMPAT = new Set(['harmony-v36-v1', 'harmony-basic-v1']);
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
  const fd = fs.openSync(temporary, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, filename);
}

function validatePayloadManifest(manifest) {
  if (!manifest || manifest.schema !== 1 || manifest.kind !== 'harmony-tavern-runtime-payload') {
    throw new Error('INVALID_RUNTIME_PAYLOAD_MANIFEST');
  }
  if (
    !SUPPORTED_DSH_VERSIONS.has(manifest.dshVersion) ||
    (manifest.hostCompatibility !== undefined && !SUPPORTED_HOST_COMPAT.has(manifest.hostCompatibility))
  ) {
    throw Error('RUNTIME_HOST_INCOMPATIBLE');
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
  if (
    !Number.isSafeInteger(manifest.runtime?.files) ||
    manifest.runtime.files < 1 ||
    !Number.isSafeInteger(manifest.runtime?.bytes) ||
    manifest.runtime.bytes < 1
  ) {
    throw new Error('INVALID_RUNTIME_PAYLOAD_INVENTORY');
  }
  if (manifest.dshVersion === '0.2.2-rc.5') {
    if (manifest.profile?.name !== 'harmony-tavern' || manifest.profile?.dataProfile !== 'tavern') {
      throw new Error('INVALID_RUNTIME_PAYLOAD_PROFILE');
    }
  } else if (
    manifest.profile?.name !== 'harmony-tavern' ||
    manifest.profile?.dataProfile !== 'tavern-mobile' ||
    manifest.profile?.mobileCapabilities !== 'harmonyos-basic'
  ) {
    throw new Error('INVALID_RUNTIME_PAYLOAD_PROFILE');
  }
  return manifest;
}

function safeDestination(root, relative) {
  if (!relative || relative === '.' || relative === '' || relative.includes('\0') || relative.includes('\\')) {
    throw new Error('INVALID_TAR_PATH');
  }
  const parts = relative.split('/');
  if (parts.some((part) => part === '' || part === '..' || part === '.')) {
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
  const end = block.indexOf(0, start);
  return block.toString('utf8', start, end >= start && end < start + length ? end : start + length);
}

function parseTarOctal(block, start, length) {
  const text = block
    .toString('ascii', start, start + length)
    .replace(/\0/g, '')
    .trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error('INVALID_TAR_OCTAL');
  const value = parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('INVALID_TAR_SIZE');
  return value;
}

function parseTarHeader(block) {
  if (block.every((byte) => byte === 0)) return { zero: true };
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
  constructor(destination, expected, onProgress = () => {}) {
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
    this.endBytes = 0;
    this.onProgress = onProgress;
    this.lastProgress = 0;
    this.verifiedDirs = new Set();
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
            this.endBytes = 512;
            continue;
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
        if (this.state === 'ended') {
          if (this.buffer.some((byte) => byte !== 0)) throw Error('TAR_TRAILING_DATA');
          this.endBytes += this.buffer.length;
          this.buffer = Buffer.alloc(0);
        }
        break;
      }
      if (Date.now() - this.lastProgress > 200) {
        this.onProgress({
          phase: 'extracting',
          files: this.files,
          bytes: this.bytes,
          totalFiles: this.expected.files,
          totalBytes: this.expected.bytes,
        });
        this.lastProgress = Date.now();
      }
      callback();
    } catch (error) {
      this.cleanupCurrent();
      callback(error);
    }
  }

  _flush(callback) {
    if (
      this.state !== 'ended' ||
      this.endBytes < 1024 ||
      this.endBytes % 512 !== 0 ||
      this.currentFd !== -1 ||
      this.remaining !== 0 ||
      this.padding !== 0
    ) {
      this.cleanupCurrent();
      callback(new Error('TRUNCATED_TAR_ARCHIVE'));
      return;
    }
    callback();
  }

  beginEntry(header) {
    const target = safeDestination(this.destination, header.relative);
    if (this.paths.has(header.relative)) throw new Error('DUPLICATE_TAR_ENTRY');
    if (this.paths.size > this.expected.files * 4 + 64) throw Error('RUNTIME_PAYLOAD_LIMIT');
    this.paths.add(header.relative);
    if (
      header.relative === 'runtime-manifest.json'
        ? header.size > 2 * 1024 * 1024
        : !header.isDirectory && (header.size > this.expected.bytes - this.bytes || this.files >= this.expected.files)
    )
      throw Error('RUNTIME_PAYLOAD_LIMIT');
    if (header.isDirectory) {
      if (header.size !== 0) throw new Error('INVALID_TAR_DIRECTORY_SIZE');
      fs.mkdirSync(target, { recursive: true });
      return;
    }
    const parentDir = path.dirname(target);
    fs.mkdirSync(parentDir, { recursive: true });
    this.currentPath = header.relative;
    this.currentIsRuntimeManifest = header.relative === 'runtime-manifest.json';
    if (!this.verifiedDirs.has(parentDir)) {
      assertManagedParent(parentDir);
      this.verifiedDirs.add(parentDir);
    }
    this.currentFd = fs.openSync(target, 'wx', 0o644);
    this.remaining = header.size;
    this.padding = header.size % 512 === 0 ? 0 : 512 - (header.size % 512);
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

  _destroy(error, callback) {
    this.cleanupCurrent();
    callback(error);
  }

  cleanupCurrent() {
    if (this.currentFd !== -1) {
      try {
        fs.closeSync(this.currentFd);
      } catch {
        /* best effort */
      }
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
      },
    }),
  );
  return { sha256: hash.digest('hex'), bytes };
}

async function extractRuntimeArchive(archivePath, destination, expected, onProgress) {
  const extractor = new TarExtractor(destination, expected, onProgress);
  await pipeline(fs.createReadStream(archivePath), zlib.createGunzip(), extractor);
  return extractor.result();
}

function validateRuntimeManifest(manifest, payload) {
  const validKind =
    manifest && (manifest.kind === 'harmony-tavern-v36' || manifest.kind === 'harmony-tavern-candidate');
  if (!manifest || manifest.dshVersion !== payload.dshVersion || !validKind) {
    throw new Error('RUNTIME_PAYLOAD_MANIFEST_MISMATCH');
  }
  if (
    manifest.treeSha256 !== payload.runtime.treeSha256 ||
    manifest.files !== payload.runtime.files ||
    manifest.bytes !== payload.runtime.bytes
  ) {
    throw new Error('RUNTIME_PAYLOAD_INVENTORY_MISMATCH');
  }
  if (
    manifest.profile?.name !== payload.profile?.name ||
    manifest.profile?.dataProfile !== payload.profile?.dataProfile ||
    (payload.dshVersion !== '0.2.2-rc.5' &&
      manifest.profile?.mobileCapabilities !== payload.profile?.mobileCapabilities)
  ) {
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
  const manifestPath = path.resolve(
    options.manifestPath || path.join(path.dirname(payloadPath), 'runtime-payload.json'),
  );
  const parent = path.resolve(options.parentDirectory || path.dirname(payloadPath));
  if (!fs.existsSync(payloadPath) || !fs.existsSync(manifestPath)) throw new Error('RUNTIME_PAYLOAD_MISSING');
  const payload = validatePayloadManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
  const archive = await hashFile(payloadPath);
  if (archive.sha256 !== payload.archive.sha256 || archive.bytes !== payload.archive.bytes) {
    throw new Error('RUNTIME_PAYLOAD_ARCHIVE_MISMATCH');
  }
  const targetDirectory = options.targetDirectory || payload.runtimeDirectory;
  if (!/^dsh-tavern-runtime-v[0-9]+(?:-[a-f0-9]{8,16})?(?:-repair-[a-f0-9]{8})?$/.test(targetDirectory))
    throw Error('INVALID_RUNTIME_PAYLOAD_DIRECTORY');
  assertManagedParent(parent);
  const runtimeRoot = path.join(parent, targetDirectory);
  const stagingRoot = path.join(parent, '.runtime-install-' + payload.archive.sha256.slice(0, 12));
  const state = { stages: {} };
  const startedAtMs = Date.now();
  const onProgress = options.onProgress || (() => {});
  const progress = (phase) => onProgress({ phase });

  if (fs.existsSync(runtimeRoot)) {
    await verifyRuntimeTree(runtimeRoot, payload.runtime, { onProgress });
    const existingManifest = readJsonIfPresent(path.join(runtimeRoot, 'runtime-manifest.json'));
    validateRuntimeManifest(existingManifest, payload);
    state.status = 'pending';
    state.stages.install = 'reused';

    return { runtimeRoot, payload, state, reused: true };
  }

  if (fs.existsSync(stagingRoot) && fs.lstatSync(stagingRoot).isSymbolicLink()) throw Error('INVALID_INSTALL_STAGING');
  fs.rmSync(stagingRoot, { recursive: true, force: true });
  fs.mkdirSync(stagingRoot, { recursive: true });
  try {
    assertEnoughSpace(parent, payload.runtime.bytes + payload.archive.bytes + 64 * 1024 * 1024);
    state.stages.verify = { status: 'passed', durationMs: Date.now() - startedAtMs };

    progress('extracting');
    const extracted = await extractRuntimeArchive(payloadPath, stagingRoot, payload.runtime, onProgress);
    state.stages.extract = { status: 'passed', durationMs: Date.now() - startedAtMs };
    state.files = extracted.files;
    state.bytes = extracted.bytes;

    const runtimeManifest = readJsonIfPresent(path.join(stagingRoot, 'runtime-manifest.json'));
    validateRuntimeManifest(runtimeManifest, payload);
    if (options.skipPostExtractVerify !== true) {
      await verifyRuntimeTree(stagingRoot, payload.runtime, { onProgress });
    }
    state.stages.manifest = { status: 'passed', durationMs: Date.now() - startedAtMs };

    fs.renameSync(stagingRoot, runtimeRoot);
    state.stages.publish = { status: 'passed', durationMs: Date.now() - startedAtMs };

    return { runtimeRoot, payload, state, reused: false };
  } catch (error) {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
    state.status = 'failed';
    state.error = String((error && error.message) || error);
    state.failedAt = new Date().toISOString();

    throw error;
  }
}

module.exports = {
  installRuntime,
  resolveRuntime: (...args) => require('./runtime-transactions.cjs').resolveRuntime(...args),
  commitRuntimeSelection: (...args) => require('./runtime-transactions.cjs').commitRuntimeSelection(...args),
  markRuntimeInstallFailed: (...args) => require('./runtime-transactions.cjs').markRuntimeInstallFailed(...args),
  evictionCandidates: (...args) => require('./runtime-transactions.cjs').evictionCandidates(...args),
  pruneRetiredArtifacts: (...args) => require('./runtime-transactions.cjs').pruneRetiredArtifacts(...args),
  pruneRetiredArtifactsAsync: (...args) => require('./runtime-transactions.cjs').pruneRetiredArtifactsAsync(...args),
  extractRuntimeArchive,
  validatePayloadManifest,
  validateRuntimeManifest,
  RUNTIME_DIRECTORY_PATTERN,
};

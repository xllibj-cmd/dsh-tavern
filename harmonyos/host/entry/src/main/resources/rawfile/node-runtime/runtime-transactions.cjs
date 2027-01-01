'use strict';
// Durable transaction is authoritative; selection is a compatibility mirror.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const STATE = 'dsh-runtime-install-state.json';
const SELECT = 'dsh-host-selection.json';
const OP = 'dsh-runtime-operation.json';
const DIRECTORY =
  /^dsh-(?:runtime|runtime-perf-v[0-9]+|tavern-runtime-(?:device|v[0-9]+(?:-[a-f0-9]{8,16})?(?:-repair-[a-f0-9]{8})?))$/;
const SUPPORTED_DSH_VERSIONS = new Set(['0.2.2-rc.5', '0.1.5-rc.2']);
const PHASES = new Set(['preparing', 'extracting', 'published', 'booting', 'confirmed', 'failed']);
function read(filename) {
  if (!fs.existsSync(filename)) return null;
  const info = fs.lstatSync(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 512 * 1024) throw Error('INSTALL_STATE_CORRUPT');
  try {
    return JSON.parse(fs.readFileSync(filename, 'utf8'));
  } catch {
    throw Error('INSTALL_STATE_CORRUPT');
  }
}
function atomic(filename, value) {
  const temp = filename + '.tmp-' + crypto.randomBytes(4).toString('hex');
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, filename);
  const dir = fs.openSync(path.dirname(filename), 'r');
  try {
    fs.fsyncSync(dir);
  } finally {
    fs.closeSync(dir);
  }
}
function validDescriptor(value) {
  if (!value || !DIRECTORY.test(value.runtimeDirectory || '') || !['web', 'tavern'].includes(value.mode))
    throw Error('INVALID_RUNTIME_SELECTION');
  if (
    !value.runtime ||
    !/^[a-f0-9]{64}$/.test(value.runtime.treeSha256 || '') ||
    !/^[a-f0-9]{64}$/.test(value.runtime.manifestSha256 || '') ||
    !SUPPORTED_DSH_VERSIONS.has(value.dshVersion)
  )
    throw Error('INSTALL_STATE_CORRUPT');
  return value;
}
function descriptor(parent, name, mode, payload) {
  if (!DIRECTORY.test(name || '') || !['web', 'tavern'].includes(mode)) throw Error('INVALID_RUNTIME_SELECTION');
  const root = path.join(parent, name);
  require('./runtime-integrity.cjs').assertManagedParent(root);
  const manifestPath = path.join(root, 'runtime-manifest.json');
  const info = fs.lstatSync(manifestPath);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024) throw Error('INVALID_RUNTIME_MANIFEST');
  const bytes = fs.readFileSync(manifestPath);
  const manifest = JSON.parse(bytes);
  if (!SUPPORTED_DSH_VERSIONS.has(manifest.dshVersion)) throw Error('MANIFEST_VERSION_MISMATCH');
  if (manifest.files === undefined && manifest.bytes === undefined && manifest.treeSha256 === undefined)
    throw Error('LEGACY_RUNTIME_UNVERIFIABLE');
  return {
    runtimeDirectory: name,
    mode,
    dshVersion: manifest.dshVersion,
    payloadSha256: payload?.archive.sha256 || null,
    hostCompatibility: manifest.dshVersion === '0.2.2-rc.5' ? 'harmony-v36-v1' : 'harmony-basic-v1',
    runtime: {
      files: manifest.files,
      bytes: manifest.bytes,
      treeSha256: manifest.treeSha256,
      manifestSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    },
  };
}
async function verify(parent, value, progress, mode = 'full') {
  validDescriptor(value);
  const integrity = require('./runtime-integrity.cjs');
  const start = performance.now();
  const target = path.join(parent, value.runtimeDirectory);
  if (mode === 'fast') {
    integrity.verifyRuntimeFast(target, value.runtime, { onProgress: progress });
  } else {
    await integrity.verifyRuntimeTree(target, value.runtime, { onProgress: progress });
  }
  return Math.round(performance.now() - start);
}
function save(parent, state, checkpoint) {
  atomic(path.join(parent, STATE), state);
  checkpoint?.(state.phase, structuredClone(state));
}
function mirror(parent, current) {
  if (current)
    atomic(path.join(parent, SELECT), {
      schema: 1,
      runtimeDirectory: current.runtimeDirectory,
      mode: current.mode,
      source: 'installer',
      payloadSha256: current.payloadSha256,
    });
}
function summary(state, extra = {}) {
  return {
    phase: state.phase,
    currentRuntimeDirectory: state.current?.runtimeDirectory || '',
    previousRuntimeDirectory: state.previous?.runtimeDirectory || '',
    candidateRuntimeDirectory: state.candidate?.runtimeDirectory || '',
    errorCode: state.errorCode || '',
    attempts: state.attempts || 0,
    ...extra,
  };
}
async function load(parent, progress) {
  const state = read(path.join(parent, STATE));
  if (state?.schema === 2) {
    if (
      !Array.isArray(state.blocked) ||
      state.blocked.some((hash) => !/^[a-f0-9]{64}$/.test(hash)) ||
      !Number.isSafeInteger(state.attempts) ||
      state.attempts < 0
    )
      throw Error('INSTALL_STATE_CORRUPT');
    if (!PHASES.has(state.phase)) throw Error('INSTALL_STATE_CORRUPT');
    for (const key of ['current', 'previous']) if (state[key]) validDescriptor(state[key]);
    if (state.candidate) {
      if (
        !DIRECTORY.test(state.candidate.runtimeDirectory || '') ||
        !/^[a-f0-9]{64}$/.test(state.candidate.payloadSha256 || '')
      )
        throw Error('INSTALL_STATE_CORRUPT');
      if (['published', 'booting'].includes(state.phase)) validDescriptor(state.candidate);
    }
    if (['preparing', 'extracting', 'published', 'booting'].includes(state.phase) && !state.candidate)
      throw Error('INSTALL_STATE_CORRUPT');
    if (state.phase === 'confirmed' && state.candidate) throw Error('INSTALL_STATE_CORRUPT');
    if (state.phase === 'booting' && (typeof state.bootId !== 'string' || !state.bootId || state.bootId.length > 100))
      throw Error('INSTALL_STATE_CORRUPT');
    // Malformed mirror fails loudly; a valid stale mirror may be reconciled.
    const mirror = read(path.join(parent, SELECT));
    if (
      mirror &&
      (mirror.schema !== 1 ||
        !DIRECTORY.test(mirror.runtimeDirectory || '') ||
        !['web', 'tavern'].includes(mirror.mode))
    )
      throw Error('INVALID_RUNTIME_SELECTION');
    return state;
  }
  if (state && state.schema !== 1) throw Error('INSTALL_STATE_CORRUPT');
  const selection = read(path.join(parent, SELECT));
  const migrated = {
    schema: 2,
    phase: 'confirmed',
    current: null,
    previous: null,
    candidate: null,
    blocked: [],
    attempts: 0,
    operationId: '',
  };
  if (selection) {
    if (selection.schema !== 1) throw Error('INVALID_RUNTIME_SELECTION');
    try {
      migrated.current = descriptor(parent, selection.runtimeDirectory, selection.mode);
      await verify(parent, migrated.current, progress);
    } catch (error) {
      if (error.message !== 'LEGACY_RUNTIME_UNVERIFIABLE') throw error;
      migrated.current = null;
      migrated.phase = 'failed';
      migrated.errorCode = 'LEGACY_RUNTIME_UNVERIFIABLE';
      migrated.unverifiableLegacyRuntimeDirectory = selection.runtimeDirectory;
    }
  }
  if (state?.previousRuntimeDirectory && state.previousRuntimeDirectory !== migrated.current?.runtimeDirectory) {
    try {
      migrated.previous = descriptor(parent, state.previousRuntimeDirectory, state.previousMode || 'tavern');
      await verify(parent, migrated.previous, progress);
    } catch (error) {
      if (error.message !== 'LEGACY_RUNTIME_UNVERIFIABLE') throw error;
      migrated.previous = null;
      migrated.unverifiablePreviousRuntimeDirectory = state.previousRuntimeDirectory;
    }
  }
  // A v1 pending attempt is not trusted as successful after migration.
  if (
    state &&
    (state.status === 'failed' ||
      (state.status === 'pending' &&
        (state.stages?.publish?.status === 'passed' ||
          state.stages?.publish === 'passed' ||
          state.stages?.install === 'reused'))) &&
    state.runtimeDirectory !== migrated.current?.runtimeDirectory
  ) {
    if (state.payloadSha256) migrated.blocked.push(state.payloadSha256);
  }
  save(parent, migrated);
  return migrated;
}
async function resolveRuntime(options = {}) {
  const { root, launch = {}, configuration = {}, onProgress = () => {}, checkpoint, verifyMode = 'full' } = options;
  const parent = path.dirname(root);
  const confirmedVerifyMode = verifyMode === 'fast' ? 'fast' : 'full';
  if (configuration.runtimeRoot) {
    const bytes = fs.readFileSync(path.join(configuration.runtimeRoot, 'runtime-manifest.json'));
    const manifest = JSON.parse(bytes);
    const mode =
      configuration.mode ||
      (manifest.kind === 'harmony-tavern-v36' || manifest.kind === 'harmony-tavern-candidate' ? 'tavern' : 'web');
    const expected = { ...manifest, manifestSha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    const integrity = require('./runtime-integrity.cjs');
    if (confirmedVerifyMode === 'fast')
      integrity.verifyRuntimeFast(configuration.runtimeRoot, expected, { onProgress });
    else await integrity.verifyRuntimeTree(configuration.runtimeRoot, expected, { onProgress });
    return {
      runtimeRoot: configuration.runtimeRoot,
      mode,
      source: 'configuration',
      candidate: false,
      verifyMode: confirmedVerifyMode,
    };
  }
  require('./runtime-integrity.cjs').assertManagedParent(parent);
  const state = await load(parent, onProgress);
  const emit = (extra) => onProgress(summary(state, extra));
  const priorTimeout =
    /^host-[a-zA-Z0-9-]+$/.test(state.hostDirectory || '') &&
    fs.existsSync(path.join(parent, state.hostDirectory, 'startup-timeout.json'));
  if (state.phase === 'booting' || (priorTimeout && ['preparing', 'extracting', 'published'].includes(state.phase))) {
    if (state.candidate?.payloadSha256 && !state.blocked.includes(state.candidate.payloadSha256))
      state.blocked.push(state.candidate.payloadSha256);
    state.phase = 'failed';
    state.errorCode = 'CANDIDATE_INTERRUPTED';
    state.requestedAction = '';
    if (
      /^host-[a-zA-Z0-9-]+$/.test(state.hostDirectory || '') &&
      fs.existsSync(path.join(parent, state.hostDirectory, 'startup-timeout.json'))
    )
      state.errorCode = 'STARTUP_TIMEOUT';
    save(parent, state, checkpoint);
  }
  const operation = read(path.join(parent, OP));
  let retry = false;
  if (operation && operation.id !== state.operationId) {
    if (
      operation.schema !== 1 ||
      !['retry', 'rollback'].includes(operation.action) ||
      typeof operation.id !== 'string' ||
      operation.id.length > 100
    )
      throw Error('INVALID_INSTALL_OPERATION');
    state.operationId = operation.id;
    retry = operation.action === 'retry';
    state.requestedAction = operation.action;
    save(parent, state, checkpoint); // intent remains durable if process dies before completion
  } else retry = state.requestedAction === 'retry';
  if (state.requestedAction === 'rollback') {
    if (!state.previous) {
      state.requestedAction = '';
      state.errorCode = 'ROLLBACK_UNAVAILABLE';
      save(parent, state);
      throw Error('ROLLBACK_UNAVAILABLE');
    }
    try {
      await verify(parent, state.previous, onProgress);
    } catch (error) {
      state.requestedAction = '';
      state.errorCode = 'ROLLBACK_INTEGRITY_FAILED';
      save(parent, state);
      throw error;
    }
    const old = state.current;
    state.current = state.previous;
    state.previous = old;
    if (old?.payloadSha256 && !state.blocked.includes(old.payloadSha256)) state.blocked.push(old.payloadSha256);
    state.candidate = null;
    state.phase = 'confirmed';
    state.requestedAction = '';
    save(parent, state, checkpoint);
    mirror(parent, state.current);
  }
  if (state.unverifiableLegacyRuntimeDirectory && !state.current && !retry) throw Error('LEGACY_RUNTIME_UNVERIFIABLE');
  const payload = launch.runtimePayloadManifest
    ? require('./runtime-installer.cjs').validatePayloadManifest(read(launch.runtimePayloadManifest))
    : null;
  const same = payload && state.current?.payloadSha256 === payload.archive.sha256;
  const currentCompatible = Boolean(state.current && (!payload || state.current.dshVersion === payload.dshVersion));
  const recovered = state.phase === 'failed';
  if (!retry && (same || !payload || state.blocked.includes(payload.archive.sha256) || state.current?.mode === 'web')) {
    if (!currentCompatible) throw Error('RUNTIME_INSTALL_BLOCKED_AFTER_FAILURE');
    const activeVerifyMode =
      confirmedVerifyMode === 'fast' && state.phase === 'confirmed' && !recovered && !priorTimeout ? 'fast' : 'full';
    try {
      const verifyMs = await verify(parent, state.current, onProgress, activeVerifyMode);
      mirror(parent, state.current);
      emit({ verifyMs, verifyMode: activeVerifyMode });
      return {
        runtimeRoot: path.join(parent, state.current.runtimeDirectory),
        mode: state.current.mode,
        source: 'confirmed',
        candidate: false,
        verifyMode: activeVerifyMode,
        installState: summary(state, { verifyMs, verifyMode: activeVerifyMode }),
      };
    } catch (error) {
      if (state.current.payloadSha256 && !state.blocked.includes(state.current.payloadSha256))
        state.blocked.push(state.current.payloadSha256);
      state.errorCode = 'RUNTIME_INTEGRITY_FAILED';
      state.phase = 'failed';
      state.current = null;
      if (state.previous) {
        try {
          await verify(parent, state.previous, onProgress);
          state.current = state.previous;
          state.previous = null;
        } catch (previousError) {
          state.errorCode = 'ROLLBACK_INTEGRITY_FAILED';
          save(parent, state, checkpoint);
          throw previousError;
        }
      }
      save(parent, state, checkpoint);
      throw error;
    }
  }
  if (!payload) throw Error('RUNTIME_PAYLOAD_MISSING');
  const target = retry
    ? payload.runtimeDirectory + '-repair-' + crypto.randomBytes(4).toString('hex')
    : payload.runtimeDirectory;
  state.hostDirectory = path.basename(root);
  state.phase = 'preparing';
  state.candidate = { runtimeDirectory: target, payloadSha256: payload.archive.sha256 };
  state.attempts++;
  state.errorCode = '';
  save(parent, state, checkpoint);
  emit();
  try {
    const installed = await require('./runtime-installer.cjs').installRuntime({
      payloadPath: launch.runtimePayload,
      manifestPath: launch.runtimePayloadManifest,
      parentDirectory: parent,
      targetDirectory: target,
      skipPostExtractVerify: true,
      onProgress(value) {
        if (value.phase === 'extracting' && state.phase !== 'extracting') {
          state.phase = 'extracting';
          save(parent, state, checkpoint);
        }
        emit(value);
      },
    });
    state.candidate = descriptor(parent, target, 'tavern', payload);
    state.phase = 'published';
    save(parent, state, checkpoint);
    emit();
    const verifyMs = await verify(parent, state.candidate, onProgress);
    state.phase = 'booting';
    state.bootId = options.bootId || crypto.randomUUID();
    state.hostDirectory = path.basename(root);
    state.requestedAction = '';
    save(parent, state, checkpoint);
    emit({ verifyMs });
    return {
      runtimeRoot: installed.runtimeRoot,
      mode: 'tavern',
      source: 'payload',
      candidate: true,
      payload: { ...payload, runtimeDirectory: target },
      installState: summary(state, { verifyMs }),
      bootId: state.bootId,
    };
  } catch (error) {
    // Checkpoint throws simulate abrupt termination and must leave the checkpoint intact.
    if (error.code === 'SIMULATED_CRASH') throw error;
    state.phase = 'failed';
    state.errorCode = errorCode(error);
    state.requestedAction = '';
    if (!state.blocked.includes(payload.archive.sha256)) state.blocked.push(payload.archive.sha256);
    save(parent, state);
    emit();
    throw error;
  }
}
function errorCode(error) {
  const code = String(error?.message || 'INSTALL_FAILED');
  return /^[A-Z][A-Z0-9_]{0,80}$/.test(code) ? code : 'INSTALL_FAILED';
}
function commitRuntimeSelection(root, payload, receipt, { checkpoint } = {}) {
  const parent = path.dirname(root),
    state = read(path.join(parent, STATE));
  if (state?.schema !== 2) throw Error('INSTALL_TRANSACTION_MISSING');
  if (
    !receipt ||
    receipt.bootId !== state.bootId ||
    receipt.authenticated !== true ||
    receipt.frontendReady !== true ||
    receipt.businessReady !== true
  )
    throw Error('INVALID_INSTALL_RECEIPT');
  if (state.phase === 'confirmed' && state.current?.runtimeDirectory === payload.runtimeDirectory) return;
  if (
    state.phase !== 'booting' ||
    state.candidate?.runtimeDirectory !== payload.runtimeDirectory ||
    state.candidate.payloadSha256 !== payload.archive.sha256
  )
    throw Error('STALE_INSTALL_CANDIDATE');
  if (fs.existsSync(path.join(root, 'startup-timeout.json'))) throw Error('STARTUP_TIMEOUT');
  if (state.current?.runtimeDirectory !== state.candidate.runtimeDirectory) state.previous = state.current;
  state.current = state.candidate;
  state.candidate = null;
  state.phase = 'confirmed';
  state.errorCode = '';
  state.blocked = state.blocked.filter((hash) => hash !== payload.archive.sha256);
  save(parent, state, checkpoint);
  mirror(parent, state.current);
  return summary(state);
}
function markRuntimeInstallFailed(root, error) {
  const parent = path.dirname(root),
    state = read(path.join(parent, STATE));
  if (state?.schema !== 2 || state.phase === 'confirmed') return;
  state.phase = 'failed';
  state.errorCode = errorCode(error);
  state.requestedAction = '';
  if (state.candidate?.payloadSha256 && !state.blocked.includes(state.candidate.payloadSha256))
    state.blocked.push(state.candidate.payloadSha256);
  save(parent, state);
}
const STAGING_DIRECTORY =
  /^(?:\.runtime-install-[a-f0-9]+|\.tavern-v36-runtime-[a-zA-Z0-9_-]+|dsh-runtime-(?:device|v[0-9][a-zA-Z0-9._-]*)|dsh-tavern-runtime-v[0-9]+(?:-[a-f0-9]{8,16})?(?:-repair-[a-f0-9]{8})+)$/;
const PAYLOAD_DIRECTORY = /^(?:[a-f0-9]{64}|\.[a-f0-9]{64}-[a-zA-Z0-9-]+\.tmp)$/;
const HOST_DIRECTORY = /^host-(\d+)$/;

function isDuplicatePrevious(state) {
  return Boolean(
    state?.phase === 'confirmed' &&
      state?.current?.runtimeDirectory &&
      state?.previous?.runtimeDirectory &&
      state.previous.runtimeDirectory !== state.current.runtimeDirectory &&
      state.current.payloadSha256 &&
      state.previous.payloadSha256 === state.current.payloadSha256,
  );
}

function evictionCandidates(parent, state, options = {}) {
  const activeHostDirectory = typeof options.activeHostDirectory === 'string' ? options.activeHostDirectory : '';
  const activePayloadSha256 = typeof options.activePayloadSha256 === 'string' ? options.activePayloadSha256 : '';
  const keepHostDirectories =
    Number.isInteger(options.keepHostDirectories) && options.keepHostDirectories >= 0 ? options.keepHostDirectories : 5;
  const dropDuplicatePrevious = isDuplicatePrevious(state);
  const keepRuntimes = new Set(
    [
      state?.current?.runtimeDirectory,
      dropDuplicatePrevious ? null : state?.previous?.runtimeDirectory,
      state?.candidate?.runtimeDirectory,
      state?.unverifiableLegacyRuntimeDirectory,
      state?.unverifiablePreviousRuntimeDirectory,
    ].filter(Boolean),
  );
  const clearLegacyPayloads = options.clearLegacyPayloads === true;
  const keepPayloads = clearLegacyPayloads
    ? new Set([activePayloadSha256].filter(Boolean))
    : new Set(
        [
          state?.current?.payloadSha256,
          state?.previous?.payloadSha256,
          state?.candidate?.payloadSha256,
          activePayloadSha256,
        ].filter(Boolean),
      );
  const keepHosts = new Set([activeHostDirectory, state?.hostDirectory].filter(Boolean));
  const runtimes = [];
  const hostsAll = [];
  if (fs.existsSync(parent)) {
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const name = entry.name;
      if ((DIRECTORY.test(name) || STAGING_DIRECTORY.test(name)) && !keepRuntimes.has(name)) {
        runtimes.push(name);
        continue;
      }
      if (name === 'reliability-verification-v1' && path.basename(parent) !== 'reliability-verification-v1') {
        runtimes.push(name);
        continue;
      }
      const hostMatch = HOST_DIRECTORY.exec(name);
      if (hostMatch && !keepHosts.has(name)) {
        hostsAll.push({ name, ts: Number(hostMatch[1]) || 0 });
      }
    }
  }
  hostsAll.sort((a, b) => b.ts - a.ts || b.name.localeCompare(a.name));
  const hosts = hostsAll.slice(keepHostDirectories).map((item) => item.name);
  const payloads = [];
  const payloadRoot = path.join(parent, 'runtime-payload');
  if (fs.existsSync(payloadRoot)) {
    const info = fs.lstatSync(payloadRoot);
    if (!info.isSymbolicLink() && info.isDirectory()) {
      for (const entry of fs.readdirSync(payloadRoot, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        if (clearLegacyPayloads) {
          if (!keepPayloads.has(entry.name)) payloads.push(entry.name);
        } else if (entry.isDirectory() && PAYLOAD_DIRECTORY.test(entry.name) && !keepPayloads.has(entry.name)) {
          payloads.push(entry.name);
        }
      }
    }
  }
  runtimes.sort();
  payloads.sort();
  hosts.sort();
  return { runtimes, payloads, hosts };
}

function pruneRetiredArtifacts(parent, options = {}) {
  const integrity = require('./runtime-integrity.cjs');
  const managed = integrity.assertManagedParent(parent);
  const state = options.state || read(path.join(managed, STATE));
  if (!state || state.schema !== 2 || !state.current?.runtimeDirectory) {
    return { skipped: true, removedRuntimes: 0, removedPayloads: 0, removedHosts: 0, errors: [] };
  }
  const candidates = evictionCandidates(managed, state, options);
  const errors = [];
  const removeSafe = (target) => {
    try {
      const info = fs.lstatSync(target);
      if (info.isSymbolicLink() || !info.isDirectory()) return false;
      integrity.assertManagedParent(target);
      fs.rmSync(target, { recursive: true, force: true });
      return true;
    } catch (error) {
      errors.push(path.basename(target) + ':' + String(error?.code || error?.message || error));
      return false;
    }
  };
  let removedRuntimes = 0,
    removedPayloads = 0,
    removedHosts = 0;
  for (const name of candidates.runtimes) {
    if (removeSafe(path.join(managed, name))) removedRuntimes++;
  }
  const payloadRoot = path.join(managed, 'runtime-payload');
  for (const name of candidates.payloads) {
    if (removeSafe(path.join(payloadRoot, name))) removedPayloads++;
  }
  for (const name of candidates.hosts) {
    if (removeSafe(path.join(managed, name))) removedHosts++;
  }
  return { skipped: false, removedRuntimes, removedPayloads, removedHosts, errors };
}

function describeCleanupError(error) {
  return String(error?.code || error?.message || error);
}

async function pruneStaleUploadsAndCaches(homeRoot, activeCacheKey, staleUploadAgeMs = 2 * 60 * 60 * 1000) {
  let removedCaches = 0,
    removedUploads = 0;
  const errors = [];
  if (!homeRoot || typeof homeRoot !== 'string') return { removedCaches, removedUploads, errors };
  const cacheDir = path.join(homeRoot, '.cache');
  if (fs.existsSync(cacheDir)) {
    try {
      const info = fs.lstatSync(cacheDir);
      if (!info.isSymbolicLink() && info.isDirectory()) {
        for (const entry of fs.readdirSync(cacheDir, { withFileTypes: true })) {
          if (entry.isSymbolicLink()) continue;
          const isOldCc =
            entry.isDirectory() && entry.name.startsWith('v8-cc-') && entry.name !== 'v8-cc-' + activeCacheKey;
          const isOldResolve =
            entry.isFile() &&
            entry.name.startsWith('resolve-cache-') &&
            entry.name.endsWith('.json') &&
            entry.name !== 'resolve-cache-' + activeCacheKey + '.json';
          if (!isOldCc && !isOldResolve) continue;
          try {
            await fs.promises.rm(path.join(cacheDir, entry.name), { recursive: true, force: true });
            removedCaches++;
          } catch (error) {
            errors.push(entry.name + ':' + describeCleanupError(error));
          }
        }
      }
    } catch (error) {
      errors.push(path.basename(cacheDir) + ':' + describeCleanupError(error));
    }
  }
  const now = Date.now();
  const dataRoot = path.join(homeRoot, 'profile-data', 'tavern', 'data');
  for (const sub of ['tmp-card-archive-uploads', 'tmp-uploads']) {
    const dir = path.join(dataRoot, sub);
    if (!fs.existsSync(dir)) continue;
    try {
      const info = fs.lstatSync(dir);
      if (info.isSymbolicLink() || !info.isDirectory()) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        try {
          const st = fs.lstatSync(full);
          if (now - st.mtimeMs >= staleUploadAgeMs) {
            await fs.promises.rm(full, { recursive: true, force: true });
            removedUploads++;
          }
        } catch (error) {
          errors.push(path.basename(full) + ':' + describeCleanupError(error));
        }
      }
    } catch (error) {
      errors.push(path.basename(dir) + ':' + describeCleanupError(error));
    }
  }
  return { removedCaches, removedUploads, errors };
}

async function pruneRetiredArtifactsAsync(parent, options = {}) {
  const integrity = require('./runtime-integrity.cjs');
  const managed = integrity.assertManagedParent(parent);
  const state = options.state || read(path.join(managed, STATE));
  if (!state || state.schema !== 2 || !state.current?.runtimeDirectory) {
    return {
      skipped: true,
      removedRuntimes: 0,
      removedPayloads: 0,
      removedHosts: 0,
      removedCaches: 0,
      removedUploads: 0,
      errors: [],
    };
  }
  const candidates = evictionCandidates(managed, state, options);
  const errors = [];
  const removeSafe = async (target, allowFile = false) => {
    try {
      const info = fs.lstatSync(target);
      if (info.isSymbolicLink() || (!info.isDirectory() && !(allowFile && info.isFile()))) return false;
      integrity.assertManagedParent(target);
      await fs.promises.rm(target, { recursive: true, force: true });
      return true;
    } catch (error) {
      errors.push(path.basename(target) + ':' + String(error?.code || error?.message || error));
      return false;
    }
  };
  let removedRuntimes = 0,
    removedPayloads = 0,
    removedHosts = 0;
  const dupPrevName = isDuplicatePrevious(state) ? state.previous.runtimeDirectory : '';
  let removedDupPrev = false;
  for (const name of candidates.runtimes) {
    if (await removeSafe(path.join(managed, name))) {
      removedRuntimes++;
      if (name === dupPrevName) removedDupPrev = true;
    }
  }
  if (removedDupPrev && !options.state) {
    try {
      state.previous = null;
      save(managed, state);
    } catch (error) {
      errors.push('state:' + describeCleanupError(error));
    }
  }
  const payloadRoot = path.join(managed, 'runtime-payload');
  for (const name of candidates.payloads) {
    if (await removeSafe(path.join(payloadRoot, name), options.clearLegacyPayloads === true)) removedPayloads++;
  }
  if (options.clearLegacyPayloads === true && fs.existsSync(payloadRoot)) {
    try {
      if (fs.readdirSync(payloadRoot).length === 0) await fs.promises.rm(payloadRoot, { recursive: true, force: true });
    } catch (error) {
      errors.push(path.basename(payloadRoot) + ':' + describeCleanupError(error));
    }
  }
  for (const name of candidates.hosts) {
    if (await removeSafe(path.join(managed, name))) removedHosts++;
  }
  const extra = await pruneStaleUploadsAndCaches(
    options.homeRoot,
    options.activeCacheKey || '',
    options.staleUploadAgeMs,
  );
  return {
    skipped: false,
    removedRuntimes,
    removedPayloads,
    removedHosts,
    removedCaches: extra.removedCaches,
    removedUploads: extra.removedUploads,
    errors: [...errors, ...(extra.errors || [])],
  };
}

module.exports = {
  resolveRuntime,
  commitRuntimeSelection,
  markRuntimeInstallFailed,
  evictionCandidates,
  pruneRetiredArtifacts,
  pruneRetiredArtifactsAsync,
};

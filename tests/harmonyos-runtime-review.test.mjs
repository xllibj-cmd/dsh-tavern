import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { packageRuntimePayload } from '../harmonyos/host/tools/package-runtime-payload.mjs';
const require = createRequire(import.meta.url);
const api = require('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/runtime-installer.cjs');

// Only synthetic files under a fresh temp parent; no phone, installed runtime,
// user home, credentials or main-code mutation. Exercise the public transaction API.
async function fixture(t) {
  const parent = realpathSync(await mkdtemp(path.join(tmpdir(), 'harmony-review-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'host-1');
  await mkdir(root);
  const statePath = path.join(parent, 'dsh-runtime-install-state.json');
  const json = async file => JSON.parse(await readFile(file, 'utf8'));
  const state = () => json(statePath);
  async function payload(version, text) {
    const source = path.join(parent, 'source-' + version), destination = path.join(parent, 'payload-' + version);
    await mkdir(source);
    await writeFile(path.join(source, 'one.txt'), text);
    const treeSha256 = createHash('sha256').update('one.txt\0').update(text).digest('hex');
    await writeFile(path.join(source, 'runtime-manifest.json'), JSON.stringify({
      schema: 1, kind: 'harmony-tavern-candidate', dshVersion: '0.1.5-rc.2', tavernVersion: '2.7.0',
      files: 1, bytes: Buffer.byteLength(text), treeSha256,
      profile: { name: 'harmony-tavern', dataProfile: 'tavern-mobile', mobileCapabilities: 'harmonyos-basic' }
    }));
    const manifest = await packageRuntimePayload({ source, destination, runtimeSequence: version });
    return { manifest, launch: { runtimePayload: path.join(destination, 'runtime-payload.tar.gz'),
      runtimePayloadManifest: path.join(destination, 'runtime-payload.json') } };
  }
  const operation = (action, id) => writeFile(path.join(parent, 'dsh-runtime-operation.json'), JSON.stringify({ schema: 1, action, id }));
  const resolve = (p, bootId, extra = {}) => api.resolveRuntime({ root, launch: p.launch, bootId, ...extra });
  const commit = (decision, bootId) => api.commitRuntimeSelection(root, decision.payload,
    { bootId, authenticated: true, frontendReady: true, businessReady: true });
  async function legacy() {
    const directory = path.join(parent, 'dsh-runtime');
    await mkdir(directory);
    await writeFile(path.join(directory, 'runtime-manifest.json'), JSON.stringify({ dshVersion: '0.1.5-rc.2', source: 'legacy' }));
    await writeFile(path.join(directory, 'keep'), 'old-runtime-data');
    await writeFile(path.join(parent, 'dsh-host-selection.json'), JSON.stringify({ schema: 1, runtimeDirectory: 'dsh-runtime', mode: 'web' }));
    return directory;
  }
  return { parent, root, payload, operation, resolve, commit, state, statePath, json, legacy };
}

for (const phase of ['preparing', 'extracting', 'published']) {
  test(`native timeout after explicit retry at ${phase} does not reuse the consumed intent`, async t => {
    const f = await fixture(t), a = await f.payload(13, 'alpha'), b = await f.payload(14, 'bravo');
    f.commit(await f.resolve(a, 'a'), 'a');
    await f.operation('retry', 'retry-once');
    await assert.rejects(f.resolve(b, 'b', { checkpoint(value) {
      if (value === phase) throw Object.assign(Error('interrupted'), { code: 'SIMULATED_CRASH' });
    } }), /interrupted/);
    const attempts = (await f.state()).attempts;
    await writeFile(path.join(f.root, 'startup-timeout.json'), JSON.stringify({ schema: 1, errorCode: 'STARTUP_TIMEOUT' }));
    const nextRoot = path.join(f.parent, 'host-2'); await mkdir(nextRoot);
    const next = await f.resolve(b, 'next', { root: nextRoot });
    assert.equal(next.candidate, false, 'native timeout must require a NEW retry operation');
    assert.equal(path.basename(next.runtimeRoot), a.manifest.runtimeDirectory);
    assert.equal((await f.state()).attempts, attempts);
    assert.equal((await f.state()).errorCode, 'STARTUP_TIMEOUT');
  });
}

test('legacy migration never fabricates a trusted descriptor and preserves data until explicit repair', async t => {
  const f = await fixture(t), b = await f.payload(14, 'bravo'), legacy = await f.legacy();
  await mkdir(path.join(f.parent, 'dsh-home-harmony-v2'));
  await writeFile(path.join(f.parent, 'dsh-home-harmony-v2', 'keep'), 'user-data');
  for (const bootId of ['a', 'b']) await assert.rejects(f.resolve(b, bootId), /LEGACY_RUNTIME_UNVERIFIABLE/);
  const state = await f.state();
  assert.equal(state.current, null); assert.equal(state.previous, null);
  assert.equal(state.unverifiableLegacyRuntimeDirectory, 'dsh-runtime');
  assert.equal(state.attempts, 0);
  await f.operation('retry', 'repair-legacy');
  const repaired = await f.resolve(b, 'repair'); f.commit(repaired, 'repair');
  assert.match(path.basename(repaired.runtimeRoot), /^dsh-tavern-runtime-v14-[a-f0-9]{8}-repair-[a-f0-9]{8}$/);
  assert.equal((await f.state()).previous, null);
  assert.equal(await readFile(path.join(legacy, 'keep'), 'utf8'), 'old-runtime-data');
  assert.equal(await readFile(path.join(f.parent, 'dsh-home-harmony-v2', 'keep'), 'utf8'), 'user-data');
});

test('unavailable rollback cannot bypass the explicit-retry gate for an unverifiable legacy runtime', async t => {
  const f = await fixture(t), b = await f.payload(14, 'bravo'); await f.legacy();
  await assert.rejects(f.resolve(b, 'a'), /LEGACY_RUNTIME_UNVERIFIABLE/);
  await f.operation('rollback', 'rollback-no-previous');
  await assert.rejects(f.resolve(b, 'b'), /ROLLBACK_UNAVAILABLE/);
  await assert.rejects(f.resolve(b, 'c'), /LEGACY_RUNTIME_UNVERIFIABLE/);
  assert.equal((await f.state()).attempts, 0);
});

// Narrow source-level gate regression, not a full boot/ArkWeb integration test.
// The actual gate body runs unchanged with an injected clock; no 180s sleep.
test('boot readiness gate accepts reconnect after 180s only following completed startup', () => {
  const source = readFileSync(new URL('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/boot-server.cjs', import.meta.url), 'utf8');
  const begin = source.indexOf('  const checkDeadline =');
  const end = source.indexOf('\n  try {', begin);
  assert.ok(begin >= 0 && end > begin);
  let elapsedMs = 20;
  const context = { fs: { existsSync: () => false }, path, root: '/synthetic/host-1', expired: false,
    elapsed: () => elapsedMs, startupComplete: false, latestTiming: null,
    report: { authentication: { remoteReady: true, sessionListRpc: true } },
    runtimeDecision: { candidate: false }, candidateCommitted: false, startupTimer: 1,
    clearTimeout() {}, writeStatus() {}, statusPath: '/synthetic/host-1/node-status.json' };
  vm.createContext(context);
  vm.runInContext(source.slice(begin, end) + '\nglobalThis.ack = confirmReady;', context);
  context.ack({ frontendReady: true });
  assert.equal(context.startupComplete, true);
  elapsedMs = 180001;
  context.ack({ frontendReady: false });
  assert.doesNotThrow(() => context.ack({ frontendReady: true }));
  assert.equal(context.report.timing.frontendReady, true);
  context.startupComplete = false;
  assert.throws(() => context.ack({ frontendReady: true }), /STARTUP_TIMEOUT/);
});

test('candidate confirmation keeps measured verification and progress while publishing confirmed selection', () => {
  const source = readFileSync(new URL('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/boot-server.cjs', import.meta.url), 'utf8');
  const begin = source.indexOf('  const checkDeadline =');
  const end = source.indexOf('\n  try {', begin);
  assert.ok(begin >= 0 && end > begin);
  const commits = [], published = [];
  const payload = { runtimeDirectory: 'dsh-tavern-runtime-v14-12345678' };
  const context = { fs: { existsSync: () => false }, path, root: '/synthetic/host-1', expired: false,
    elapsed: () => 200, startupComplete: false, latestTiming: null,
    report: { authentication: { remoteReady: true, sessionListRpc: true }, runtimeInstall: {
      phase: 'booting', verifyMs: 123, files: 4, bytes: 10, totalFiles: 8, totalBytes: 20,
      currentRuntimeDirectory: 'dsh-tavern-runtime-v13-87654321', candidateRuntimeDirectory: payload.runtimeDirectory
    } },
    runtimeDecision: { candidate: true, payload }, candidateCommitted: false, startupTimer: 1,
    commitRuntimeSelection(root, value, receipt) {
      commits.push({ root, value, receipt: structuredClone(receipt) });
      return { phase: 'confirmed', currentRuntimeDirectory: payload.runtimeDirectory,
        candidateRuntimeDirectory: '', errorCode: '' };
    },
    clearTimeout() {}, writeStatus(_path, report) { published.push(structuredClone(report)); },
    statusPath: '/synthetic/host-1/node-status.json' };
  vm.createContext(context);
  vm.runInContext(source.slice(begin, end) + '\nglobalThis.ack = confirmReady;', context);
  context.ack({ bootId: 'candidate-boot', frontendReady: true, businessReady: true });
  assert.equal(commits.length, 1);
  assert.equal(commits[0].root, '/synthetic/host-1');
  assert.equal(commits[0].value, payload);
  assert.deepEqual(commits[0].receipt, { bootId: 'candidate-boot', authenticated: true, frontendReady: true, businessReady: true });
  assert.deepEqual(published.at(-1).runtimeInstall, {
    phase: 'confirmed', verifyMs: 123, files: 4, bytes: 10, totalFiles: 8, totalBytes: 20,
    currentRuntimeDirectory: 'dsh-tavern-runtime-v14-12345678', candidateRuntimeDirectory: '', errorCode: ''
  });
  assert.equal(context.candidateCommitted, true);
  assert.equal(context.startupComplete, true);
  context.ack({ bootId: 'candidate-boot', frontendReady: true, businessReady: true });
  assert.equal(commits.length, 1, 'repeated readiness must not recommit the candidate');
  assert.equal(published.at(-1).runtimeInstall.verifyMs, 123);
});

import { realpathSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { packageRuntimePayload } from '../harmonyos/host/tools/package-runtime-payload.mjs';
const require = createRequire(import.meta.url);
const api = require('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/runtime-installer.cjs');
async function fixture(t) {
  const parent = realpathSync(await mkdtemp(path.join(tmpdir(), 'harmony-txn-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'host-1');
  await mkdir(root);
  async function payload(version, text) {
    const source = path.join(parent, 'source-' + version);
    const destination = path.join(parent, 'payload-' + version);
    await mkdir(source);
    await writeFile(path.join(source, 'one.txt'), text);
    const treeSha256 = createHash('sha256')
      .update('one.txt' + String.fromCharCode(0))
      .update(text)
      .digest('hex');
    await writeFile(
      path.join(source, 'runtime-manifest.json'),
      JSON.stringify({
        schema: 1,
        kind: 'harmony-tavern-candidate',
        dshVersion: '0.1.5-rc.2',
        tavernVersion: '2.7.0',
        files: 1,
        bytes: Buffer.byteLength(text),
        treeSha256,
        profile: { name: 'harmony-tavern', dataProfile: 'tavern-mobile', mobileCapabilities: 'harmonyos-basic' },
      }),
    );
    const manifest = await packageRuntimePayload({ source, destination, runtimeSequence: version });
    return {
      manifest,
      launch: {
        runtimePayload: path.join(destination, 'runtime-payload.tar.gz'),
        runtimePayloadManifest: path.join(destination, 'runtime-payload.json'),
      },
    };
  }
  const resolve = (p, id) => api.resolveRuntime({ root, launch: p.launch, bootId: id });
  const commit = (decision, id) =>
    api.commitRuntimeSelection(root, decision.payload, {
      bootId: id,
      authenticated: true,
      frontendReady: true,
      businessReady: true,
    });
  const state = async () => JSON.parse(await readFile(path.join(parent, 'dsh-runtime-install-state.json'), 'utf8'));
  return { parent, root, payload, resolve, commit, state };
}

test('confirmed release cold starts do not overwrite the previous successful release', async (t) => {
  const f = await fixture(t);
  const a = await f.payload(13, 'alpha');
  f.commit(await f.resolve(a, 'a'), 'a');
  const b = await f.payload(14, 'bravo');
  f.commit(await f.resolve(b, 'b'), 'b');
  const repeat = await f.resolve(b, 'c');
  assert.equal(repeat.candidate, false);
  assert.equal((await f.state()).previous.runtimeDirectory, a.manifest.runtimeDirectory);
});

test('unconfirmed candidate falls back on next cold start and is blocked until explicit retry', async (t) => {
  const f = await fixture(t),
    a = await f.payload(13, 'alpha'),
    b = await f.payload(14, 'bravo');
  f.commit(await f.resolve(a, 'a'), 'a');
  await f.resolve(b, 'b'); // process ends without receipt
  const recovered = await f.resolve(b, 'c');
  assert.equal(recovered.candidate, false);
  assert.equal(path.basename(recovered.runtimeRoot), a.manifest.runtimeDirectory);
  assert.equal((await f.state()).errorCode, 'CANDIDATE_INTERRUPTED');
  await writeFile(
    path.join(f.parent, 'dsh-runtime-operation.json'),
    JSON.stringify({ schema: 1, id: 'retry-1', action: 'retry' }),
  );
  const retried = await f.resolve(b, 'd');
  assert.equal(retried.candidate, true);
  assert.match(path.basename(retried.runtimeRoot), /-repair-[a-f0-9]{8}$/);
  f.commit(retried, 'd');
  assert.equal((await f.state()).phase, 'confirmed');
});

test('every extraction or publication checkpoint can resume without changing the old selection', async (t) => {
  for (const phase of ['preparing', 'extracting', 'published']) {
    const f = await fixture(t),
      a = await f.payload(13, 'alpha'),
      b = await f.payload(14, 'bravo');
    f.commit(await f.resolve(a, 'a'), 'a');
    await assert.rejects(
      api.resolveRuntime({
        root: f.root,
        launch: b.launch,
        bootId: 'b',
        checkpoint(value) {
          if (value === phase) throw Object.assign(Error('crash'), { code: 'SIMULATED_CRASH' });
        },
      }),
      /crash/,
    );
    const selected = JSON.parse(await readFile(path.join(f.parent, 'dsh-host-selection.json'), 'utf8'));
    assert.equal(selected.runtimeDirectory, a.manifest.runtimeDirectory);
    const resumed = await f.resolve(b, 'c');
    f.commit(resumed, 'c');
    assert.equal((await f.state()).current.runtimeDirectory, b.manifest.runtimeDirectory);
  }
});

test('wrong boot id, missing authentication and a timeout marker cannot confirm a candidate', async (t) => {
  const f = await fixture(t),
    a = await f.payload(13, 'alpha'),
    decision = await f.resolve(a, 'a');
  for (const receipt of [
    { bootId: 'wrong', authenticated: true, frontendReady: true, businessReady: true },
    { bootId: 'a', authenticated: false, frontendReady: true, businessReady: true },
    {},
  ])
    assert.throws(() => api.commitRuntimeSelection(f.root, decision.payload, receipt), /INVALID_INSTALL_RECEIPT/);
  await writeFile(path.join(f.root, 'startup-timeout.json'), '{}');
  assert.throws(() => f.commit(decision, 'a'), /STARTUP_TIMEOUT/);
  assert.equal((await f.state()).phase, 'booting');
});

test('file damage is detected before loading and a previous release is selected on the next launch', async (t) => {
  const f = await fixture(t),
    a = await f.payload(13, 'alpha'),
    b = await f.payload(14, 'bravo');
  f.commit(await f.resolve(a, 'a'), 'a');
  f.commit(await f.resolve(b, 'b'), 'b');
  await writeFile(path.join(f.parent, b.manifest.runtimeDirectory, 'one.txt'), 'WRONG');
  await assert.rejects(f.resolve(b, 'c'), /RUNTIME_TREE_MISMATCH/);
  const after = await f.resolve(b, 'd');
  assert.equal(path.basename(after.runtimeRoot), a.manifest.runtimeDirectory);
  assert.equal(await readFile(path.join(f.parent, b.manifest.runtimeDirectory, 'one.txt'), 'utf8'), 'WRONG');
});

test('malformed transaction or selection never silently resets to a default', async (t) => {
  const f = await fixture(t),
    a = await f.payload(13, 'alpha');
  await writeFile(path.join(f.parent, 'dsh-runtime-install-state.json'), '{');
  await assert.rejects(f.resolve(a, 'a'), /INSTALL_STATE_CORRUPT/);
  assert.equal(await readFile(path.join(f.parent, 'dsh-runtime-install-state.json'), 'utf8'), '{');
});

test('manual rollback swaps only verified descriptors and repeated operation ids are not replayed', async (t) => {
  const f = await fixture(t),
    a = await f.payload(13, 'alpha'),
    b = await f.payload(14, 'bravo');
  f.commit(await f.resolve(a, 'a'), 'a');
  f.commit(await f.resolve(b, 'b'), 'b');
  await writeFile(
    path.join(f.parent, 'dsh-runtime-operation.json'),
    JSON.stringify({ schema: 1, action: 'rollback', id: 'once' }),
  );
  for (const id of ['c', 'd'])
    assert.equal(path.basename((await f.resolve(b, id)).runtimeRoot), a.manifest.runtimeDirectory);
  assert.equal((await f.state()).previous.runtimeDirectory, b.manifest.runtimeDirectory);
});

test('confirmation persisted before a mirror write crash is reconciled without replaying the candidate', async (t) => {
  const f = await fixture(t),
    a = await f.payload(13, 'alpha'),
    b = await f.payload(14, 'bravo');
  f.commit(await f.resolve(a, 'a'), 'a');
  const decision = await f.resolve(b, 'b');
  assert.throws(
    () =>
      api.commitRuntimeSelection(
        f.root,
        decision.payload,
        { bootId: 'b', authenticated: true, frontendReady: true, businessReady: true },
        {
          checkpoint() {
            throw Error('mirror-crash');
          },
        },
      ),
    /mirror-crash/,
  );
  const next = await f.resolve(b, 'c');
  assert.equal(next.candidate, false);
  assert.equal((await f.state()).previous.runtimeDirectory, a.manifest.runtimeDirectory);
  assert.equal(
    JSON.parse(await readFile(path.join(f.parent, 'dsh-host-selection.json'), 'utf8')).runtimeDirectory,
    b.manifest.runtimeDirectory,
  );
});

test('an interrupted candidate on a fresh install stays blocked rather than retrying indefinitely', async (t) => {
  const f = await fixture(t),
    a = await f.payload(13, 'alpha');
  await f.resolve(a, 'a');
  await assert.rejects(f.resolve(a, 'b'), /RUNTIME_INSTALL_BLOCKED_AFTER_FAILURE/);
  await assert.rejects(f.resolve(a, 'c'), /RUNTIME_INSTALL_BLOCKED_AFTER_FAILURE/);
  assert.equal((await f.state()).attempts, 1);
});

test('failed retry intent and unavailable rollback are consumed, not replayed forever', async (t) => {
  const f = await fixture(t),
    a = await f.payload(13, 'alpha');
  f.commit(await f.resolve(a, 'a'), 'a');
  await writeFile(
    path.join(f.parent, 'dsh-runtime-operation.json'),
    JSON.stringify({ schema: 1, id: 'rollback-unavailable', action: 'rollback' }),
  );
  await assert.rejects(f.resolve(a, 'b'), /ROLLBACK_UNAVAILABLE/);
  assert.equal((await f.resolve(a, 'c')).candidate, false);
  const bad = await f.payload(14, 'bravo');
  await writeFile(bad.launch.runtimePayload, 'bad');
  await writeFile(
    path.join(f.parent, 'dsh-runtime-operation.json'),
    JSON.stringify({ schema: 1, id: 'retry-corrupt', action: 'retry' }),
  );
  await assert.rejects(f.resolve(bad, 'd'), /RUNTIME_PAYLOAD_ARCHIVE_MISMATCH/);
  const attempts = (await f.state()).attempts;
  assert.equal((await f.resolve(bad, 'e')).candidate, false);
  assert.equal((await f.state()).attempts, attempts);
});

test('native timeout while extracting is terminal, unlike ordinary extraction interruption', async (t) => {
  const f = await fixture(t),
    a = await f.payload(13, 'alpha'),
    b = await f.payload(14, 'bravo');
  f.commit(await f.resolve(a, 'a'), 'a');
  await assert.rejects(
    api.resolveRuntime({
      root: f.root,
      launch: b.launch,
      bootId: 'b',
      checkpoint(phase) {
        if (phase === 'extracting') throw Object.assign(Error('crash'), { code: 'SIMULATED_CRASH' });
      },
    }),
    /crash/,
  );
  await writeFile(path.join(f.root, 'startup-timeout.json'), '{}');
  const next = await f.resolve(b, 'c');
  assert.equal(next.candidate, false);
  assert.equal((await f.state()).errorCode, 'STARTUP_TIMEOUT');
});

test('real process death at each durable boundary retains successful runtime and user data', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const modulePath = path.resolve('harmonyos/host/entry/src/main/resources/rawfile/node-runtime/runtime-installer.cjs');
  for (const phase of ['preparing', 'extracting', 'published', 'booting']) {
    const f = await fixture(t),
      a = await f.payload(13, 'alpha'),
      b = await f.payload(14, 'bravo');
    f.commit(await f.resolve(a, 'a'), 'a');
    await mkdir(path.join(f.parent, 'dsh-home-harmony-v2'));
    await writeFile(path.join(f.parent, 'dsh-home-harmony-v2', 'keep'), 'old-data');
    const options = { root: f.root, launch: b.launch, bootId: 'killed' };
    const child = spawnSync(
      process.execPath,
      [
        '-e',
        `require(${JSON.stringify(modulePath)}).resolveRuntime({...${JSON.stringify(options)},checkpoint(p){if(p===${JSON.stringify(phase)})process.kill(process.pid,'SIGKILL')}}).catch(()=>process.exit(2))`,
      ],
      { timeout: 10000 },
    );
    assert.equal(child.signal, 'SIGKILL');
    const next = await f.resolve(b, 'next');
    if (phase === 'booting') assert.equal(path.basename(next.runtimeRoot), a.manifest.runtimeDirectory);
    else {
      assert.equal(next.candidate, true);
      f.commit(next, 'next');
    }
    assert.equal(await readFile(path.join(f.parent, a.manifest.runtimeDirectory, 'one.txt'), 'utf8'), 'alpha');
    assert.equal(await readFile(path.join(f.parent, 'dsh-home-harmony-v2', 'keep'), 'utf8'), 'old-data');
  }
});

test('a valid but stale web mirror never overrides the committed transaction', async (t) => {
  const f = await fixture(t),
    a = await f.payload(13, 'alpha');
  f.commit(await f.resolve(a, 'a'), 'a');
  await writeFile(
    path.join(f.parent, 'dsh-host-selection.json'),
    JSON.stringify({ schema: 1, runtimeDirectory: 'dsh-runtime', mode: 'web' }),
  );
  const next = await f.resolve(a, 'b');
  assert.equal(next.candidate, false);
  assert.equal(next.mode, 'tavern');
  assert.equal(path.basename(next.runtimeRoot), a.manifest.runtimeDirectory);
});

test('legacy prepublication pending install resumes while published unconfirmed candidate pauses', async (t) => {
  for (const published of [false, true]) {
    const f = await fixture(t),
      a = await f.payload(13, 'alpha'),
      b = await f.payload(14, 'bravo');
    f.commit(await f.resolve(a, 'a'), 'a');
    await writeFile(
      path.join(f.parent, 'dsh-runtime-install-state.json'),
      JSON.stringify({
        schema: 1,
        status: 'pending',
        payloadSha256: b.manifest.archive.sha256,
        runtimeDirectory: b.manifest.runtimeDirectory,
        stages: { publish: published ? { status: 'passed' } : undefined },
      }),
    );
    const next = await f.resolve(b, 'b');
    assert.equal(next.candidate, !published);
  }
});

test('inconsistent phase and candidate records fail closed without overwriting evidence', async (t) => {
  for (const patch of [
    { phase: 'booting', candidate: null },
    { phase: 'confirmed', candidate: { runtimeDirectory: 'dsh-tavern-runtime-v14', payloadSha256: 'a'.repeat(64) } },
    { phase: 'booting', bootId: '' },
  ]) {
    const f = await fixture(t),
      a = await f.payload(13, 'alpha');
    await f.resolve(a, 'a');
    const invalid = JSON.stringify({ ...(await f.state()), ...patch });
    await writeFile(path.join(f.parent, 'dsh-runtime-install-state.json'), invalid);
    await assert.rejects(f.resolve(a, 'b'), /INSTALL_STATE_CORRUPT/);
    assert.equal(await readFile(path.join(f.parent, 'dsh-runtime-install-state.json'), 'utf8'), invalid);
  }
});

test('unverifiable legacy P2 is retained and requires explicit repair instead of fabricated trust', async (t) => {
  const f = await fixture(t),
    a = await f.payload(14, 'alpha');
  await mkdir(path.join(f.parent, 'dsh-runtime'));
  await writeFile(
    path.join(f.parent, 'dsh-runtime/runtime-manifest.json'),
    JSON.stringify({ dshVersion: '0.1.5-rc.2', source: 'legacy', preparedAt: 'historical' }),
  );
  await writeFile(
    path.join(f.parent, 'dsh-host-selection.json'),
    JSON.stringify({ schema: 1, runtimeDirectory: 'dsh-runtime', mode: 'web' }),
  );
  await assert.rejects(f.resolve(a, 'a'), /LEGACY_RUNTIME_UNVERIFIABLE/);
  await writeFile(
    path.join(f.parent, 'dsh-runtime-operation.json'),
    JSON.stringify({ schema: 1, id: 'repair-legacy', action: 'retry' }),
  );
  const repaired = await f.resolve(a, 'b');
  assert.equal(repaired.candidate, true);
  f.commit(repaired, 'b');
  assert.equal((await f.state()).previous, null);
  assert.equal(
    JSON.parse(await readFile(path.join(f.parent, 'dsh-runtime/runtime-manifest.json'), 'utf8')).source,
    'legacy',
  );
});

test('two damaged releases persist failure without trusting either directory or erasing evidence', async (t) => {
  const f = await fixture(t),
    a = await f.payload(13, 'alpha'),
    b = await f.payload(14, 'bravo');
  f.commit(await f.resolve(a, 'a'), 'a');
  f.commit(await f.resolve(b, 'b'), 'b');
  for (const p of [a, b]) await writeFile(path.join(f.parent, p.manifest.runtimeDirectory, 'one.txt'), 'WRONG');
  await assert.rejects(f.resolve(b, 'c'), /RUNTIME_TREE_MISMATCH/);
  assert.equal((await f.state()).phase, 'failed');
  assert.equal((await f.state()).current, null);
  await assert.rejects(f.resolve(b, 'd'), /RUNTIME_INSTALL_BLOCKED_AFTER_FAILURE/);
  for (const p of [a, b])
    assert.equal(await readFile(path.join(f.parent, p.manifest.runtimeDirectory, 'one.txt'), 'utf8'), 'WRONG');
});
test('fast verify mode skips full tree hashing on confirmed restarts and falls back to full verification after failure', async (t) => {
  const f = await fixture(t),
    a = await f.payload(13, 'alpha'),
    b = await f.payload(14, 'bravo');
  f.commit(await f.resolve(a, 'a'), 'a');
  const fastRepeat = await api.resolveRuntime({ root: f.root, launch: a.launch, bootId: 'a2', verifyMode: 'fast' });
  assert.equal(fastRepeat.verifyMode, 'fast');
  assert.equal(fastRepeat.installState.verifyMode, 'fast');

  await api.resolveRuntime({ root: f.root, launch: b.launch, bootId: 'b-crash', verifyMode: 'fast' });
  await writeFile(path.join(f.parent, a.manifest.runtimeDirectory, 'one.txt'), 'ALPHA');
  await assert.rejects(
    api.resolveRuntime({ root: f.root, launch: b.launch, bootId: 'after-crash', verifyMode: 'fast' }),
    /RUNTIME_TREE_MISMATCH/,
  );
});

test('pruneRetiredArtifacts reclaims superseded runtimes, payloads and old host directories while preserving current, previous and user data', async (t) => {
  const { existsSync } = await import('node:fs');
  const f = await fixture(t),
    a = await f.payload(13, 'alpha'),
    b = await f.payload(14, 'bravo'),
    c = await f.payload(15, 'charlie');
  f.commit(await f.resolve(a, 'a'), 'a');
  f.commit(await f.resolve(b, 'b'), 'b');
  f.commit(await f.resolve(c, 'c'), 'c');

  await mkdir(path.join(f.parent, '.runtime-install-deadbeef'));
  await mkdir(path.join(f.parent, 'dsh-tavern-runtime-v12-11111111-repair-22222222'));
  await mkdir(path.join(f.parent, 'dsh-home-harmony-v3'));
  await writeFile(path.join(f.parent, 'dsh-home-harmony-v3', 'user.db'), 'keep-me');

  const oldSha = '1'.repeat(64);
  const keepCurrentSha = c.manifest.archive.sha256;
  const keepPreviousSha = b.manifest.archive.sha256;
  for (const shaDir of [oldSha, keepCurrentSha, keepPreviousSha, `.${oldSha}-tmp.tmp`]) {
    await mkdir(path.join(f.parent, 'runtime-payload', shaDir), { recursive: true });
    await writeFile(path.join(f.parent, 'runtime-payload', shaDir, 'runtime-payload.tar.gz'), 'x');
  }
  for (const ts of [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008]) {
    await mkdir(path.join(f.parent, `host-${ts}`));
  }

  const pruned = api.pruneRetiredArtifacts(f.parent, { activeHostDirectory: 'host-1008', keepHostDirectories: 5 });
  assert.equal(pruned.skipped, false);
  assert.equal(pruned.removedRuntimes, 3);
  assert.equal(pruned.removedPayloads, 2);
  assert.equal(pruned.removedHosts, 2);
  assert.deepEqual(pruned.errors, []);

  assert.equal(existsSync(path.join(f.parent, c.manifest.runtimeDirectory)), true);
  assert.equal(existsSync(path.join(f.parent, b.manifest.runtimeDirectory)), true);
  assert.equal(existsSync(path.join(f.parent, a.manifest.runtimeDirectory)), false);
  assert.equal(existsSync(path.join(f.parent, '.runtime-install-deadbeef')), false);
  assert.equal(existsSync(path.join(f.parent, 'runtime-payload', keepCurrentSha)), true);
  assert.equal(existsSync(path.join(f.parent, 'runtime-payload', keepPreviousSha)), true);
  assert.equal(existsSync(path.join(f.parent, 'runtime-payload', oldSha)), false);
  assert.equal(existsSync(path.join(f.parent, 'host-1008')), true);
  assert.equal(existsSync(path.join(f.parent, 'host-1003')), true);
  assert.equal(existsSync(path.join(f.parent, 'host-1002')), false);
  assert.equal(existsSync(path.join(f.parent, 'host-1001')), false);
  assert.equal(await readFile(path.join(f.parent, 'dsh-home-harmony-v3', 'user.db'), 'utf8'), 'keep-me');
});
test('pruneRetiredArtifactsAsync reclaims older runtimes asynchronously even after a failed candidate while keeping current, previous and candidate', async (t) => {
  const { existsSync } = await import('node:fs');
  const f = await fixture(t),
    a = await f.payload(13, 'alpha'),
    b = await f.payload(14, 'bravo'),
    c = await f.payload(15, 'charlie'),
    d = await f.payload(16, 'delta');
  f.commit(await f.resolve(a, 'a'), 'a');
  f.commit(await f.resolve(b, 'b'), 'b');
  f.commit(await f.resolve(c, 'c'), 'c');
  await f.resolve(d, 'd-interrupted');
  await f.resolve(d, 'fallback-to-c');
  assert.equal((await f.state()).phase, 'failed');

  const pruned = await api.pruneRetiredArtifactsAsync(f.parent, { activeHostDirectory: 'host-1' });
  assert.equal(pruned.skipped, false);
  assert.equal(pruned.removedRuntimes, 1);
  assert.equal(existsSync(path.join(f.parent, a.manifest.runtimeDirectory)), false);
  assert.equal(existsSync(path.join(f.parent, b.manifest.runtimeDirectory)), true);
  assert.equal(existsSync(path.join(f.parent, c.manifest.runtimeDirectory)), true);
  assert.equal(existsSync(path.join(f.parent, d.manifest.runtimeDirectory)), true);
});
test('pruneRetiredArtifactsAsync clears legacy files/runtime-payload when using resfile and removes stale caches and uploads', async (t) => {
  const { existsSync, utimesSync } = await import('node:fs');
  const f = await fixture(t),
    a = await f.payload(13, 'alpha');
  f.commit(await f.resolve(a, 'a'), 'a');
  const keepSha = a.manifest.archive.sha256;
  await mkdir(path.join(f.parent, 'runtime-payload', keepSha), { recursive: true });
  await writeFile(path.join(f.parent, 'runtime-payload', keepSha, 'runtime-payload.tar.gz'), 'x');

  const homeRoot = path.join(f.parent, 'dsh-home-harmony-v3');
  await mkdir(path.join(homeRoot, '.cache/v8-cc-old'), { recursive: true });
  await mkdir(path.join(homeRoot, '.cache/v8-cc-active'), { recursive: true });
  await writeFile(path.join(homeRoot, '.cache/resolve-cache-old.json'), '{}');
  await writeFile(path.join(homeRoot, '.cache/resolve-cache-active.json'), '{}');
  const uploadDir = path.join(homeRoot, 'profile-data/tavern/data/tmp-card-archive-uploads');
  await mkdir(uploadDir, { recursive: true });
  const staleUpload = path.join(uploadDir, 'card-archive-stale');
  const freshUpload = path.join(uploadDir, 'card-archive-fresh');
  await writeFile(staleUpload, 'old');
  await writeFile(freshUpload, 'new');
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
  utimesSync(staleUpload, threeHoursAgo, threeHoursAgo);

  const pruned = await api.pruneRetiredArtifactsAsync(f.parent, {
    activeHostDirectory: 'host-1',
    clearLegacyPayloads: true,
    homeRoot,
    activeCacheKey: 'active',
  });
  assert.equal(pruned.skipped, false);
  assert.equal(pruned.removedPayloads, 1);
  assert.equal(pruned.removedCaches, 2);
  assert.equal(pruned.removedUploads, 1);
  assert.equal(existsSync(path.join(f.parent, 'runtime-payload', keepSha)), false);
  assert.equal(existsSync(path.join(homeRoot, '.cache/v8-cc-old')), false);
  assert.equal(existsSync(path.join(homeRoot, '.cache/v8-cc-active')), true);
  assert.equal(existsSync(path.join(homeRoot, '.cache/resolve-cache-old.json')), false);
  assert.equal(existsSync(path.join(homeRoot, '.cache/resolve-cache-active.json')), true);
  assert.equal(existsSync(staleUpload), false);
  assert.equal(existsSync(freshUpload), true);
});
test('pruneRetiredArtifactsAsync reports cache and upload cleanup failures in errors instead of swallowing them', async (t) => {
  const { existsSync, utimesSync } = await import('node:fs');
  const f = await fixture(t),
    a = await f.payload(13, 'alpha');
  f.commit(await f.resolve(a, 'a'), 'a');
  const homeRoot = path.join(f.parent, 'dsh-home-harmony-v3');
  const oldCache = path.join(homeRoot, '.cache/v8-cc-old');
  await mkdir(oldCache, { recursive: true });
  const uploadDir = path.join(homeRoot, 'profile-data/tavern/data/tmp-card-archive-uploads');
  await mkdir(uploadDir, { recursive: true });
  const staleUpload = path.join(uploadDir, 'card-archive-stale');
  await writeFile(staleUpload, 'old');
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
  utimesSync(staleUpload, threeHoursAgo, threeHoursAgo);

  // Every recursive removal fails, as it would on a read-only or permission-denied sandbox directory.
  const fs = await import('node:fs');
  const realRm = fs.promises.rm;
  t.mock.method(fs.promises, 'rm', async (target, options) => {
    if (options && options.recursive) {
      const error = new Error('operation not permitted');
      error.code = 'EPERM';
      throw error;
    }
    return realRm(target, options);
  });

  const pruned = await api.pruneRetiredArtifactsAsync(f.parent, {
    activeHostDirectory: 'host-1',
    clearLegacyPayloads: true,
    homeRoot,
    activeCacheKey: 'active',
  });
  assert.equal(pruned.removedCaches, 0);
  assert.equal(pruned.removedUploads, 0);
  assert.ok(pruned.errors.includes('v8-cc-old:EPERM'), 'the stale compile cache failure is reported');
  assert.ok(pruned.errors.includes('card-archive-stale:EPERM'), 'the stale upload failure is reported');
  assert.ok(pruned.errors.every((entry) => entry.endsWith(':EPERM')));
  assert.equal(existsSync(oldCache), true);
  assert.equal(existsSync(staleUpload), true);
});

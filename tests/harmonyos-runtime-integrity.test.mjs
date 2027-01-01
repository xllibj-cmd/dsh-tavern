import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { tmpdir } from 'node:os';

const require = createRequire(import.meta.url);
const load = () => require('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/runtime-integrity.cjs');
const sha = (value) => createHash('sha256').update(value).digest('hex');
async function fixture(t) {
  const parent = await mkdtemp(path.join(realpathSync(tmpdir()), 'runtime-integrity-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'runtime');
  await mkdir(path.join(root, 'a'), { recursive: true });
  await writeFile(path.join(root, 'a/z'), 'hello');
  await writeFile(path.join(root, 'a.txt'), 'world');
  // Independently specified DFS ordering: a/z precedes a.txt, unlike flat sorting.
  const expected = { files: 2, bytes: 10, treeSha256: sha('a/z\0helloa.txt\0world') };
  await writeFile(path.join(root, 'runtime-manifest.json'), JSON.stringify(expected));
  return { parent, root, expected };
}

test('verifier returns the DFS tree digest and actual manifest hash with legacy or pinned baselines', async (t) => {
  const { root, expected } = await fixture(t);
  const { verifyRuntimeTree, assertManagedParent } = load();
  assert.equal(await assertManagedParent(root), root);
  const manifestSha256 = sha(await readFile(path.join(root, 'runtime-manifest.json')));
  for (const baseline of [expected, { ...expected, manifestSha256 }]) {
    const progress = [];
    const result = await verifyRuntimeTree(root, baseline, { onProgress: (event) => progress.push(event) });
    assert.equal(result.treeSha256, expected.treeSha256);
    assert.equal(result.manifestSha256, manifestSha256);
    assert.equal(result.files, 2);
    assert.equal(result.bytes, 10);
    assert.ok(progress.length > 0);
    assert.equal(progress.at(-1).bytes, 10);
  }
});

test('verifier enforces inventory bounds before hashing surplus content and validates baselines', async (t) => {
  const { root, expected } = await fixture(t);
  const { verifyRuntimeTree } = load();
  for (const invalid of [
    null,
    {},
    { ...expected, files: -1 },
    { ...expected, bytes: Infinity },
    { ...expected, manifestSha256: '' },
  ]) {
    await assert.rejects(verifyRuntimeTree(root, invalid), /INVALID_RUNTIME_EXPECTED/);
  }
  await assert.rejects(verifyRuntimeTree(root, { ...expected, bytes: 9 }), /INVENTORY/);
  await writeFile(path.join(root, 'z-extra'), '');
  const progress = [];
  await assert.rejects(verifyRuntimeTree(root, expected, { onProgress: (event) => progress.push(event) }), /INVENTORY/);
  assert.ok(progress.every((event) => event.files <= expected.files && event.bytes <= expected.bytes));
});

test('verifier rejects changed/missing files, pinned manifest changes, links and special nodes', async (t) => {
  const { symlink, unlink } = await import('node:fs/promises');
  const { execFileSync } = await import('node:child_process');
  const { verifyRuntimeTree, assertManagedParent } = load();
  const { parent, root, expected } = await fixture(t);
  const manifestSha256 = sha(await readFile(path.join(root, 'runtime-manifest.json')));
  await writeFile(path.join(root, 'a.txt'), 'WORLD');
  await assert.rejects(verifyRuntimeTree(root, expected), /TREE_MISMATCH/);
  await writeFile(path.join(root, 'a.txt'), 'world');
  await writeFile(path.join(root, 'runtime-manifest.json'), '{}');
  await assert.rejects(verifyRuntimeTree(root, { ...expected, manifestSha256 }), /MANIFEST_MISMATCH/);
  await unlink(path.join(root, 'runtime-manifest.json'));
  await assert.rejects(verifyRuntimeTree(root, expected), /MANIFEST_MISSING/);
  await writeFile(path.join(root, 'runtime-manifest.json'), '{}');
  await unlink(path.join(root, 'a.txt'));
  await assert.rejects(verifyRuntimeTree(root, expected), /INVENTORY/);
  await symlink('/etc/passwd', path.join(root, 'a.txt'));
  await assert.rejects(verifyRuntimeTree(root, expected), /SYMLINK/);
  await unlink(path.join(root, 'a.txt'));
  await writeFile(path.join(root, 'a.txt'), 'world');
  await symlink(root, path.join(parent, 'alias'));
  assert.throws(() => assertManagedParent(path.join(parent, 'alias/a')), /MANAGED_PARENT/);
  await assert.rejects(verifyRuntimeTree(path.join(parent, 'alias'), expected), /MANAGED_PARENT/);
  // Even a lexically normalised path must not hide a symlink component.
  assert.throws(() => assertManagedParent(path.join(parent, 'alias') + '/../runtime'), /MANAGED_PARENT/);
  if (process.platform !== 'win32') {
    execFileSync('mkfifo', [path.join(root, 'fifo')]);
    await assert.rejects(verifyRuntimeTree(root, expected), /SPECIAL/);
  }
});

test('large file verification cooperatively yields without whole-file reads', async (t) => {
  const { root } = await fixture(t);
  await rm(path.join(root, 'a'), { recursive: true });
  await rm(path.join(root, 'a.txt'));
  const content = Buffer.alloc(2 * 1024 * 1024, 120);
  await writeFile(path.join(root, 'large'), content);
  const expected = {
    files: 1,
    bytes: content.length,
    treeSha256: sha(Buffer.concat([Buffer.from('large\0'), content])),
  };
  let turns = 0,
    active = true;
  const tick = () => {
    if (active) {
      turns++;
      setImmediate(tick);
    }
  };
  setImmediate(tick);
  try {
    const result = await load().verifyRuntimeTree(root, expected);
    assert.equal(result.bytes, content.length);
    assert.ok(turns >= 32, `only ${turns} turns`);
  } finally {
    active = false;
  }
});

test('progress is throttled rather than emitted per file and ends with full verification totals', async (t) => {
  const { parent } = await fixture(t);
  const root = path.join(parent, 'many-files');
  await mkdir(root);
  const hash = createHash('sha256');
  for (let index = 0; index < 256; index++) {
    const name = String(index).padStart(3, '0');
    await writeFile(path.join(root, name), 'x');
    hash.update(name + '\0x');
  }
  const expected = { files: 256, bytes: 256, treeSha256: hash.digest('hex') };
  await writeFile(path.join(root, 'runtime-manifest.json'), JSON.stringify(expected));
  const events = [],
    start = performance.now();
  await load().verifyRuntimeTree(root, expected, {
    onProgress: (event) => events.push({ event, time: performance.now() }),
  });
  const duration = performance.now() - start;
  assert.ok(events.length <= Math.floor(duration / 200) + 1, `${events.length} progress events in ${duration}ms`);
  for (let index = 1; index < events.length - 1; index++) assert.ok(events[index].time - events[index - 1].time >= 190);
  assert.deepEqual(events.at(-1).event, {
    phase: 'verifying',
    files: 256,
    bytes: 256,
    totalFiles: 256,
    totalBytes: 256,
  });
});
test('fast verifier validates pinned manifest hash and tavern-v36 sentinels without full tree read', async (t) => {
  const { root, expected } = await fixture(t);
  const { verifyRuntimeFast } = load();
  const manifestSha256 = sha(await readFile(path.join(root, 'runtime-manifest.json')));
  const fast = verifyRuntimeFast(root, { ...expected, manifestSha256 });
  assert.equal(fast.mode, 'fast');
  assert.equal(fast.manifestSha256, manifestSha256);

  const v36Manifest = { ...expected, kind: 'harmony-tavern-v36' };
  const v36Bytes = JSON.stringify(v36Manifest);
  await writeFile(path.join(root, 'runtime-manifest.json'), v36Bytes);
  const v36Sha = sha(v36Bytes);
  assert.throws(() => verifyRuntimeFast(root, { ...expected, manifestSha256: v36Sha }), /RUNTIME_SENTINEL_MISSING/);

  for (const rel of [
    'node_modules/@deepseek-ai/dsh/package.json',
    'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js',
    'tavern-plugin/package.json',
    'tavern-plugin/lib/index.js',
    'tavern-plugin/lib/client.js',
  ]) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), '{}');
  }
  assert.equal(verifyRuntimeFast(root, { ...expected, manifestSha256: v36Sha }).mode, 'fast');
  await writeFile(path.join(root, 'runtime-manifest.json'), '{}');
  assert.throws(() => verifyRuntimeFast(root, { ...expected, manifestSha256: v36Sha }), /RUNTIME_MANIFEST_MISMATCH/);
});

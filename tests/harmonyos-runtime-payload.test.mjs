import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { packageRuntimePayload } from '../harmonyos/host/tools/package-runtime-payload.mjs';

async function createRuntimeTree(root) {
  await mkdir(path.join(root, 'a/b'), { recursive: true });
  await mkdir(path.join(root, 'empty'), { recursive: true });
  await writeFile(path.join(root, 'a/b/one.txt'), 'hello');
  await writeFile(path.join(root, 'two.txt'), 'world');
  const hash = createHash('sha256');
  hash.update('a/b/one.txt\0');
  hash.update(Buffer.from('hello'));
  hash.update('two.txt\0');
  hash.update(Buffer.from('world'));
  const manifest = {
    schema: 1,
    kind: 'harmony-tavern-candidate',
    dshVersion: '0.1.5-rc.2',
    tavernVersion: '2.7.0',
    files: 2,
    bytes: 10,
    treeSha256: hash.digest('hex'),
    profile: { name: 'harmony-tavern', dataProfile: 'tavern-mobile', mobileCapabilities: 'harmonyos-basic' }
  };
  await writeFile(path.join(root, 'runtime-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

test('runtime payload packer emits a deterministic USTAR/Gzip archive and excludes the runtime manifest from inventory', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-runtime-payload-'));
  try {
    const source = path.join(root, 'source');
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    const expected = await createRuntimeTree(source);
    const firstManifest = await packageRuntimePayload({ source, destination: first, runtimeSequence: 13 });
    const secondManifest = await packageRuntimePayload({ source, destination: second, runtimeSequence: 13 });
    assert.equal(firstManifest.schema, 1);
    assert.equal(firstManifest.kind, 'harmony-tavern-runtime-payload');
    assert.match(firstManifest.runtimeDirectory, /^dsh-tavern-runtime-v13-[a-f0-9]{8}$/);
    assert.equal(firstManifest.runtime.files, expected.files);
    assert.equal(firstManifest.runtime.bytes, expected.bytes);
    assert.equal(firstManifest.runtime.treeSha256, expected.treeSha256);
    assert.equal(firstManifest.archive.sha256, secondManifest.archive.sha256);
    assert.equal(firstManifest.archive.bytes, secondManifest.archive.bytes);
    assert.ok(existsSync(path.join(first, 'runtime-payload.tar.gz')));
    assert.ok((await readFile(path.join(first, 'runtime-payload.tar.gz'))).length > 0);
    assert.deepEqual(JSON.parse(await readFile(path.join(first, 'runtime-payload.json'), 'utf8')), firstManifest);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime payload packer rejects source/destination overlap and protected P2 paths', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-runtime-payload-guard-'));
  try {
    const source = path.join(root, 'source');
    await createRuntimeTree(source);
    await assert.rejects(packageRuntimePayload({ source, destination: path.join(source, 'nested') }), /overlap/i);
    const protectedDestination = path.join(process.cwd(), 'output/harmonyos-toolchain/dsh-runtime');
    await assert.rejects(packageRuntimePayload({ source, destination: protectedDestination }), /protected/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

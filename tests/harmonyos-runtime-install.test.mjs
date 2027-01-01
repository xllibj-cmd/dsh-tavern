import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { packageRuntimePayload } from '../harmonyos/host/tools/package-runtime-payload.mjs';

const require = createRequire(import.meta.url);
const installer = require('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/runtime-installer.cjs');

async function createRuntimeTree(root) {
  await mkdir(path.join(root, 'a/b'), { recursive: true });
  await mkdir(path.join(root, 'empty'), { recursive: true });
  await writeFile(path.join(root, 'a/b/one.txt'), 'hello');
  await writeFile(path.join(root, 'two.txt'), 'world');
  const hash = createHash('sha256');
  hash.update('a/b/one.txt' + String.fromCharCode(0));
  hash.update(Buffer.from('hello'));
  hash.update('two.txt' + String.fromCharCode(0));
  hash.update(Buffer.from('world'));
  const manifest = {
    schema: 1,
    kind: 'harmony-tavern-candidate',
    dshVersion: '0.1.5-rc.2',
    tavernVersion: '2.7.0',
    files: 2,
    bytes: 10,
    treeSha256: hash.digest('hex'),
    profile: { name: 'harmony-tavern', dataProfile: 'tavern-mobile', mobileCapabilities: 'harmonyos-basic' },
  };
  await writeFile(
    path.join(root, 'runtime-manifest.json'),
    JSON.stringify(manifest, null, 2) + String.fromCharCode(10),
  );
  return manifest;
}

test('runtime installer extracts a packaged runtime, verifies it, and reuses an identical release', async () => {
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), 'dsh-runtime-install-')));
  try {
    const source = path.join(root, 'source');
    const payloadDirectory = path.join(root, 'payload');
    await createRuntimeTree(source);
    const payload = await packageRuntimePayload({ source, destination: payloadDirectory, runtimeSequence: 13 });
    const result = await installer.installRuntime({
      payloadPath: path.join(payloadDirectory, 'runtime-payload.tar.gz'),
      manifestPath: path.join(payloadDirectory, 'runtime-payload.json'),
      parentDirectory: root,
    });
    assert.equal(result.reused, false);
    assert.equal(result.runtimeRoot, path.join(root, payload.runtimeDirectory));
    assert.equal(await readFile(path.join(result.runtimeRoot, 'a/b/one.txt'), 'utf8'), 'hello');
    assert.equal(await readFile(path.join(result.runtimeRoot, 'two.txt'), 'utf8'), 'world');
    assert.ok(existsSync(path.join(result.runtimeRoot, 'empty')));
    assert.ok(existsSync(path.join(result.runtimeRoot, 'runtime-manifest.json')));
    const reused = await installer.installRuntime({
      payloadPath: path.join(payloadDirectory, 'runtime-payload.tar.gz'),
      manifestPath: path.join(payloadDirectory, 'runtime-payload.json'),
      parentDirectory: root,
    });
    assert.equal(reused.reused, true);
    assert.equal(reused.runtimeRoot, result.runtimeRoot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime installer rejects a corrupted archive without publishing a runtime', async () => {
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), 'dsh-runtime-install-corrupt-')));
  try {
    const source = path.join(root, 'source');
    const payloadDirectory = path.join(root, 'payload');
    await createRuntimeTree(source);
    const payload = await packageRuntimePayload({ source, destination: payloadDirectory, runtimeSequence: 13 });
    const archivePath = path.join(payloadDirectory, 'runtime-payload.tar.gz');
    const archive = await readFile(archivePath);
    archive[archive.length - 1] ^= 1;
    await writeFile(archivePath, archive);
    await assert.rejects(
      installer.installRuntime({
        payloadPath: archivePath,
        manifestPath: path.join(payloadDirectory, 'runtime-payload.json'),
        parentDirectory: root,
      }),
      /ARCHIVE_MISMATCH/,
    );
    assert.equal(existsSync(path.join(root, payload.runtimeDirectory)), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function tarHeader(relative, size) {
  const nul = String.fromCharCode(0);
  const space = ' ';
  const header = Buffer.alloc(512);
  header.write(relative, 0, 100, 'utf8');
  header.write('0000644' + nul, 100, 8, 'ascii');
  header.write('0000000' + nul, 108, 8, 'ascii');
  header.write('0000000' + nul, 116, 8, 'ascii');
  header.write(size.toString(8).padStart(11, '0') + nul, 124, 12, 'ascii');
  header.write('00000000000' + nul, 136, 12, 'ascii');
  header.write(space.repeat(8), 148, 8, 'ascii');
  header.write('0', 156, 1, 'ascii');
  header.write('ustar' + nul, 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
  header.write(checksum.toString(8).padStart(6, '0') + nul + space, 148, 8, 'ascii');
  return header;
}

test('runtime installer rejects path traversal before writing outside the staging root', async () => {
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), 'dsh-runtime-install-traversal-')));
  try {
    const payloadDirectory = path.join(root, 'payload');
    await mkdir(payloadDirectory, { recursive: true });
    const content = Buffer.from('x');
    const archive = gzipSync(
      Buffer.concat([
        tarHeader('../escape.txt', content.length),
        content,
        Buffer.alloc(512 - content.length),
        Buffer.alloc(1024),
      ]),
    );
    const archivePath = path.join(payloadDirectory, 'runtime-payload.tar.gz');
    await writeFile(archivePath, archive);
    const payloadManifest = {
      schema: 1,
      kind: 'harmony-tavern-runtime-payload',
      runtimeSequence: 13,
      runtimeDirectory: 'dsh-tavern-runtime-v13-aaaaaaaa',
      dshVersion: '0.1.5-rc.2',
      tavernVersion: '2.7.0',
      archive: {
        name: 'runtime-payload.tar.gz',
        format: 'ustar-gzip',
        sha256: createHash('sha256').update(archive).digest('hex'),
        bytes: archive.length,
      },
      runtime: { files: 1, bytes: 1, treeSha256: '0'.repeat(64) },
      profile: { name: 'harmony-tavern', dataProfile: 'tavern-mobile', mobileCapabilities: 'harmonyos-basic' },
    };
    const manifestPath = path.join(payloadDirectory, 'runtime-payload.json');
    await writeFile(manifestPath, JSON.stringify(payloadManifest, null, 2) + String.fromCharCode(10));
    await assert.rejects(
      installer.installRuntime({ payloadPath: archivePath, manifestPath, parentDirectory: root }),
      /INVALID_TAR_PATH/,
    );
    assert.equal(existsSync(path.join(root, 'escape.txt')), false);
    assert.equal(existsSync(path.join(root, payloadManifest.runtimeDirectory)), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime selection cannot be committed without a transaction and authenticated receipt', async () => {
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), 'dsh-runtime-receipt-')));
  try {
    const hostRoot = path.join(root, 'host');
    await mkdir(hostRoot);
    assert.throws(
      () =>
        installer.commitRuntimeSelection(hostRoot, {
          runtimeDirectory: 'dsh-tavern-runtime-v13-aaaaaaaa',
          archive: { sha256: 'a'.repeat(64) },
        }),
      /INSTALL_TRANSACTION_MISSING/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('space checks and ENOSPC during extraction clean only owned staging, retaining old runtime and home', async (t) => {
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), 'dsh-runtime-space-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'),
    payloadDirectory = path.join(root, 'payload');
  await createRuntimeTree(source);
  const payload = await packageRuntimePayload({ source, destination: payloadDirectory, runtimeSequence: 14 });
  for (const directory of ['dsh-tavern-runtime-v13-aaaaaaaa', 'dsh-home-harmony-v2']) {
    await mkdir(path.join(root, directory));
    await writeFile(path.join(root, directory, 'keep'), 'unchanged');
  }
  const fs = require('node:fs'),
    statfs = fs.statfsSync,
    write = fs.writeSync;
  const options = {
    payloadPath: path.join(payloadDirectory, 'runtime-payload.tar.gz'),
    manifestPath: path.join(payloadDirectory, 'runtime-payload.json'),
    parentDirectory: root,
  };
  try {
    fs.statfsSync = () => ({ bavail: 0, bsize: 4096 });
    await assert.rejects(installer.installRuntime(options), /RUNTIME_INSTALL_SPACE_INSUFFICIENT/);
    fs.statfsSync = statfs;
    fs.writeSync = () => {
      throw Object.assign(Error('no space'), { code: 'ENOSPC' });
    };
    await assert.rejects(installer.installRuntime(options), { code: 'ENOSPC' });
  } finally {
    fs.statfsSync = statfs;
    fs.writeSync = write;
  }
  const { readdir } = await import('node:fs/promises');
  assert.ok(!(await readdir(root)).some((name) => name.startsWith('.runtime-install-')));
  assert.equal(existsSync(path.join(root, payload.runtimeDirectory)), false);
  for (const directory of ['dsh-tavern-runtime-v13-aaaaaaaa', 'dsh-home-harmony-v2'])
    assert.equal(await readFile(path.join(root, directory, 'keep'), 'utf8'), 'unchanged');
});

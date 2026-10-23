import test from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { verifyHostArtifact } from '../harmonyos/host/tools/verify-host-artifact.mjs';
const run = promisify(execFile);
const sourceRoot = fileURLToPath(new URL('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/', import.meta.url));
const makeZip = String.raw`
import os, sys, zipfile
source, destination, mode = sys.argv[1:]
prefix = 'resources/rawfile/node-runtime/'
with zipfile.ZipFile(destination, 'w', compression=zipfile.ZIP_STORED) as z:
    z.writestr('resources/rawfile/', b'')
    z.writestr(prefix, b'')
    for root, dirs, files in os.walk(source):
        for name in sorted(files):
            full = os.path.join(root, name)
            relative = os.path.relpath(full, source).replace(os.sep, '/')
            if relative == 'jitless/index.js' and mode == 'missing': continue
            with open(full, 'rb') as f: data = f.read()
            if relative == 'jitless/index.js' and mode == 'empty': data = b''
            if relative == 'jitless/index.js' and mode == 'changed': data = bytes([data[0] ^ 1]) + data[1:]
            if relative == 'jitless/index.js' and mode == 'truncated': data = data[:-1]
            if relative == 'jitless/index.js' and mode == 'short-source-matching': data = data[:5]
            method = zipfile.ZIP_DEFLATED if relative == 'jitless/index.js' and mode == 'compressed' else zipfile.ZIP_STORED
            z.writestr(prefix + relative, data, compress_type=method)
    if mode == 'extra': z.writestr(prefix + 'unexpected-bootstrap.cjs', b'// unexpected')
    if mode == 'duplicate': z.writestr(prefix + 'jitless/index.js', b'// duplicate')
    if mode == 'unsafe': z.writestr(prefix + '../outside.cjs', b'// traversal')
    # An unrelated container member must not enter the bootstrap inventory.
    unrelated = zipfile.ZipInfo('unrelated-container-member.bin')
    unrelated.compress_type = zipfile.ZIP_BZIP2
    z.writestr(unrelated, b'not part of bootstrap')
`;
async function fixture(t, mode) {
  const root = await mkdtemp(path.join(tmpdir(), 'harmony-artifact-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hap = path.join(root, 'entry.hap');
  await run('python3', ['-c', makeZip, sourceRoot, hap, mode], { timeout: 10000 });
  return hap;
}
async function inventory(directory = sourceRoot, prefix = '') {
  const entries = [];
  for (const dirent of await readdir(directory, { withFileTypes: true })) {
    const relative = prefix + dirent.name;
    if (dirent.isDirectory()) entries.push(...await inventory(path.join(directory, dirent.name), relative + '/'));
    else {
      const bytes = await readFile(path.join(directory, dirent.name));
      entries.push({ path: relative, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

test('host artifact verifies every bootstrap file recursively against source bytes and hashes', async t => {
  const hap = await fixture(t, 'normal');
  const report = await verifyHostArtifact(hap);
  assert.equal(report.status, 'passed');
  assert.equal(report.hap, hap);
  const expected = await inventory();
  assert.deepEqual(report.entries, expected);
  assert.equal(report.files, expected.length);
  assert.equal(report.bytes, expected.reduce((sum, entry) => sum + entry.bytes, 0));
  assert.ok(report.entries.some(entry => entry.path === 'jitless/index.js' && entry.bytes > 0));
});

for (const [mode, code, entry] of [
  ['empty', 'HOST_ARTIFACT_EMPTY', 'jitless/index.js'],
  ['compressed', 'HOST_ARTIFACT_NOT_STORED', 'jitless/index.js'],
  ['changed', 'HOST_ARTIFACT_HASH_MISMATCH', 'jitless/index.js'],
  ['truncated', 'HOST_ARTIFACT_LENGTH_MISMATCH', 'jitless/index.js'],
  ['missing', 'HOST_ARTIFACT_MISSING', 'jitless/index.js'],
  ['extra', 'HOST_ARTIFACT_EXTRA', 'unexpected-bootstrap.cjs'],
  ['duplicate', 'HOST_ARTIFACT_DUPLICATE', 'jitless/index.js'],
  ['unsafe', 'HOST_ARTIFACT_UNSAFE_PATH', '']
]) {
  test(`host artifact rejects ${mode} bootstrap content`, async t => {
    const hap = await fixture(t, mode);
    await assert.rejects(verifyHostArtifact(hap), error => error.code === code && error.entry === entry);
  });
}

test('host artifact fails closed for a malformed ZIP without reading unrelated paths', async t => {
  const { writeFile } = await import('node:fs/promises');
  const hap = await fixture(t, 'normal');
  await writeFile(hap, 'not a ZIP');
  await assert.rejects(verifyHostArtifact(hap), { code: 'HOST_ARTIFACT_INVALID_ZIP' });
});


test('host artifact CLI reports success and rejects an empty nested bootstrap with exit 1', async t => {
  const script = fileURLToPath(new URL('../harmonyos/host/tools/verify-host-artifact.mjs', import.meta.url));
  const good = await fixture(t, 'normal');
  const { stdout } = await run(process.execPath, [script, good], { timeout: 10000 });
  assert.equal(JSON.parse(stdout).status, 'passed');
  const bad = await fixture(t, 'empty');
  await assert.rejects(run(process.execPath, [script, bad], { timeout: 10000 }), error =>
    error.code === 1 && /HOST_ARTIFACT_EMPTY: jitless\/index\.js/.test(error.stderr));
});


for (const length of [0, 5]) {
  test(`host artifact rejects source short reads (${length} bytes) against lstat size before trusting the ZIP`, async t => {
    // Even matching short bytes in BOTH source read and HAP cannot hide a
    // positive-size dataless/short-read source behind a matching SHA-256.
    const hap = await fixture(t, length === 0 ? 'empty' : 'short-source-matching');
    const target = path.join(sourceRoot, 'jitless/index.js');
    const content = await readFile(target);
    assert.ok(content.length > length);
    const original = fs.createReadStream;
    const mocked = t.mock.method(fs, 'createReadStream', (filename, options) =>
      path.resolve(String(filename)) === target ? Readable.from([content.subarray(0, length)]) : original(filename, options));
    syncBuiltinESMExports();
    t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
    await assert.rejects(verifyHostArtifact(hap), error =>
      error.code === 'HOST_ARTIFACT_SOURCE_LENGTH_MISMATCH' && error.entry === 'jitless/index.js');
  });
}

import test from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, readFile, readdir, writeFile } from 'node:fs/promises';
import { crc32, deflateRawSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { verifyHostArtifact } from '../harmonyos/host/tools/verify-host-artifact.mjs';
const run = promisify(execFile);
const sourceRoot = fileURLToPath(
  new URL('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/', import.meta.url),
);

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '');
    const method = entry.method ?? 0;
    const payload = method === 8 ? deflateRawSync(raw) : raw;
    const checksum = crc32(raw) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(entry.externalAttr ?? 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }
  const cd = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, cd, eocd]);
}

async function collectFiles(directory = sourceRoot, rel = '') {
  const list = [];
  for (const dirent of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const next = rel + dirent.name;
    if (dirent.isDirectory()) list.push(...(await collectFiles(path.join(directory, dirent.name), next + '/')));
    else list.push(next);
  }
  return list;
}

async function fixture(t, mode) {
  const root = await mkdtemp(path.join(tmpdir(), 'harmony-artifact-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hap = path.join(root, 'entry.hap');
  const prefix = 'resources/rawfile/node-runtime/';
  const entries = [
    { name: 'resources/rawfile/', data: Buffer.alloc(0) },
    { name: prefix, data: Buffer.alloc(0) },
  ];
  for (const relative of await collectFiles()) {
    if (relative === 'jitless/index.js' && mode === 'missing') continue;
    let data = await readFile(path.join(sourceRoot, relative));
    if (relative === 'jitless/index.js' && mode === 'empty') data = Buffer.alloc(0);
    if (relative === 'jitless/index.js' && mode === 'changed')
      data = Buffer.concat([Buffer.from([data[0] ^ 1]), data.subarray(1)]);
    if (relative === 'jitless/index.js' && mode === 'truncated') data = data.subarray(0, data.length - 1);
    if (relative === 'jitless/index.js' && mode === 'short-source-matching') data = data.subarray(0, 5);
    const method = relative === 'jitless/index.js' && mode === 'compressed' ? 8 : 0;
    entries.push({ name: prefix + relative, data, method });
  }
  if (mode === 'extra') entries.push({ name: prefix + 'unexpected-bootstrap.cjs', data: Buffer.from('// unexpected') });
  if (mode === 'duplicate') entries.push({ name: prefix + 'jitless/index.js', data: Buffer.from('// duplicate') });
  if (mode === 'unsafe') entries.push({ name: prefix + '../outside.cjs', data: Buffer.from('// traversal') });
  entries.push({ name: 'unrelated-container-member.bin', data: Buffer.from('not part of bootstrap'), method: 12 });
  await writeFile(hap, buildZip(entries));
  return hap;
}

async function inventory(directory = sourceRoot, prefix = '') {
  const entries = [];
  for (const dirent of await readdir(directory, { withFileTypes: true })) {
    const relative = prefix + dirent.name;
    if (dirent.isDirectory()) entries.push(...(await inventory(path.join(directory, dirent.name), relative + '/')));
    else {
      const bytes = await readFile(path.join(directory, dirent.name));
      entries.push({ path: relative, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

test('host artifact verifies every bootstrap file recursively against source bytes and hashes', async (t) => {
  const hap = await fixture(t, 'normal');
  const report = await verifyHostArtifact(hap);
  assert.equal(report.status, 'passed');
  assert.equal(report.hap, hap);
  const expected = await inventory();
  assert.deepEqual(report.entries, expected);
  assert.equal(report.files, expected.length);
  assert.equal(
    report.bytes,
    expected.reduce((sum, entry) => sum + entry.bytes, 0),
  );
  assert.ok(report.entries.some((entry) => entry.path === 'jitless/index.js' && entry.bytes > 0));
});

for (const [mode, code, entry] of [
  ['empty', 'HOST_ARTIFACT_EMPTY', 'jitless/index.js'],
  ['compressed', 'HOST_ARTIFACT_NOT_STORED', 'jitless/index.js'],
  ['changed', 'HOST_ARTIFACT_HASH_MISMATCH', 'jitless/index.js'],
  ['truncated', 'HOST_ARTIFACT_LENGTH_MISMATCH', 'jitless/index.js'],
  ['missing', 'HOST_ARTIFACT_MISSING', 'jitless/index.js'],
  ['extra', 'HOST_ARTIFACT_EXTRA', 'unexpected-bootstrap.cjs'],
  ['duplicate', 'HOST_ARTIFACT_DUPLICATE', 'jitless/index.js'],
  ['unsafe', 'HOST_ARTIFACT_UNSAFE_PATH', ''],
]) {
  test(`host artifact rejects ${mode} bootstrap content`, async (t) => {
    const hap = await fixture(t, mode);
    await assert.rejects(verifyHostArtifact(hap), (error) => error.code === code && error.entry === entry);
  });
}

test('host artifact fails closed for a malformed ZIP without reading unrelated paths', async (t) => {
  const hap = await fixture(t, 'normal');
  await writeFile(hap, 'not a ZIP');
  await assert.rejects(verifyHostArtifact(hap), { code: 'HOST_ARTIFACT_INVALID_ZIP' });
});

test('host artifact CLI reports success and rejects an empty nested bootstrap with exit 1', async (t) => {
  const script = fileURLToPath(new URL('../harmonyos/host/tools/verify-host-artifact.mjs', import.meta.url));
  const good = await fixture(t, 'normal');
  const { stdout } = await run(process.execPath, [script, good], { timeout: 10000 });
  assert.equal(JSON.parse(stdout).status, 'passed');
  const bad = await fixture(t, 'empty');
  await assert.rejects(
    run(process.execPath, [script, bad], { timeout: 10000 }),
    (error) => error.code === 1 && /HOST_ARTIFACT_EMPTY: jitless\/index\.js/.test(error.stderr),
  );
});

for (const length of [0, 5]) {
  test(`host artifact rejects source short reads (${length} bytes) against lstat size before trusting the ZIP`, async (t) => {
    const hap = await fixture(t, length === 0 ? 'empty' : 'short-source-matching');
    const target = path.join(sourceRoot, 'jitless/index.js');
    const content = await readFile(target);
    assert.ok(content.length > length);
    const original = fs.createReadStream;
    const mocked = t.mock.method(fs, 'createReadStream', (filename, options) =>
      path.resolve(String(filename)) === target
        ? Readable.from([content.subarray(0, length)])
        : original(filename, options),
    );
    syncBuiltinESMExports();
    t.after(() => {
      mocked.mock.restore();
      syncBuiltinESMExports();
    });
    await assert.rejects(
      verifyHostArtifact(hap),
      (error) => error.code === 'HOST_ARTIFACT_SOURCE_LENGTH_MISMATCH' && error.entry === 'jitless/index.js',
    );
  });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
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
  const root = await mkdtemp(path.join(realpathSync(tmpdir()), 'dsh-runtime-payload-'));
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
  const root = await mkdtemp(path.join(realpathSync(tmpdir()), 'dsh-runtime-payload-guard-'));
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

// Decode the public archive boundary rather than invoking private tar helpers.
function tarFiles(archive) {
  const tar = gunzipSync(archive), files = new Map();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const block = tar.subarray(offset, offset + 512);
    if (block.every(byte => byte === 0)) break;
    const string = (start, length) => block.subarray(start, start + length).toString().replace(/\0.*$/s, '');
    const prefix = string(345, 155), name = string(0, 100);
    const size = parseInt(string(124, 12), 8);
    files.set(prefix ? prefix + '/' + name : name, tar.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

test('USTAR long paths preserve all segments when the final prefix is too long', async t => {
  const root = await mkdtemp(path.join(realpathSync(tmpdir()), 'payload-long-path-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  await mkdir(source);
  const relative = ['a'.repeat(90), 'b'.repeat(60), 'middle', 'leaf.txt'].join('/');
  await mkdir(path.dirname(path.join(source, relative)), { recursive: true });
  await writeFile(path.join(source, relative), 'retained');
  const manifest = { files: 1, bytes: 8, treeSha256: createHash('sha256').update(relative + '\0retained').digest('hex') };
  await writeFile(path.join(source, 'runtime-manifest.json'), JSON.stringify(manifest));
  const destination = path.join(root, 'payload');
  await packageRuntimePayload({ source, destination });
  const archive = tarFiles(await readFile(path.join(destination, 'runtime-payload.tar.gz')));
  assert.equal(archive.get(relative)?.toString(), 'retained');
  assert.equal(archive.size, 5); // three directories, file, manifest
});

test('payload records host compatibility, git revision and staged dependency lock hashes', async t => {
  const { execFileSync } = await import('node:child_process');
  const root = await mkdtemp(path.join(realpathSync(tmpdir()), 'payload-provenance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const staged = await createRuntimeTree(source);
  staged.cliRuntimeLockSha256 = 'a'.repeat(64);
  staged.tavernLockSha256 = 'b'.repeat(64);
  await writeFile(path.join(source, 'runtime-manifest.json'), JSON.stringify(staged));
  const payload = await packageRuntimePayload({ source, destination: path.join(root, 'payload') });
  assert.equal(payload.hostCompatibility, 'harmony-basic-v1');
  assert.equal(payload.sourceRevision, execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
  assert.equal(payload.cliRuntimeLockSha256, staged.cliRuntimeLockSha256);
  assert.equal(payload.tavernLockSha256, staged.tavernLockSha256);
});

test('repository refresh marker makes stale plugin or mobile code fail before packaging', async t => {
  const root = await mkdtemp(path.join(realpathSync(tmpdir()), 'payload-source-drift-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const staged = await createRuntimeTree(source);
  staged.refresh = { schema: 1, strategy: 'repository-owned-code-refresh-v1', refreshedRevision: 'test' };
  await writeFile(path.join(source, 'runtime-manifest.json'), JSON.stringify(staged));
  await assert.rejects(packageRuntimePayload({ source, destination: path.join(root, 'payload') }),
    /RUNTIME_SOURCE_DRIFT/);
  assert.equal(existsSync(path.join(root, 'payload/runtime-payload.tar.gz')), false);
});

test('daily build uses the v15 refresh source and checks the generated client before packaging', async () => {
  const { DAILY_RUNTIME_SOURCE } = await import('../harmonyos/host/tools/prepare-daily-runtime.mjs');
  const build = await readFile(new URL('../harmonyos/host/tools/build.mjs', import.meta.url), 'utf8');
  const packer = await readFile(new URL('../harmonyos/host/tools/package-runtime-payload.mjs', import.meta.url), 'utf8');
  assert.equal(DAILY_RUNTIME_SOURCE, '/private/tmp/dsh-harmony-runtime-v15');
  assert.match(build, /build-tavern-client\.mjs.*--check/);
  assert.match(build, /prepare-daily-runtime\.mjs/);
  assert.match(packer, /defaultSource = DAILY_RUNTIME_SOURCE/);
  assert.ok(packer.includes('options.runtimeSequence) ? options.runtimeSequence : 15'));
});

test('packer rejects symlink roots/ancestors, linked manifests, output traversal and secret filenames', async t => {
  const { symlink, unlink } = await import('node:fs/promises');
  const root = await mkdtemp(path.join(realpathSync(tmpdir()), 'payload-guards-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), destination = path.join(root, 'payload');
  await createRuntimeTree(source);
  await symlink(source, path.join(root, 'alias'));
  await assert.rejects(packageRuntimePayload({ source: path.join(root, 'alias'), destination }), /symlink|canonical/i);
  await assert.rejects(packageRuntimePayload({ source, destination: path.join(root, 'alias/out') }), /symlink|canonical|overlap/i);
  await assert.rejects(packageRuntimePayload({ source, destination, archiveName: '../outside' }), /name/i);
  for (const name of ['.env', '.env.production', '.npmrc', 'release.p12', 'debug.p7b', 'signing-config.json', 'profiles/user.json', 'data/session.json']) {
    const filename = path.join(source, name);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, 'not-a-real-secret');
    await assert.rejects(packageRuntimePayload({ source, destination }), /secret|private/i, name);
    await rm(filename);
  }
  await unlink(path.join(source, 'runtime-manifest.json'));
  await symlink('/not-a-manifest', path.join(source, 'runtime-manifest.json'));
  await assert.rejects(packageRuntimePayload({ source, destination }), /symlink/i);
});

test('packer bounds file counts and bytes by staged inventory before producing output', async t => {
  const root = await mkdtemp(path.join(realpathSync(tmpdir()), 'payload-limits-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), destination = path.join(root, 'payload');
  const manifest = await createRuntimeTree(source);
  await writeFile(path.join(source, 'extra'), '');
  await assert.rejects(packageRuntimePayload({ source, destination }), /inventory/i);
  assert.equal(existsSync(destination), false);
  await rm(path.join(source, 'extra'));
  await writeFile(path.join(source, 'runtime-manifest.json'), JSON.stringify({ ...manifest, bytes: 9 }));
  await assert.rejects(packageRuntimePayload({ source, destination }), /inventory/i);
  assert.equal(existsSync(destination), false);
});

test('packer accepts legitimate package keys/profile modules and streams large files with backpressure', async t => {
  const root = await mkdtemp(path.join(realpathSync(tmpdir()), 'payload-public-modules-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), destination = path.join(root, 'payload');
  const contents = new Map([
    ['node_modules/object-keys/keys.js', Buffer.from('module.exports = Object.keys;')],
    ['node_modules/profiles/profile.json', Buffer.from('{}')],
    ['z-large.bin', Buffer.alloc(2 * 1024 * 1024, 42)]
  ]);
  const hash = createHash('sha256');
  let bytes = 0;
  for (const [relative, content] of contents) {
    await mkdir(path.dirname(path.join(source, relative)), { recursive: true });
    await writeFile(path.join(source, relative), content);
    hash.update(relative + '\0').update(content);
    bytes += content.length;
  }
  await writeFile(path.join(source, 'runtime-manifest.json'), JSON.stringify({ files: 3, bytes, treeSha256: hash.digest('hex') }));
  const manifest = await packageRuntimePayload({ source, destination });
  assert.equal(manifest.runtime.bytes, bytes);
  const archive = tarFiles(await readFile(path.join(destination, 'runtime-payload.tar.gz')));
  for (const [relative, content] of contents) assert.deepEqual(archive.get(relative), content);
});

test('producer and destination pipeline failures clean temporary archives and settle without unhandled rejections', async t => {
  const { execFileSync } = await import('node:child_process');
  const root = await mkdtemp(path.join(realpathSync(tmpdir()), 'payload-pipeline-failure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), destination = path.join(root, 'payload');
  await createRuntimeTree(source);
  const packerURL = new URL('../harmonyos/host/tools/package-runtime-payload.mjs', import.meta.url).href;
  // Inject a real stream write failure at the filesystem boundary in a fresh
  // process. The strict rejection mode catches an orphaned pipeline promise.
  const script = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import assert from 'node:assert/strict';
    const original = fs.createWriteStream;
    fs.createWriteStream = (...args) => {
      const stream = original(...args);
      stream.once('pipe', () => setImmediate(() => stream.destroy(new Error('injected disk failure'))));
      return stream;
    };
    syncBuiltinESMExports();
    const { packageRuntimePayload } = await import(${JSON.stringify(packerURL)});
    await assert.rejects(packageRuntimePayload(${JSON.stringify({ source, destination })}), /injected disk failure/);
  `;
  execFileSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', script], { timeout: 10000 });
  assert.equal(existsSync(path.join(destination, 'runtime-payload.tar.gz.tmp')), false);
  assert.equal(existsSync(path.join(destination, 'runtime-payload.tar.gz')), false);
  // A USTAR-unrepresentable directory fails in the producer after pipeline startup.
  const badPath = ['q'.repeat(100), 'r'.repeat(100), 's'.repeat(100)].join('/');
  await mkdir(path.join(source, badPath), { recursive: true });
  await assert.rejects(packageRuntimePayload({ source, destination }), /too long/);
  assert.equal(existsSync(path.join(destination, 'runtime-payload.tar.gz.tmp')), false);
  assert.equal(existsSync(path.join(destination, 'runtime-payload.tar.gz')), false);
});

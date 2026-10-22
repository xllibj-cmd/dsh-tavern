import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstat, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cpp = fileURLToPath(new URL('../harmonyos/probe/entry/src/main/cpp/', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/harmonyos-native-probe.test.cpp', import.meta.url));
let buildRoot;
let binary;
let faultBinary;

function command(exe, args) {
  const result = spawnSync(exe, args, { encoding: 'utf8', timeout: 30000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${exe}: ${result.stderr}\n${result.stdout}`);
  return result.stdout;
}

before(async () => {
  buildRoot = await mkdtemp(path.join(tmpdir(), 'dsh-native-build-'));
  binary = path.join(buildRoot, 'native-probe');
  faultBinary = path.join(buildRoot, 'native-probe-faults');
  const flags = ['-std=c++17', '-Wall', '-Wextra', '-Werror', '-pthread', '-I', cpp];
  command('clang++', [...flags, fixture, path.join(cpp, 'native_probe.cpp'), '-o', binary]);
  const object = path.join(buildRoot, 'thread-shims.o');
  command('clang++', [...flags, '-Dpthread_create=ProbeTestPthreadCreate',
    '-Dpthread_join=ProbeTestPthreadJoin', '-Dmkstemp=ProbeTestMkstemp', '-Dread=ProbeTestRead',
    '-c', path.join(cpp, 'native_probe.cpp'), '-o', object]);
  command('clang++', [...flags, '-DDSH_TEST_THREAD_SHIMS', fixture, object, '-o', faultBinary]);
});

after(async () => {
  if (buildRoot) await rm(buildRoot, { recursive: true, force: true });
});

async function privateRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-native-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function probe(root, mode, executable = binary) {
  const report = JSON.parse(command(executable, [root, ...(mode ? [mode] : [])]));
  for (const name of ['nativeThread', 'nativeFile']) {
    const stage = report[name];
    assert.ok(stage, `missing ${name}`);
    assert.ok(['passed', 'failed'].includes(stage.status));
    assert.ok(Number.isInteger(stage.errorCode));
    assert.equal(typeof stage.message, 'string');
    assert.equal(stage.platformScope, 'native-host');
    assert.equal(stage.errorCode === 0, stage.status === 'passed');
  }
  return report;
}

test('real pthread handshake and private file roundtrip pass without touching caller files', async (t) => {
  const root = await privateRoot(t);
  await writeFile(path.join(root, 'keep.txt'), 'caller content');
  await writeFile(path.join(root, 'dsh-native-probe-XXXXXX'), 'not ours');
  for (let i = 0; i < 3; i++) {
    const report = probe(root);
    assert.equal(report.nativeThread.status, 'passed');
    assert.equal(report.nativeFile.status, 'passed');
  }
  assert.deepEqual((await readdir(root)).sort(), ['dsh-native-probe-XXXXXX', 'keep.txt']);
  assert.equal(await readFile(path.join(root, 'keep.txt'), 'utf8'), 'caller content');
  assert.equal(await readFile(path.join(root, 'dsh-native-probe-XXXXXX'), 'utf8'), 'not ours');
});

test('empty, nonexistent and nondirectory roots fail the file stage, not the thread stage', async (t) => {
  const root = await privateRoot(t);
  const file = path.join(root, 'keep.txt');
  await writeFile(file, 'keep');
  for (const value of ['', path.join(root, 'missing'), file]) {
    const report = probe(value);
    assert.equal(report.nativeThread.status, 'passed');
    assert.equal(report.nativeFile.status, 'failed');
    assert.match(report.nativeFile.message, /root/);
  }
  assert.deepEqual(await readdir(root), ['keep.txt']);
  assert.equal(await readFile(file, 'utf8'), 'keep');
});

test('JSON escapes quotes, backslashes and control characters in root diagnostics', async (t) => {
  const root = await privateRoot(t);
  const unusual = path.join(root, 'quote" slash\\ newline\n tab\t cr\r back\b form\f low\x01 中文');
  const report = probe(unusual);
  assert.equal(report.nativeFile.status, 'failed');
  assert.ok(report.nativeFile.message.includes(unusual));
  await mkdir(unusual);
  assert.equal(probe(unusual).nativeFile.status, 'passed');
  assert.deepEqual(await readdir(unusual), []);
});

test('embedded NUL root is rejected instead of silently using its prefix', async (t) => {
  const root = await privateRoot(t);
  const report = probe(root, 'nul-root');
  assert.equal(report.nativeFile.status, 'failed');
  assert.deepEqual(await readdir(root), []);
});

for (const [mode, error, operation] of [
  ['create-error', 'create', 'pthread_create'], ['join-error', 'join', 'pthread_join'],
]) {
  test(`${operation} preserves its raw return code and strerror, ignoring errno`, async (t) => {
    const root = await privateRoot(t);
    const codes = JSON.parse(command(faultBinary, [root, 'error-codes']));
    const report = probe(root, mode, faultBinary);
    assert.equal(report.nativeThread.status, 'failed');
    assert.equal(report.nativeThread.errorCode, codes[error]);
    assert.ok(report.nativeThread.message.includes(codes[`${error}Message`]));
    assert.ok(report.nativeThread.message.includes(operation));
    assert.equal(report.nativeFile.status, 'passed');
    assert.deepEqual(await readdir(root), []);
  });
}

for (const mode of ['replace-file', 'replace-file-symlink']) {
  test(`${mode}: cleanup preserves a caller replacement of the mkstemp name`, async (t) => {
    const root = await privateRoot(t);
    const report = probe(root, mode, faultBinary);
    const files = await readdir(root);
    const original = files.find(name => name.endsWith('.original'));
    assert.ok(original, 'fixture retained the original inode');
    const replacement = path.join(root, original.slice(0, -'.original'.length));
    assert.equal(await readFile(replacement, 'utf8'), 'caller replacement: preserve me');
    assert.equal((await lstat(replacement)).isSymbolicLink(), mode.endsWith('symlink'));
    assert.equal(await readFile(path.join(root, original), 'utf8'), 'DSH native probe file roundtrip v1\n');
    assert.equal(report.nativeFile.status, 'failed');
    assert.match(report.nativeFile.message, /identity/);
    assert.equal(report.nativeThread.status, 'passed');
  });
}

for (const mode of ['replace-root', 'replace-root-symlink']) {
  test(`${mode}: cleanup stays anchored to the opened directory, not its replacement`, async (t) => {
    const root = await privateRoot(t);
    t.after(() => rm(root + '.original', { recursive: true, force: true }));
    t.after(() => rm(root + '.outside', { recursive: true, force: true }));
    const report = probe(root, mode, faultBinary);
    const callerRoot = mode.endsWith('symlink') ? root + '.outside' : root;
    const callerFiles = await readdir(callerRoot);
    assert.equal(callerFiles.length, 1);
    assert.equal(await readFile(path.join(callerRoot, callerFiles[0]), 'utf8'), 'caller replacement: preserve me');
    assert.deepEqual(await readdir(root + '.original'), [], 'own file removed through the stable directory fd');
    assert.equal(report.nativeFile.status, 'failed');
    assert.match(report.nativeFile.message, /root.*identity/);
    assert.equal(report.nativeThread.status, 'passed');
  });
}

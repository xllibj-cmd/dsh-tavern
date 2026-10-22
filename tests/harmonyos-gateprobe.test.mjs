import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const project = new URL('../harmonyos/gateprobe/', import.meta.url);
const read = file => require('node:fs').readFileSync(new URL(file, project), 'utf8');

test('gate project stays isolated and declares the P1 runtime permissions', () => {
  assert.equal(JSON.parse(read('AppScope/app.json5')).app.bundleName,
    'io.github.flizzywine.dshtavern.gateprobe');
  const module = JSON.parse(read('entry/src/main/module.json5'));
  assert.deepEqual(module.module.requestPermissions.map(item => item.name),
    ['ohos.permission.INTERNET', 'ohos.permission.KEEP_BACKGROUND_RUNNING']);
  assert.deepEqual(module.module.abilities[0].backgroundModes, ['dataTransfer']);
  assert.match(read('entry/src/main/cpp/CMakeLists.txt'), /add_library\(dsh_gate_child SHARED gate_child\.cpp\)/);
  assert.match(read('entry/src/main/cpp/CMakeLists.txt'), /add_library\(dsh_probe SHARED napi_init\.cpp native_probe\.cpp node_embed\.cpp gate_probe\.cpp\)/);
  assert.match(read('entry/src/main/cpp/CMakeLists.txt'), /libchild_process\.so/);
});

test('native child gate uses Start API, named FD, frame protocol, and no Node in child', () => {
  const parent = read('entry/src/main/cpp/gate_probe.cpp');
  const child = read('entry/src/main/cpp/gate_child.cpp');
  assert.match(parent, /OH_Ability_IsNativeChildProcessSupported/);
  assert.match(parent, /OH_Ability_StartNativeChildProcessWithConfigs/);
  assert.match(parent, /NCP_ISOLATION_MODE_NORMAL/);
  assert.match(parent, /socketpair\(AF_UNIX, SOCK_STREAM/);
  assert.match(parent, /WriteFrame/);
  assert.match(parent, /ReadFrame/);
  assert.match(child, /GateChildMain\(NativeChildProcess_Args args\)/);
  assert.match(child, /gatePipe/);
  assert.doesNotMatch(child, /node\.h|napi_module_register|InitializeOncePerProcess/);
});

test('background gate is UIAbility-scoped, brief, observable, and always cleaned up', () => {
  const page = read('entry/src/main/ets/pages/Index.ets');
  assert.match(page, /operationType: wantAgent\.OperationType\.START_ABILITY/);
  assert.match(page, /wantAgentFlags: \[wantAgent\.WantAgentFlags\.UPDATE_PRESENT_FLAG\]/);
  assert.match(page, /backgroundTaskManager\.startBackgroundRunning/);
  assert.match(page, /backgroundTaskManager\.BackgroundMode\.DATA_TRANSFER/);
  assert.match(page, /backgroundTaskManager\.BackgroundTaskMode\.MODE_DATA_TRANSFER/);
  assert.match(page, /getAllContinuousTasks/);
  assert.match(page, /stopBackgroundRunning/);
  assert.match(page, /setTimeout\(resolve, 5000\)/);
  assert.match(page, /finally\s*\{/);
  assert.doesNotMatch(page, /AUDIO_PLAYBACK|TASK_KEEPING|SPECIAL_SCENARIO|KEEP_BACKGROUND_RUNNING_SYSTEM/);
});

test('HTTPS gate reports real chunks and explicitly cancels the body', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-gate-https-'));
  const statusPath = path.join(root, 'gate-status.json');
  const https = require('node:https');
  const { EventEmitter } = require('node:events');
  const originalGet = https.get;
  const chunks = [Buffer.alloc(600 * 1024, 7), Buffer.alloc(600 * 1024, 9)];
  let cancelled = false;
  https.get = (url, callback) => {
    const response = new EventEmitter();
    response.statusCode = 200;
    response.resume = () => {};
    response.destroy = () => { cancelled = true; };
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.destroy = () => {};
    process.nextTick(() => {
      callback(response);
      for (const chunk of chunks) response.emit('data', chunk);
      response.destroy();
    });
    return request;
  };
  try {
    const { startProbe } = require(fileURLToPath(new URL(
      'entry/src/main/resources/rawfile/node-runtime/probe-server.cjs', project)));
    const probe = await startProbe({ root, statusPath });
    assert.equal(probe.root, root);
    const report = JSON.parse(await readFile(statusPath, 'utf8'));
    assert.equal(report.https.status, 'passed');
    assert.equal(report.https.transport, 'node:https');
    assert.equal(report.https.bytes, 1200 * 1024);
    assert.equal(report.https.chunks, 2);
    assert.ok(Number.isSafeInteger(report.https.firstChunkMs) && report.https.firstChunkMs >= 0);
    assert.match(report.https.sha256Prefix, /^[a-f0-9]{32}$/);
    assert.equal(report.https.cancelled, true);
    assert.equal(cancelled, true);
  } finally {
    https.get = originalGet;
    await rm(root, { recursive: true, force: true });
  }
});

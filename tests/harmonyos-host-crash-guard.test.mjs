// 鸿蒙宿主崩溃兜底：真机上看不到 stdout/stderr，此前任何未捕获异常都让应用无痕迹消失（v82「点登录即闪退」即实例）。
// 需要 staged 运行时树（output/harmonyos-toolchain/dsh-tavern-v36-runtime-device），缺失时跳过。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const fixture = path.join(repoRoot, 'tests', 'fixtures', 'harmonyos-host-crash-guard-child.cjs');
const runtimeRoot = path.join(repoRoot, 'output', 'harmonyos-toolchain', 'dsh-tavern-v36-runtime-device');
const needsStagedRuntime = existsSync(path.join(runtimeRoot, 'runtime-manifest.json'));
const skipReason = needsStagedRuntime ? false : '需要 staged 运行时树';
const run = promisify(execFile);

async function bootScenario(t, scenario, crashPolicy = '') {
  const filesRoot = mkdtempSync(path.join(tmpdir(), 'dsh-crash-guard-'));
  t.after(() => rmSync(filesRoot, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    TEST_REPO: repoRoot,
    TEST_FILES_ROOT: filesRoot,
    TEST_RUNTIME_ROOT: runtimeRoot,
    TEST_SCENARIO: scenario,
    TEST_CRASH_POLICY: crashPolicy,
  };
  let exitCode = 0;
  let stdout = '';
  let stderr = '';
  try {
    ({ stdout, stderr } = await run(process.execPath, ['--jitless', '--expose-internals', fixture], {
      env,
      timeout: 120000,
    }));
  } catch (error) {
    exitCode = error.code;
    stdout = error.stdout || '';
    stderr = error.stderr || '';
  }
  const hostRoot = path.join(filesRoot, 'host-' + scenario);
  const crashLogPath = path.join(hostRoot, 'node-crash.log');
  const statusPath = path.join(hostRoot, 'node-status.json');
  return {
    exitCode,
    stdout,
    stderr,
    crashLog: existsSync(crashLogPath) ? readFileSync(crashLogPath, 'utf8') : '',
    status: existsSync(statusPath) ? JSON.parse(readFileSync(statusPath, 'utf8')) : null,
  };
}

test('宿主未处理 rejection 只记录到 node-crash.log，进程不退出', { skip: skipReason }, async (t) => {
  const r = await bootScenario(t, 'rejection');
  assert.equal(r.exitCode, 0);
  assert.match(r.stdout, /"stillAlive":true/);
  assert.match(r.crashLog, /"kind":"unhandledRejection"/);
  assert.match(r.crashLog, /probe-rejection/);
  assert.notEqual(r.status.stage, 'crashed');
  assert.equal(r.status.crash, undefined);
});

test('宿主未捕获异常记录到 node-crash.log、node-status.json 标为 crashed，然后退出', {
  skip: skipReason,
}, async (t) => {
  const r = await bootScenario(t, 'uncaught');
  assert.equal(r.exitCode, 1);
  assert.match(r.crashLog, /"kind":"uncaughtException"/);
  assert.match(r.crashLog, /probe-uncaught/);
  assert.equal(r.status.stage, 'crashed');
  assert.equal(r.status.crash.kind, 'uncaughtException');
  assert.match(r.status.crash.message, /probe-uncaught/);
});

test('DSH_HARMONY_CRASH_POLICY=continue 时未捕获异常只记录，宿主继续运行', { skip: skipReason }, async (t) => {
  const r = await bootScenario(t, 'uncaught', 'continue');
  assert.equal(r.exitCode, 0);
  assert.match(r.stdout, /"stillAlive":true/);
  assert.match(r.crashLog, /"kind":"uncaughtException"/);
  assert.notEqual(r.status.stage, 'crashed');
});

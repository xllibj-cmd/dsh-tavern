'use strict';
// 在 node --jitless 下启动真实鸿蒙宿主，验证崩溃兜底（boot-server.cjs 的 installCrashGuard）：
// 未处理 rejection 只记录不退出；未捕获异常默认记录后退出并把 node-status.json 标为 crashed；
// DSH_HARMONY_CRASH_POLICY=continue 时记录后继续运行。存活时最后一行输出 JSON 报告。
const fs = require('node:fs');
const path = require('node:path');

const repo = process.env.TEST_REPO;
const filesRoot = process.env.TEST_FILES_ROOT;
const runtimeRoot = process.env.TEST_RUNTIME_ROOT;
const scenario = process.env.TEST_SCENARIO || 'rejection';
const crashPolicy = process.env.TEST_CRASH_POLICY || '';
for (const key of Object.keys(process.env)) {
  if (key !== 'UV_USE_IO_URING') delete process.env[key];
}
if (crashPolicy) process.env.DSH_HARMONY_CRASH_POLICY = crashPolicy;
process.chdir('/');

const boot = require(
  path.join(
    repo,
    'harmonyos',
    'host',
    'entry',
    'src',
    'main',
    'resources',
    'rawfile',
    'node-runtime',
    'boot-server.cjs',
  ),
);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  const hostRoot = path.join(filesRoot, 'host-' + scenario);
  fs.mkdirSync(hostRoot, { recursive: true });
  fs.writeFileSync(
    path.join(hostRoot, 'launch.json'),
    JSON.stringify({ deviceType: 'phone', coldStartId: 'crash-guard-' + scenario }),
  );
  const statusPath = path.join(hostRoot, 'node-status.json');
  const { stop } = await boot.startHost({ root: hostRoot, statusPath, runtimeRoot, port: 9237, deviceType: 'phone' });
  await sleep(1500);
  if (scenario === 'rejection') {
    Promise.reject(new Error('probe-rejection'));
    await sleep(2500);
  } else {
    setTimeout(() => {
      throw new Error('probe-uncaught');
    }, 100);
    await sleep(3000);
  }
  await stop();
  process.stdout.write(JSON.stringify({ scenario, stillAlive: true }) + '\n');
})().catch((error) => {
  process.stderr.write('[crash-guard] FATAL ' + String((error && error.stack) || error) + '\n');
  process.exitCode = 1;
});

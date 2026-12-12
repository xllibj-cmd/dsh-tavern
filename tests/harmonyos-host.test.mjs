import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const project = new URL('../harmonyos/host/', import.meta.url);
const read = file => import('node:fs').then(fs => fs.readFileSync(new URL(file, project), 'utf8'));

test('host project stays isolated and keeps only the embedded Node bridge', async () => {
  assert.equal(JSON.parse(await read('AppScope/app.json5')).app.bundleName,
    'io.github.flizzywine.dshtavern.host');
  const module = JSON.parse(await read('entry/src/main/module.json5'));
  assert.deepEqual(module.module.deviceTypes, ['phone', 'tablet', '2in1']);
  assert.deepEqual(module.module.abilities[0].supportWindowMode, ['fullscreen', 'split', 'floating']);
  assert.equal(module.module.abilities[0].minWindowWidth, 420);
  assert.equal(module.module.abilities[0].minWindowHeight, 560);
  assert.equal(module.module.abilities[0].orientation, 'unspecified');
  assert.ok(module.module.requestPermissions.some(item => item.name === 'ohos.permission.INTERNET'));
  const ability = await read('entry/src/main/ets/entryability/EntryAbility.ets');
  assert.match(ability, /setPreferredOrientation\(window\.Orientation\.AUTO_ROTATION_RESTRICTED\)/);
  const cmake = await read('entry/src/main/cpp/CMakeLists.txt');
  assert.doesNotMatch(cmake, /dsh_gate_child|gate_probe|gate_child|libchild_process/);
  assert.match(cmake, /add_library\(dsh_probe SHARED napi_init\.cpp native_probe\.cpp node_embed\.cpp\)/);
  const napi = await read('entry/src/main/cpp/napi_init.cpp');
  assert.doesNotMatch(napi, /ChildProbe|RunChildProcessProbe/);
});

test('boot server uses the public app-boot API and a deterministic phone profile', async () => {
  const source = await read('entry/src/main/resources/rawfile/node-runtime/boot-server.cjs');
  assert.match(source, /ADAPTED_DSH_VERSION = '0\.1\.5-rc\.2'/);
  assert.match(source, /PROFILE_TEMPLATES\.web\.bundles/);
  assert.match(source, /appBoot\.boot\(/);
  assert.match(source, /loadProfileDirectory\(/);
  assert.match(source, /healProfilesModuleFallback\(/);
  assert.match(source, /'--host', '127\.0\.0\.1', '--port', String\(resolveHostWebPort\(root\)\), '--no-open'/);
  assert.match(source, /PLATFORM_PATCHES/);
  for (const id of ['subprocess', 'sandbox', 'bash-sandbox', 'pwsh-sandbox', 'permission', 'open-in-app', 'directory-picker']) {
    assert.match(source, new RegExp("id: '" + id + "'"));
  }
  assert.match(source, /printUrl: false/);
  assert.doesNotMatch(source, /runProfile\(|profile-boot-|installModuleTrace|installUndiciStub|WASM_STUB/);
  assert.doesNotMatch(source, /process\.env\.HOME\s*=/);
  assert.doesNotMatch(source, /require\('node:child_process'\)|spawn\(/);
  assert.match(source, /runtime-installer\.cjs/);
  assert.match(source, /resolveRuntime\(/);
  assert.match(source, /commitRuntimeSelection\(/);
  assert.match(source, /markRuntimeInstallFailed\(/);
  assert.match(source, /\[a-f0-9\]\{8,16\}/);
});

test('boot server installs audited filesystem compatibility fallbacks', async () => {
  const source = await read('entry/src/main/resources/rawfile/node-runtime/boot-server.cjs');
  assert.match(source, /installNoSymlinkFallback/);
  assert.match(source, /installNoHardLinkFallback/);
  assert.match(source, /EACCES/);
  assert.match(source, /COPYFILE_EXCL/);
  assert.match(source, /recursive: true/);
});

test('boot server proves authenticated readiness without leaking the token in output', async () => {
  const source = await read('entry/src/main/resources/rawfile/node-runtime/boot-server.cjs');
  assert.match(source, /verifyAuthenticatedEntry/);
  assert.match(source, /redirect: 'manual'/);
  assert.match(source, /AUTH_COOKIE_MISSING/);
  assert.match(source, /token=<redacted>/);
  assert.match(source, /tokenLength/);
  assert.doesNotMatch(source, /console\.(log|error)\([^\n]*entryUrl/);
});

test('ArkTS page extracts the compat layer, redacts tokens, and fences ArkWeb', async () => {
  const page = await read('entry/src/main/ets/pages/Index.ets');
  assert.match(page, /node-runtime\/boot-server\.cjs/);
  for (const name of ['index.js', 'http-lazy-undici.js', 'fetch-shim.js', 'selfcheck.js']) {
    assert.match(page, new RegExp('node-runtime\/jitless\/' + name.replace(/[.]/g, '\\.')));
  }
  assert.match(page, /token=<redacted>/);
  assert.match(page, /RenderMode\.SYNC_RENDER/);
  assert.match(page, /fileAccess\(false\)/);
  assert.match(page, /enableAutoFill\(false\)/);
  assert.match(page, /url\.startsWith\(this\.entryOrigin \+ '\/'\)/);
  assert.match(page, /runtime-payload\/runtime-payload\.json/);
  assert.match(page, /runtime-payload\/runtime-payload\.tar\.gz/);
  assert.match(page, /prepareRuntimePayload/);
  assert.match(page, /fs\.renameSync\(temporary, destination\)/);
  assert.match(page, /runtimePayloadManifest:/);
});

test('runtime installer is self-contained and rejects dynamic execution', async () => {
  const source = await read('entry/src/main/resources/rawfile/node-runtime/runtime-installer.cjs');
  assert.match(source, /createGunzip\(/);
  assert.match(source, /INVALID_TAR_PATH/);
  assert.match(source, /DUPLICATE_TAR_ENTRY/);
  assert.match(source, /TRUNCATED_TAR_ARCHIVE/);
  assert.match(source, /RUNTIME_INSTALL_SPACE_INSUFFICIENT/);
  assert.doesNotMatch(source, /require\('node:child_process'\)|spawn\(|execFile\(/);
  assert.doesNotMatch(source, /token|cookie|authorization/i);
});

test('embedded Node remains jitless and reports the final node status', async () => {
  const embed = await read('entry/src/main/cpp/node_embed.cpp');
  assert.match(embed, /\{"node", "--jitless", "--expose-internals", script\}/);
  assert.match(embed, /mod\.startHost\(/);
  assert.match(embed, /const std::string nodeStatus = ReadBounded\(state\.statusPath\);/);
  assert.doesNotMatch(embed, /DSH_HOST_PORT|startProbe\(|DSH_PROBE_ROOT/);
});

test('boot server starts the pinned DSH web profile end to end', { skip: !existsSync('output/harmonyos-toolchain/dsh-runtime/runtime-manifest.json') }, async () => {
  const boot = fileURLToPath(new URL('entry/src/main/resources/rawfile/node-runtime/boot-server.cjs', project));
  const runtime = (process.env.HARMONY_TEST_RUNTIME || join(process.cwd(), 'output/harmonyos-toolchain/dsh-runtime'));
  const { stdout, stderr } = await execFileAsync(process.execPath, ['--expose-internals', boot, '--self'], {
    cwd: process.cwd(),
    env: { ...process.env, DSH_HOST_RUNTIME: runtime, DSH_HOST_MODE: 'web' },
    timeout: 30000,
    maxBuffer: 1024 * 1024
  });
  assert.ok(stdout.includes('BOOT_PASSED http://127.0.0.1:'));
  assert.ok(stdout.includes('?token=<redacted>'));
  assert.doesNotMatch(stdout + stderr, /token=[A-Za-z0-9_-]{20,}/);
});


test('phone runtime hook boots DSH without symlinks and preserves restartable data', { skip: !existsSync('output/harmonyos-toolchain/dsh-runtime-device/runtime-manifest.json') }, async () => {
  const boot = fileURLToPath(new URL('entry/src/main/resources/rawfile/node-runtime/boot-server.cjs', project));
  const runtime = (process.env.HARMONY_TEST_RUNTIME || join(process.cwd(), 'output/harmonyos-toolchain/dsh-runtime-device'));
  const { stdout, stderr } = await execFileAsync(process.execPath, ['--jitless', '--expose-internals', '-e', `
    const fs = require('node:fs');
    const path = require('node:path');
    const parent = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'dsh-no-links-'));
    for (const name of ['symlinkSync', 'symlink', 'linkSync', 'link']) fs[name] = () => { throw new Error('NO_OS_LINKS'); };
    for (const name of ['symlink', 'link']) fs.promises[name] = () => { throw new Error('NO_OS_LINKS'); };
    const { startHost } = require(${JSON.stringify(boot)});
    (async () => {
      for (let index = 0; index < 2; index++) {
        const root = path.join(parent, 'run-' + index);
        const statusPath = path.join(root, 'node-status.json');
        const host = await startHost({ root, statusPath, runtimeRoot: ${JSON.stringify(runtime)}, mode: 'web', moduleResolution: 'runtime-hook' });
        const report = JSON.parse(fs.readFileSync(statusPath));
        if (report.status !== 'passed' || report.clientGraph.entries < 1 || report.authentication.bootstrapAssets < 1 || report.authentication.remoteReady !== true || report.authentication.sessionListRpc !== true || report.moduleResolution !== 'scoped-runtime-hook') throw new Error('NOT_READY');
        if (fs.existsSync(path.join(report.homeRoot, 'profiles/node_modules'))) throw new Error('COPIED_MODULES');
        const marker = path.join(report.homeRoot, 'restart-marker');
        if (index === 0) fs.writeFileSync(marker, 'keep');
        else if (fs.readFileSync(marker, 'utf8') !== 'keep') throw new Error('DATA_LOST');
        await host.close(0);
      }
      console.log('PHONE_HOOK_RESTART_PASSED');
      fs.rmSync(parent, { recursive: true, force: true });
      process.exit(0);
    })().catch(error => { console.error(error.stack); process.exit(1); });
  `], { timeout: 45000, maxBuffer: 1024 * 1024 });
  assert.match(stdout, /PHONE_HOOK_RESTART_PASSED/);
  assert.doesNotMatch(stdout + stderr, /token=[A-Za-z0-9_-]{20,}/);
});

test('phone host rejects a 200 HTML shell with an empty client graph', { skip: !existsSync('output/harmonyos-toolchain/dsh-runtime-device/runtime-manifest.json') }, async () => {
  const boot = fileURLToPath(new URL('entry/src/main/resources/rawfile/node-runtime/boot-server.cjs', project));
  const runtime = (process.env.HARMONY_TEST_RUNTIME || join(process.cwd(), 'output/harmonyos-toolchain/dsh-runtime-device'));
  const { stdout } = await execFileAsync(process.execPath, ['--jitless', '-e', `
    const fs = require('node:fs');
    const path = require('node:path');
    const parent = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'dsh-empty-graph-'));
    const root = path.join(parent, 'run');
    const { startHost } = require(${JSON.stringify(boot)});
    startHost({ root, statusPath: path.join(root, 'node-status.json'), runtimeRoot: ${JSON.stringify(runtime)}, mode: 'web', moduleResolution: 'runtime-hook' })
      .then(() => { console.error('FALSE_READY'); process.exit(1); })
      .catch(error => {
        const report = JSON.parse(fs.readFileSync(path.join(root, 'node-status.json')));
        if (error.message !== 'CLIENT_GRAPH_EMPTY' || report.status !== 'failed') process.exit(1);
        console.log('EMPTY_GRAPH_REJECTED');
        fs.rmSync(parent, { recursive: true, force: true });
        process.exit(0);
      });
  `], { timeout: 20000, maxBuffer: 1024 * 1024 });
  assert.match(stdout, /EMPTY_GRAPH_REJECTED/);
});

test('ArkTS reports a stopped embedded host instead of leaving stale polling state', async () => {
  const page = await read('entry/src/main/ets/pages/Index.ets');
  assert.match(page, /status\.state === 'stopped'/);
  assert.match(page, /请重新打开应用/);
  assert.doesNotMatch(page, /AppStorage\.delete\([^\n]*harmonyHostRoot/);
});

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
  assert.deepEqual(module.module.deviceTypes, ['phone']);
  assert.ok(module.module.requestPermissions.some(item => item.name === 'ohos.permission.INTERNET'));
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
  assert.match(source, /'--host', '127\.0\.0\.1', '--port', '0', '--no-open'/);
  assert.match(source, /PLATFORM_PATCHES/);
  for (const id of ['subprocess', 'sandbox', 'bash-sandbox', 'pwsh-sandbox', 'permission', 'open-in-app', 'directory-picker']) {
    assert.match(source, new RegExp("id: '" + id + "'"));
  }
  assert.match(source, /printUrl: false/);
  assert.doesNotMatch(source, /runProfile\(|profile-boot-|installModuleTrace|installUndiciStub|WASM_STUB/);
  assert.doesNotMatch(source, /process\.env\.HOME\s*=/);
  assert.doesNotMatch(source, /require\('node:child_process'\)|spawn\(/);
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
  assert.match(page, /url\.startsWith\(this\.entryOrigin\)/);
});

test('embedded Node remains jitless and reports the final node status', async () => {
  const embed = await read('entry/src/main/cpp/node_embed.cpp');
  assert.match(embed, /\{"node", "--jitless", script\}/);
  assert.match(embed, /mod\.startHost\(/);
  assert.match(embed, /const std::string nodeStatus = ReadBounded\(state\.statusPath\);/);
  assert.doesNotMatch(embed, /DSH_HOST_PORT|startProbe\(|DSH_PROBE_ROOT/);
});

test('boot server starts the pinned DSH web profile end to end', { skip: !existsSync('output/harmonyos-toolchain/dsh-runtime/runtime-manifest.json') }, async () => {
  const boot = fileURLToPath(new URL('entry/src/main/resources/rawfile/node-runtime/boot-server.cjs', project));
  const runtime = join(process.cwd(), 'output/harmonyos-toolchain/dsh-runtime');
  const { stdout, stderr } = await execFileAsync(process.execPath, [boot, '--self'], {
    cwd: process.cwd(),
    env: { ...process.env, DSH_HOST_RUNTIME: runtime },
    timeout: 30000,
    maxBuffer: 1024 * 1024
  });
  assert.ok(stdout.includes('BOOT_PASSED http://127.0.0.1:'));
  assert.ok(stdout.includes('?token=<redacted>'));
  assert.doesNotMatch(stdout + stderr, /token=[A-Za-z0-9_-]{20,}/);
});

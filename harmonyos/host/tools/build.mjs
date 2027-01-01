import { access, copyFile } from 'node:fs/promises';
import { constants, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const project = fileURLToPath(new URL('../', import.meta.url));
// DevEco writes signing passwords/profile paths here. Keep it local and never overwrite it.
try {
  await copyFile(
    path.join(project, 'build-profile.template.json5'),
    path.join(project, 'build-profile.json5'),
    constants.COPYFILE_EXCL,
  );
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
async function resolveToolchain() {
  const candidates = [
    process.env.DEVECO_STUDIO_HOME,
    process.env.HMOS_CLT_HOME,
    '/data/service/hnp/hmos-clt.org/hmos-clt_1.0.0',
    path.join(os.homedir(), 'Applications/HarmonyOS/DevEco-Studio.app'),
    '/Applications/DevEco-Studio.app',
    path.join(os.homedir(), 'Applications/DevEco-Studio.app'),
    '/opt/deveco-studio',
    'C:\\Program Files\\Huawei\\DevEco Studio',
  ].filter(Boolean);
  for (const base of candidates) {
    for (const layout of [
      {
        root: path.join(base, 'Contents'),
        node: 'tools/node/bin/node',
        ohpm: 'tools/ohpm/bin/pm-cli.js',
        hvigor: 'tools/hvigor/bin/hvigorw.js',
        sdk: 'sdk',
        java: 'jbr/Contents/Home',
      },
      {
        root: base,
        node: process.platform === 'win32' ? 'node/node.exe' : 'node/bin/node',
        ohpm: 'ohpm/bin/pm-cli.js',
        hvigor: 'hvigor/bin/hvigorw.js',
        sdk: 'sdk',
        java: 'jbr',
      },
      {
        root: base,
        node: process.platform === 'win32' ? 'tools/node/node.exe' : 'tools/node/bin/node',
        ohpm: 'tools/ohpm/bin/pm-cli.js',
        hvigor: 'tools/hvigor/bin/hvigorw.js',
        sdk: 'sdk',
        java: 'jbr',
      },
    ]) {
      const hvigor = path.join(layout.root, layout.hvigor);
      const node = path.join(layout.root, layout.node);
      try {
        await access(hvigor);
        await access(node);
        return {
          root: layout.root,
          node,
          ohpm: path.join(layout.root, layout.ohpm),
          hvigor,
          sdk: path.join(layout.root, layout.sdk),
          java: path.join(layout.root, layout.java),
        };
      } catch {
        // This layout is unusable; try the next candidate.
      }
    }
  }
  throw new Error(
    'DEVECO_STUDIO_MISSING: set DEVECO_STUDIO_HOME or HMOS_CLT_HOME to DevEco Studio / Command Line Tools',
  );
}
const toolchain = await resolveToolchain();
const node = toolchain.node;
const env = {
  ...process.env,
  JAVA_HOME: process.env.JAVA_HOME || toolchain.java,
  DEVECO_SDK_HOME: process.env.DEVECO_SDK_HOME || toolchain.sdk,
  PATH: path.dirname(node) + path.delimiter + process.env.PATH,
};
for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'])
  delete env[name];
function run(args) {
  const result = spawnSync(node, args, { cwd: project, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
run([path.join(project, '../../bin/build-tavern-client.mjs'), '--check']);
run(['tools/prepare-runtime.mjs']);
const runtimeSource = path.resolve(project, '../../output/harmonyos-toolchain/dsh-tavern-v36-runtime-device');
const sequenceIndex = process.argv.indexOf('--runtime-sequence');
const runtimeSequence = sequenceIndex < 0 ? 86 : Number(process.argv[sequenceIndex + 1]);
if (!Number.isSafeInteger(runtimeSequence) || runtimeSequence < 30 || runtimeSequence > 100000)
  throw new Error('Invalid runtime sequence');
rmSync(path.join(project, 'entry/src/main/resources/rawfile/runtime-payload'), { recursive: true, force: true });
run(['tools/package-runtime-payload.mjs', '--source', runtimeSource, '--runtime-sequence', String(runtimeSequence)]);
const nativeLibraries = readdirSync(path.join(project, 'entry/libs/arm64-v8a'));
if (nativeLibraries.length !== 1 || nativeLibraries[0] !== 'libnode.so.137') {
  throw new Error('UNEXPECTED_NATIVE_LIBRARIES: ' + nativeLibraries.join(', '));
}
run([toolchain.ohpm, 'install']);
run([
  toolchain.hvigor,
  '--mode',
  'module',
  '-p',
  'product=default',
  '-p',
  'module=entry@default',
  'assembleHap',
  '--no-daemon',
]);
const signedHap = path.join(project, 'entry/build/default/outputs/default/entry-default-signed.hap');
const unsignedHap = path.join(project, 'entry/build/default/outputs/default/entry-default-unsigned.hap');
let hapToVerify = unsignedHap;
try {
  await access(signedHap);
  hapToVerify = signedHap;
} catch {
  // No signed HAP: verify the unsigned one.
}
run(['tools/verify-host-artifact.mjs', hapToVerify]);
run([
  'tools/verify-host-bytecode.mjs',
  hapToVerify,
  path.join(toolchain.sdk, 'default/openharmony/toolchains/ark_disasm'),
]);
console.log(
  'HAP assembly and full bootstrap content verification finished. This does NOT prove signing, installation or device runtime compatibility.',
);

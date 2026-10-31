import { access, copyFile } from 'node:fs/promises';
import { constants, readdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const project = fileURLToPath(new URL('../', import.meta.url));
// DevEco writes signing passwords/profile paths here. Keep it local and never overwrite it.
try {
  await copyFile(path.join(project, 'build-profile.template.json5'),
    path.join(project, 'build-profile.json5'), constants.COPYFILE_EXCL);
} catch (error) { if (error.code !== 'EEXIST') throw error; }
const candidates = [process.env.DEVECO_STUDIO_HOME,
  path.join(os.homedir(), 'Applications/HarmonyOS/DevEco-Studio.app'),
  '/Applications/DevEco-Studio.app', path.join(os.homedir(), 'Applications/DevEco-Studio.app')].filter(Boolean);
let studio;
for (const candidate of candidates) {
  try { await access(path.join(candidate, 'Contents/tools/hvigor/bin/hvigorw.js')); studio = candidate; break; }
  catch { /* Try the next conventional installation location. */ }
}
if (!studio) throw new Error('DEVECO_STUDIO_MISSING: set DEVECO_STUDIO_HOME to the official .app path');
const contents = path.join(studio, 'Contents');
const node = path.join(contents, 'tools/node/bin/node');
const env = { ...process.env,
  JAVA_HOME: path.join(contents, 'jbr/Contents/Home'),
  DEVECO_SDK_HOME: path.join(contents, 'sdk'),
  PATH: path.join(contents, 'tools/node/bin') + path.delimiter + process.env.PATH };
// Limit proxy bypass to these child processes; never rewrite user/global settings.
for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete env[name];
function run(args) {
  const result = spawnSync(node, args, { cwd: project, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
run([path.join(project, '../../bin/build-tavern-client.mjs'), '--check']);
run(['tools/prepare-runtime.mjs']);
run(['tools/prepare-daily-runtime.mjs']);
const sequenceIndex=process.argv.indexOf('--runtime-sequence');
const runtimeSequence=sequenceIndex<0?30:Number(process.argv[sequenceIndex+1]);
if(!Number.isSafeInteger(runtimeSequence)||runtimeSequence<30||runtimeSequence>100000)throw new Error('Invalid runtime sequence');
run(['tools/package-runtime-payload.mjs', '--runtime-sequence', String(runtimeSequence)]);
const nativeLibraries = readdirSync(path.join(project, 'entry/libs/arm64-v8a'));
if (nativeLibraries.length !== 1 || nativeLibraries[0] !== 'libnode.so.137') {
  throw new Error('UNEXPECTED_NATIVE_LIBRARIES: ' + nativeLibraries.join(', '));
}
run([path.join(contents, 'tools/ohpm/bin/pm-cli.js'), 'install']);
run([path.join(contents, 'tools/hvigor/bin/hvigorw.js'), '--mode', 'module', '-p', 'product=default',
  '-p', 'module=entry@default', 'assembleHap', '--no-daemon']);
run(['tools/verify-host-artifact.mjs', 'entry/build/default/outputs/default/entry-default-signed.hap']);
run(['tools/verify-host-bytecode.mjs', 'entry/build/default/outputs/default/entry-default-signed.hap',
  path.join(contents, 'sdk/default/openharmony/toolchains/ark_disasm')]);
console.log('HAP assembly and full bootstrap content verification finished. This does NOT prove signing, installation or device runtime compatibility.');

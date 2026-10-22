#!/usr/bin/env node
/**
 * Materialize a phone-only DSH runtime tree from the locked desktop install.
 *
 * The source is an npm ci --ignore-scripts install of config/cli-runtime. The
 * destination is deterministic, contains ordinary files only, and records the
 * DSH version, lock digest, file count, and applied shims in runtime-manifest.json.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const host = resolve(fileURLToPath(new URL('..', import.meta.url)));
const repository = resolve(host, '../..');
const source = optionValue('--source') || join(repository, 'output/harmonyos-toolchain/dsh-runtime');
const destination = optionValue('--destination') || join(repository, 'output/harmonyos-toolchain/dsh-runtime-device');
const lockFile = join(repository, 'config/cli-runtime/package-lock.json');

function optionValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? resolve(process.argv[index + 1]) : undefined;
}

if (!existsSync(join(source, 'node_modules/@deepseek-ai/dsh/package.json'))) {
  throw new Error('DSH runtime source is missing the pinned @deepseek-ai/dsh package');
}
const dshVersion = JSON.parse(readFileSync(join(source, 'node_modules/@deepseek-ai/dsh/package.json'), 'utf8')).version;
const adaptedVersion = JSON.parse(readFileSync(join(repository, 'config/dsh-compatibility.json'), 'utf8')).adaptedDshVersion;
if (dshVersion !== adaptedVersion) {
  throw new Error(`Runtime DSH ${dshVersion} does not match adapted version ${adaptedVersion}`);
}

const staging = destination + '.staging';
rmSync(staging, { recursive: true, force: true });
mkdirSync(resolve(staging, '..'), { recursive: true });
cpSync(source, staging, { recursive: true, verbatimSymlinks: false });

const nodeModules = join(staging, 'node_modules');
const prunedDirectories = [
  'node-pty',
  '@img',
  'sharp.upstream'
];
for (const entry of prunedDirectories) rmSync(join(nodeModules, entry), { recursive: true, force: true });
for (const scope of ['@koromix', '@vscode']) {
  const root = join(nodeModules, scope);
  if (!existsSync(root)) continue;
  for (const name of readdirSync(root)) {
    if (scope === '@koromix' ? name.startsWith('koffi-') : name.startsWith('ripgrep-')) {
      rmSync(join(root, name), { recursive: true, force: true });
    }
  }
  rmSync(join(nodeModules, scope), { recursive: true, force: true });
}
for (const scope of ['@deepseek-ai/node-addon-system-', 'node-addon-require-builtin-']) {
  for (const name of readdirSync(nodeModules)) {
    if (name.startsWith(scope)) rmSync(join(nodeModules, name), { recursive: true, force: true });
  }
}
for (const name of readdirSync(join(nodeModules, '@deepseek-ai'))) {
  if (name.startsWith('node-addon-system-')) {
    rmSync(join(nodeModules, '@deepseek-ai', name), { recursive: true, force: true });
  }
}
rmSync(join(nodeModules, '@deepseek-ai/dsh-win32-process'), { recursive: true, force: true });

rmSync(join(nodeModules, 'sharp'), { recursive: true, force: true });
cpSync(join(host, 'payload/shims/sharp'), join(nodeModules, 'sharp'), { recursive: true });
const flockDestination = join(nodeModules, '@deepseek-ai/node-addon-system/lib/flock.js');
if (!existsSync(flockDestination)) throw new Error('node-addon-system flock entry is missing');
writeFileSync(flockDestination, readFileSync(join(host, 'payload/shims/node-addon-system-flock.js'), 'utf8'));

const flockMarker = 'DSH_OHOS_FLOCK_STUB';
if (!readFileSync(flockDestination, 'utf8').includes(flockMarker)) throw new Error('flock shim marker missing after replacement');
const sharpManifest = JSON.parse(readFileSync(join(nodeModules, 'sharp/package.json'), 'utf8'));
if (sharpManifest.dshTavern?.shim !== 'sharp-header-only') throw new Error('sharp shim manifest missing');

let files = 0;
let bytes = 0;
const hash = createHash('sha256');
function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile()) {
      const content = readFileSync(full);
      files += 1;
      bytes += content.byteLength;
      hash.update(relative(staging, full).replaceAll('\\', '/'));
      hash.update(Buffer.from([0]));
      hash.update(content);
    }
  }
}
walk(staging);

const manifest = {
  schema: 1,
  dshVersion,
  lockSha256: createHash('sha256').update(readFileSync(lockFile)).digest('hex'),
  treeSha256: hash.digest('hex'),
  files,
  bytes,
  shims: ['sharp-header-only', 'node-addon-system-flock-single-process'],
  pruned: ['node-pty', 'platform-koffi', 'ripgrep', 'platform-node-addons', 'dsh-win32-process'],
  preparedAt: new Date().toISOString()
};
writeFileSync(join(staging, 'runtime-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
rmSync(destination, { recursive: true, force: true });
mkdirSync(resolve(destination, '..'), { recursive: true });
// renameSync would need the parent to exist and the destination absent; a move through
// a sibling keeps the published tree absent until the complete staging tree is ready.
cpSync(staging, destination, { recursive: true });
rmSync(staging, { recursive: true, force: true });
console.log(`staged DSH ${dshVersion}: ${files} files, ${bytes} bytes -> ${destination}`);
console.log(`tree sha256=${manifest.treeSha256}`);

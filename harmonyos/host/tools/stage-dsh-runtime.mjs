#!/usr/bin/env node
/**
 * Materialize a phone-only DSH runtime tree from the locked desktop install.
 *
 * The source is an npm ci --ignore-scripts install of config/cli-runtime. The
 * destination is deterministic, contains ordinary files only, and records the
 * DSH version, lock digest, file count, and applied shims in runtime-manifest.json.
 */
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const host = resolve(fileURLToPath(new URL('..', import.meta.url)));
const repository = resolve(host, '../..');
const source = optionValue('--source') || join(repository, 'output/harmonyos-toolchain/dsh-runtime');
const destination = optionValue('--destination') || join(repository, 'output/harmonyos-toolchain/dsh-runtime-device');
const lockFile = join(repository, 'config/cli-runtime/package-lock.json');
const lazyMaps = process.argv.includes('--client-modules-lazy-map');
const loopbackNetwork = process.argv.includes('--native-loopback-network');
if (loopbackNetwork && !lazyMaps) throw new Error('Native loopback patch requires an explicit lazy-map candidate');
const clientModulesPath = 'node_modules/@deepseek-ai/dsh-client-modules/lib/index.js';
const patches = [];
let clientModulesPatch;
let connectionPatch;
const connectionPath = 'node_modules/@deepseek-ai/dsh-client-connection/lib/client.js';

// Resolve symlinked existing parents even for a not-yet-created candidate path.
function canonicalPath(input) {
  if (existsSync(input)) return realpathSync(input);
  const parent = dirname(input);
  return parent === input
    ? input
    : join(canonicalPath(parent), input.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
}
function overlaps(a, b) {
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
}
if (lazyMaps) {
  const protectedRoots = [
    source,
    join(repository, 'output/harmonyos-toolchain/dsh-runtime'),
    join(repository, 'output/harmonyos-toolchain/dsh-runtime-device'),
  ].map(canonicalPath);
  const candidate = canonicalPath(destination);
  if (
    !optionValue('--destination') ||
    existsSync(destination) ||
    existsSync(destination + '.staging') ||
    protectedRoots.some((root) => overlaps(candidate, root))
  ) {
    throw new Error('Lazy maps require an explicit, new, non-overlapping candidate destination');
  }
  // Reject linked patch inputs rather than trusting cp's platform-dependent
  // dereference behavior. A copied link may still refer to the source payload.
  for (const relativePath of [clientModulesPath, ...(loopbackNetwork ? [connectionPath] : [])]) {
    let current = source;
    for (const part of relativePath.split('/')) {
      current = join(current, part);
      if (lstatSync(current).isSymbolicLink()) throw new Error('Candidate linked patch input is forbidden');
    }
  }
  const { patchClientModules } = await import(pathToFileURL(join(host, 'payload/client-modules-lazy-patch.mjs')));
  // Fail closed before creating a staging tree, not after publication.
  clientModulesPatch = patchClientModules(readFileSync(join(source, clientModulesPath), 'utf8'));
  patches.push({ path: clientModulesPath, ...clientModulesPatch.audit });
  if (loopbackNetwork) {
    const { patchLoopbackConnection } = await import(
      pathToFileURL(join(host, 'payload/loopback-connection-patch.mjs'))
    );
    connectionPatch = patchLoopbackConnection(readFileSync(join(source, connectionPath), 'utf8'));
    patches.push({ path: connectionPath, ...connectionPatch.audit });
  }
}

function optionValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? resolve(process.argv[index + 1]) : undefined;
}

if (!existsSync(join(source, 'node_modules/@deepseek-ai/dsh/package.json'))) {
  throw new Error('DSH runtime source is missing the pinned @deepseek-ai/dsh package');
}
const dshVersion = JSON.parse(readFileSync(join(source, 'node_modules/@deepseek-ai/dsh/package.json'), 'utf8')).version;
const adaptedVersion = JSON.parse(
  readFileSync(join(repository, 'config/dsh-compatibility.json'), 'utf8'),
).adaptedDshVersion;
if (dshVersion !== adaptedVersion) {
  throw new Error(`Runtime DSH ${dshVersion} does not match adapted version ${adaptedVersion}`);
}

const staging = destination + '.staging';
rmSync(staging, { recursive: true, force: true });
mkdirSync(resolve(staging, '..'), { recursive: true });
cpSync(source, staging, { recursive: true, verbatimSymlinks: false, dereference: lazyMaps });

if (clientModulesPatch) {
  const target = join(staging, clientModulesPath);
  if (!realpathSync(target).startsWith(realpathSync(staging) + sep))
    throw new Error('Candidate patch target escapes staging');
  // Check the copied bytes too; a source change during copy cannot bypass the guard.
  const copiedDigest = createHash('sha256').update(readFileSync(target)).digest('hex');
  if (copiedDigest !== clientModulesPatch.audit.beforeSha256) {
    rmSync(staging, { recursive: true, force: true });
    throw new Error('Client modules changed during staging');
  }
  writeFileSync(target, clientModulesPatch.code);
}

if (connectionPatch) {
  const target = join(staging, connectionPath);
  if (!realpathSync(target).startsWith(realpathSync(staging) + sep))
    throw new Error('Candidate patch target escapes staging');
  if (createHash('sha256').update(readFileSync(target)).digest('hex') !== connectionPatch.audit.beforeSha256) {
    rmSync(staging, { recursive: true, force: true });
    throw new Error('Client connection changed during staging');
  }
  writeFileSync(target, connectionPatch.code);
}

const nodeModules = join(staging, 'node_modules');
// Phone candidates never run CLI tools or publish development-machine links.
if (lazyMaps) rmSync(join(nodeModules, '.bin'), { recursive: true, force: true });
const prunedDirectories = ['node-pty', '@img', 'sharp.upstream'];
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
if (!readFileSync(flockDestination, 'utf8').includes(flockMarker))
  throw new Error('flock shim marker missing after replacement');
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
  ...(lazyMaps ? { patches } : {}),
  dshVersion,
  lockSha256: createHash('sha256').update(readFileSync(lockFile)).digest('hex'),
  treeSha256: hash.digest('hex'),
  files,
  bytes,
  shims: ['sharp-header-only', 'node-addon-system-flock-single-process'],
  pruned: ['node-pty', 'platform-koffi', 'ripgrep', 'platform-node-addons', 'dsh-win32-process'],
  preparedAt: new Date().toISOString(),
};
writeFileSync(join(staging, 'runtime-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
if (!lazyMaps) rmSync(destination, { recursive: true, force: true });
else if (existsSync(destination)) throw new Error('Candidate destination appeared during staging');
mkdirSync(resolve(destination, '..'), { recursive: true });
// The candidate has already passed baseline/audit validation. Never merge into
// or delete an existing candidate; a failed copy is not a deployable runtime.
if (lazyMaps) renameSync(staging, destination);
else {
  cpSync(staging, destination, { recursive: true });
  rmSync(staging, { recursive: true, force: true });
}
console.log(`staged DSH ${dshVersion}: ${files} files, ${bytes} bytes -> ${destination}`);
console.log(`tree sha256=${manifest.treeSha256}`);

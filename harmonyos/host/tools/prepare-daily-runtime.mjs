#!/usr/bin/env node
// Build-time refresh of the verified v14 payload with current repository-owned
// Tavern code. This developer tool extracts a hash-pinned archive and never runs
// on the phone; the installed bootstrap still uses its own strict USTAR reader.
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createReadStream } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../../../', import.meta.url));
export const DAILY_RUNTIME_SOURCE =
  process.env.DSH_DAILY_RUNTIME_SOURCE ||
  (process.platform === 'darwin'
    ? '/private/tmp/dsh-harmony-runtime-v15'
    : path.join(os.tmpdir(), 'dsh-harmony-runtime-v15'));
export const BASELINE_ARCHIVE_SHA256 = 'e5c6b326aedfc7a8d9e50031a976297b05fb4bcaefa1a5d3769fe907446c0dff';
export const BASELINE_TREE_SHA256 = 'f86379a1633d1a4e938d433b147af7b47d50bc15cbbf3bfbd0b960d016fff0d9';
const baselineArchive = path.join(
  repository,
  'output/harmonyos-toolchain/daily-v15/baseline-v14-runtime-payload.tar.gz',
);
const digestBytes = (value) => createHash('sha256').update(value).digest('hex');

function json(filename) {
  try {
    return JSON.parse(readFileSync(filename, 'utf8'));
  } catch (error) {
    throw new Error('Invalid runtime JSON ' + filename + ': ' + error.message);
  }
}
function writeJson(filename, value) {
  writeFileSync(filename, JSON.stringify(value, null, 2) + '\n');
}
async function sha256File(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}
function copyTree(source, destination, omitModules = false) {
  const forbidden = new Set([
    '.git',
    '.bin',
    '.pnpm',
    '.DS_Store',
    '.env',
    '.npmrc',
    '.yarnrc',
    '.yarnrc.yml',
    'coverage',
    'tests',
    'test',
  ]);
  function inspect(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (forbidden.has(entry.name) && (!omitModules || entry.name !== 'node_modules')) continue;
      const filename = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Repository source link is forbidden: ' + filename);
      if (entry.isDirectory()) inspect(filename);
    }
  }
  inspect(source);
  cpSync(source, destination, {
    recursive: true,
    filter: (filename) => {
      const relative = path.relative(source, filename).split(path.sep);
      return !relative.some(
        (name, index) => forbidden.has(name) || (omitModules && name === 'node_modules' && index < relative.length),
      );
    },
  });
}
function replaceTree(source, destination, omitModules = false) {
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(path.dirname(destination), { recursive: true });
  copyTree(source, destination, omitModules);
}
function inspectTree(root) {
  let files = 0,
    bytes = 0;
  const hash = createHash('sha256');
  function walk(directory) {
    for (const name of readdirSync(directory).sort()) {
      const full = path.join(directory, name);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) throw new Error('Refreshed runtime symlink is forbidden: ' + full);
      if (info.isDirectory()) {
        walk(full);
        continue;
      }
      if (!info.isFile()) throw new Error('Refreshed runtime special file is forbidden: ' + full);
      if (path.relative(root, full) === 'runtime-manifest.json') continue;
      const content = readFileSync(full);
      hash.update(path.relative(root, full).split(path.sep).join('/') + '\0');
      hash.update(content);
      files++;
      bytes += content.length;
    }
  }
  walk(root);
  return { files, bytes, treeSha256: hash.digest('hex') };
}
// Explicit lock transitions only. Code refresh is not permission to accept an
// arbitrary dependency tree, and never rewrites a baseline manifest in /tmp.
export const BASELINE_TAVERN_LOCK_SHA256 = 'a5666e17a6b3b3170d55ed66daafd7c504484efa53a9003611d927a9f4c99836';
const V26_TAVERN_LOCK_SHA256 = 'c3790b07ddc0e3714adb51aeb6d1bce71021470519d62187aee87c4fdc798764';
const V27_TAVERN_LOCK_SHA256 = '09e669b1cd560eba6dec96825b182fe6058885b3b21c0a028087494d9449f37b';
export function assertReviewedLockTransition(from, to) {
  if (from === to) return;
  if (![BASELINE_TAVERN_LOCK_SHA256, V26_TAVERN_LOCK_SHA256].includes(from) || to !== V27_TAVERN_LOCK_SHA256) {
    throw new Error('Tavern lock differs from the reviewed runtime inputs');
  }
}
function assertPinnedRepositoryInputs(original) {
  const cliLock = readFileSync(path.join(repository, 'config/cli-runtime/package-lock.json'));
  const tavernLock = readFileSync(path.join(repository, 'pnpm-lock.yaml'));
  const policy = json(path.join(repository, 'config/dsh-compatibility.json'));
  if (original.dshVersion !== policy.adaptedDshVersion)
    throw new Error('DSH baseline differs from compatibility policy');
  if (original.tavernVersion !== json(path.join(repository, 'package.json')).version)
    throw new Error('Tavern version differs from repository');
  if (original.cliRuntimeLockSha256 !== digestBytes(cliLock))
    throw new Error('CLI runtime lock differs from the verified baseline');
  assertReviewedLockTransition(original.tavernLockSha256, digestBytes(tavernLock));
  const mobile = readFileSync(path.join(repository, 'node_modules/dsh-web-mobile/lib/client.js'), 'utf8');
  const sidebar = readFileSync(path.join(repository, 'tavern-plugin/packages/dsh-better-sidebar/lib/index.js'), 'utf8');
  if (
    !mobile.includes('--dsh-content-font-delta') ||
    !mobile.includes('// (0, session_menu_ts_1.installSessionMenuDelete)(ctx)')
  ) {
    throw new Error('dsh-web-mobile does not contain the locked Tavern patch');
  }
  if (!sidebar.includes('function threadBoundaryEvents(') || !sidebar.includes('handle.header?.seedLength')) {
    throw new Error('Vendored sidebar does not contain the locked Tavern patch');
  }
}
export function refreshRuntimeTree({ root, repository: checkout = repository }) {
  const original = json(path.join(root, 'runtime-manifest.json'));
  assertPinnedRepositoryInputs(original);
  const aggregate = path.join(root, 'node_modules/dsh-profile-tavern');
  const plugin = path.join(aggregate, 'tavern-plugin');
  rmSync(path.join(plugin, 'lib'), { recursive: true, force: true });
  copyTree(path.join(checkout, 'tavern-plugin/lib'), path.join(plugin, 'lib'));
  for (const name of [
    'prompts',
    'dsh-tavern-remote',
    'dsh-better-sidebar',
    'dsh-dream-skin',
    'dsh-image-gen',
    'dsh-tavern-card-memory',
  ]) {
    const source =
      name === 'prompts'
        ? path.join(checkout, 'tavern-plugin/prompts')
        : path.join(checkout, 'tavern-plugin/packages', name);
    replaceTree(source, path.join(plugin, name === 'prompts' ? 'prompts' : 'packages/' + name));
  }
  for (const name of ['package.json', 'cordis.patch.yml']) {
    cpSync(path.join(checkout, 'tavern-plugin', name), path.join(plugin, name));
  }
  replaceTree(path.join(checkout, 'node_modules/dsh-web-mobile'), path.join(root, 'node_modules/dsh-web-mobile'), true);
  for (const name of ['plugin.patch.yml', 'cordis.patch.yml', 'LICENSE']) {
    cpSync(path.join(checkout, name), path.join(aggregate, name));
  }
  for (const name of ['dsh-compatibility.json', 'plugin-web.patch.yml', 'plugin-web.LICENSE']) {
    cpSync(path.join(checkout, 'config', name), path.join(aggregate, 'config', name));
  }
  const aggregateManifest = json(path.join(checkout, 'package.json'));
  delete aggregateManifest.devDependencies;
  delete aggregateManifest.scripts;
  delete aggregateManifest.dsh?.profile;
  aggregateManifest.private = true;
  writeJson(path.join(aggregate, 'package.json'), aggregateManifest);
  writeJson(path.join(root, 'package.json'), {
    name: 'dsh-harmony-tavern-runtime',
    private: true,
    version: aggregateManifest.version,
  });
  rmSync(path.join(root, 'runtime-manifest.json'), { force: true });
  const tree = inspectTree(root);
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: checkout,
    encoding: 'utf8',
    timeout: 10000,
  }).trim();
  writeJson(path.join(root, 'runtime-manifest.json'), {
    ...original,
    ...tree,
    tavernLockSha256: digestBytes(readFileSync(path.join(checkout, 'pnpm-lock.yaml'))),
    refresh: {
      schema: 1,
      baselineArchiveSha256: BASELINE_ARCHIVE_SHA256,
      baselineTreeSha256: BASELINE_TREE_SHA256,
      baselineTavernLockSha256: BASELINE_TAVERN_LOCK_SHA256,
      inputTavernLockSha256: original.tavernLockSha256,
      refreshedRevision: revision,
      strategy: 'repository-owned-code-refresh-v1',
    },
  });
  return json(path.join(root, 'runtime-manifest.json'));
}
export async function prepareDailyRuntime(options = {}) {
  const destination = path.resolve(options.destination || DAILY_RUNTIME_SOURCE);
  if (existsSync(destination)) {
    const manifest = json(path.join(destination, 'runtime-manifest.json'));
    const tree = inspectTree(destination);
    if (manifest.files !== tree.files || manifest.bytes !== tree.bytes || manifest.treeSha256 !== tree.treeSha256) {
      throw new Error('Existing daily runtime inventory differs from its manifest');
    }
    assertPinnedRepositoryInputs(manifest);
    // An existing staging tree is a cache, not the source of truth. Every build
    // refreshes repository-owned code so a stale /tmp tree can never ship.
    return refreshRuntimeTree({ root: destination });
  }
  const archive = path.resolve(options.archive || baselineArchive);
  if ((await sha256File(archive)) !== BASELINE_ARCHIVE_SHA256) throw new Error('BASELINE_PAYLOAD_HASH_MISMATCH');
  const staging = destination + '.preparing';
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging);
  try {
    execFileSync('tar', ['-xzf', archive, '-C', staging], { timeout: 180000 });
    const original = json(path.join(staging, 'runtime-manifest.json'));
    const tree = inspectTree(staging);
    if (
      original.treeSha256 !== BASELINE_TREE_SHA256 ||
      tree.treeSha256 !== BASELINE_TREE_SHA256 ||
      original.files !== tree.files ||
      original.bytes !== tree.bytes
    )
      throw new Error('BASELINE_TREE_MISMATCH');
    const manifest = refreshRuntimeTree({ root: staging });
    renameSync(staging, destination);
    return manifest;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const manifest = await prepareDailyRuntime();
    console.log(`Prepared daily runtime ${manifest.files} files, tree sha256=${manifest.treeSha256}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

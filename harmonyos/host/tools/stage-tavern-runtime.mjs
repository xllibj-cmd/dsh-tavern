#!/usr/bin/env node
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { patchThemeFontLimit } from '../../../bin/theme-font-limit.mjs';
import { patchChatAnswerStep } from '../../../bin/chat-answer-step-patch.mjs';
import { patchChatReasoningFold } from '../../../bin/chat-reasoning-fold-patch.mjs';
import { patchSettingsModelsEndpoints } from '../../../bin/settings-models-endpoints-patch.mjs';
import { patchChatToolReplyStream } from '../../../bin/chat-tool-reply-stream-patch.mjs';
import { patchHideContinue } from '../../../bin/hide-continue-patch.mjs';
import { patchDeepSeekStreamOption } from '../../../bin/deepseek-stream-option-patch.mjs';
import {
  patchPiAiGoogleStopReason,
  patchPiAiGoogleToolMode,
  patchPiAiNonStream,
  patchPiAiOpenAIStore,
} from '../../../bin/pi-ai-nonstream-patch.mjs';
import { patchPiAiVertexStream } from '../../../bin/pi-ai-vertex-stream-patch.mjs';
import { patchWebViewportMeta } from '../../../bin/web-viewport-patch.mjs';
import {
  patchAppBootResolutionCache,
  patchClientModulesOnDemand,
  patchSessionProjectionCacheLazy,
  patchToolCordisLazyCatalog,
  patchToolWebLazyTurndown,
  patchZodLazyLocales,
} from '../../../bin/runtime-startup-optimization.mjs';

const repository = fileURLToPath(new URL('../../../', import.meta.url));
const toolchain = path.join(repository, 'output/harmonyos-toolchain');
const payload = fileURLToPath(new URL('../payload/', import.meta.url));
const digest = (value) => createHash('sha256').update(value).digest('hex');

function json(filename) {
  try {
    return JSON.parse(readFileSync(filename, 'utf8'));
  } catch (error) {
    throw new Error('Invalid staged JSON ' + filename + ': ' + error.message);
  }
}
const writeJson = (filename, value) => writeFileSync(filename, JSON.stringify(value, null, 2) + '\n');

function canonical(filename) {
  const full = path.resolve(filename);
  if (existsSync(full)) return realpathSync(full);
  const parent = path.dirname(full);
  return parent === full ? full : path.join(canonical(parent), path.basename(full));
}

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

const SKIP_DIRS = new Set([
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
  '__tests__',
  'reference-images',
  'format-worldbooks',
]);
const SKIP_EXT = /\.(?:d\.ts|d\.cts|d\.mts|map)$/i;

function copyTree(source, destination, omitModules = false) {
  const actual = realpathSync(source);
  function allowed(filename) {
    const rel = path.relative(actual, filename);
    if (!rel) return true;
    const parts = rel.split(path.sep);
    if (parts.some((name) => SKIP_DIRS.has(name) || (omitModules && name === 'node_modules'))) return false;
    const base = parts[parts.length - 1];
    if (SKIP_EXT.test(base)) return false;
    return true;
  }
  function inspect(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (!allowed(filename)) continue;
      if (entry.isSymbolicLink()) throw new Error('Internal source link is forbidden: ' + filename);
      if (entry.isDirectory()) inspect(filename);
    }
  }
  inspect(actual);
  cpSync(actual, destination, { recursive: true, filter: allowed });
}

export const UNLOADED_EXPERIMENTAL_PACKAGES = [
  '@deepseek-ai/dsh-experimental-inspector',
  '@deepseek-ai/dsh-experimental-client-ui-forge',
  '@deepseek-ai/dsh-experimental-liveshare',
  '@deepseek-ai/dsh-cua',
  '@deepseek-ai/dsh-experimental-speech-to-text-sensevoice',
];

function pruneUnneededNativeAndHeavy(modules) {
  for (const name of [
    'sharp',
    'sharp.upstream',
    'node-pty',
    '@img',
    '@koromix',
    '@vscode',
    '@deepseek-ai/libreoffice-kit-wasm',
    ...UNLOADED_EXPERIMENTAL_PACKAGES,
  ]) {
    rmSync(path.join(modules, name), { recursive: true, force: true });
  }
  const platformPattern =
    /-(?:darwin|win32|linux-x64|linux-arm64|linuxmusl)(?:-|$)|^sherpa-onnx-linux-|^node-addon-require-builtin-|^node-addon-system-/;
  function pruneWalk(dir, depth = 0) {
    if (depth > 4 || !existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (!entry.isDirectory()) {
        if (/\.(?:node|dylib|dll|so)(?:\.\d+)*$/.test(entry.name) || SKIP_EXT.test(entry.name)) {
          rmSync(full, { force: true });
        }
        continue;
      }
      if (entry.name !== 'dsh-win32-process' && platformPattern.test(entry.name)) {
        rmSync(full, { recursive: true, force: true });
        continue;
      }
      if (entry.name === 'prebuilds' || SKIP_DIRS.has(entry.name)) {
        rmSync(full, { recursive: true, force: true });
        continue;
      }
      pruneWalk(full, depth + 1);
    }
  }
  pruneWalk(modules, 0);
}

const LICENSE_PREFIX = /^(?:license|licence|notice|copying|patents|third[-_]party|authors)/i;
const KEEP_MD_PATHS = new Set(['bowser/README.md']);
const ST_PROMPT_UPSTREAM_KEEP = new Set(['settings.html', 'LICENSE']);

function isEmptyDir(directory) {
  try {
    return readdirSync(directory).length === 0;
  } catch {
    return false;
  }
}

export function hoistScopedDuplicatePackages(modules) {
  const scopeDir = path.join(modules, '@deepseek-ai');
  if (!existsSync(scopeDir)) return { hoisted: 0, removedCopies: 0 };
  const groups = new Map();
  for (const entry of readdirSync(scopeDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'node_modules') continue;
    const nestedNm = path.join(scopeDir, entry.name, 'node_modules');
    if (!existsSync(nestedNm)) continue;
    for (const item of readdirSync(nestedNm, { withFileTypes: true })) {
      if (!item.isDirectory() || item.name.startsWith('.')) continue;
      const candidates = item.name.startsWith('@')
        ? readdirSync(path.join(nestedNm, item.name), { withFileTypes: true })
            .filter((sub) => sub.isDirectory())
            .map((sub) => ({
              name: item.name + '/' + sub.name,
              dir: path.join(nestedNm, item.name, sub.name),
              nestedNm,
            }))
        : [{ name: item.name, dir: path.join(nestedNm, item.name), nestedNm }];
      for (const candidate of candidates) {
        const pkgPath = path.join(candidate.dir, 'package.json');
        if (!existsSync(pkgPath)) continue;
        let version = '';
        try {
          version = json(pkgPath).version || '';
        } catch {
          continue;
        }
        if (!version) continue;
        const list = groups.get(candidate.name) || [];
        list.push({ ...candidate, version });
        groups.set(candidate.name, list);
      }
    }
  }
  const sharedNm = path.join(scopeDir, 'node_modules');
  let hoisted = 0,
    removedCopies = 0;
  for (const [pkgName, list] of groups.entries()) {
    const counts = new Map();
    for (const item of list) counts.set(item.version, (counts.get(item.version) || 0) + 1);
    let bestVersion = '',
      bestCount = 0;
    for (const [ver, count] of counts.entries()) {
      if (count > bestCount) {
        bestVersion = ver;
        bestCount = count;
      }
    }
    if (bestCount < 2) continue;
    const matching = list.filter((item) => item.version === bestVersion);
    const canonicalDest = path.join(sharedNm, pkgName);
    if (!existsSync(canonicalDest)) {
      mkdirSync(path.dirname(canonicalDest), { recursive: true });
      renameSync(matching[0].dir, canonicalDest);
      hoisted++;
      matching.shift();
    }
    for (const duplicate of matching) {
      rmSync(duplicate.dir, { recursive: true, force: true });
      removedCopies++;
    }
    for (const item of list) {
      const scopeParent = pkgName.includes('/') ? path.join(item.nestedNm, pkgName.split('/')[0]) : null;
      if (scopeParent && isEmptyDir(scopeParent)) rmSync(scopeParent, { recursive: true, force: true });
      if (isEmptyDir(item.nestedNm)) rmSync(item.nestedNm, { recursive: true, force: true });
    }
  }
  return { hoisted, removedCopies };
}

export function pruneRuntimeBloat(staging) {
  const modules = path.join(staging, 'node_modules');
  let removedFiles = 0;
  if (existsSync(modules)) {
    function walkModules(directory, inSrc) {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        const rel = path.relative(modules, full).split(path.sep).join('/');
        if (entry.isDirectory()) {
          if (rel === '@mixmark-io/domino/.yarn' || rel === 'dsh-better-sidebar/src') {
            rmSync(full, { recursive: true, force: true });
            continue;
          }
          walkModules(full, inSrc || entry.name === 'src');
          if (isEmptyDir(full)) rmSync(full, { recursive: true, force: true });
          continue;
        }
        if (rel === 'dsh-web-mobile/assets/banner.png') {
          rmSync(full, { force: true });
          removedFiles++;
          continue;
        }
        if (rel.startsWith('react-dom/cjs/') && /(?:profiling|\.bun\.|\.edge\.)/i.test(entry.name)) {
          rmSync(full, { force: true });
          removedFiles++;
          continue;
        }
        if (inSrc && /\.(?:ts|tsx|mts|cts)$/i.test(entry.name)) {
          rmSync(full, { force: true });
          removedFiles++;
          continue;
        }
        if (/\.md$/i.test(entry.name)) {
          if (LICENSE_PREFIX.test(entry.name)) continue;
          const tail = rel.includes('node_modules/')
            ? rel.slice(rel.lastIndexOf('node_modules/') + 'node_modules/'.length)
            : rel;
          if (KEEP_MD_PATHS.has(rel) || KEEP_MD_PATHS.has(tail)) continue;
          if (/(?:^|\/)(?:assets|devtools|skills)\//.test(rel)) continue;
          rmSync(full, { force: true });
          removedFiles++;
        }
      }
    }
    walkModules(modules, false);
  }
  const stUpstream = path.join(staging, 'tavern-plugin/lib/vendor/st-prompt-template/upstream');
  if (existsSync(stUpstream)) {
    for (const entry of readdirSync(stUpstream, { withFileTypes: true })) {
      if (ST_PROMPT_UPSTREAM_KEEP.has(entry.name)) continue;
      rmSync(path.join(stUpstream, entry.name), { recursive: true, force: true });
      removedFiles++;
    }
  }
  return { removedFiles };
}

function applyDshPatches(modules) {
  const results = [];
  const run = (name, fn) => {
    try {
      const outcome = fn();
      results.push({ name, outcome: typeof outcome === 'object' ? outcome : { applied: Boolean(outcome) } });
    } catch (error) {
      results.push({ name, warning: String(error?.message || error) });
    }
  };
  run('themeFontLimit', () => patchThemeFontLimit(modules));
  run('chatAnswerStep', () => patchChatAnswerStep(modules));
  run('chatReasoningFold', () => patchChatReasoningFold(modules));
  run('settingsModelsEndpoints', () => patchSettingsModelsEndpoints(modules));
  run('chatToolReplyStream', () => patchChatToolReplyStream(modules));
  run('hideContinue', () => patchHideContinue(modules));
  run('deepSeekStreamOption', () => patchDeepSeekStreamOption(modules));
  run('piAiGoogleStopReason', () => patchPiAiGoogleStopReason(modules));
  run('piAiGoogleToolMode', () => patchPiAiGoogleToolMode(modules));
  run('piAiNonStream', () => patchPiAiNonStream(modules));
  run('piAiOpenAIStore', () => patchPiAiOpenAIStore(modules));
  run('piAiVertexStream', () => patchPiAiVertexStream(modules));
  run('webViewportMeta', () => patchWebViewportMeta(modules));
  return results;
}

function inspectTree(root) {
  let files = 0,
    bytes = 0;
  const hash = createHash('sha256');
  function walk(directory) {
    for (const name of readdirSync(directory).sort()) {
      const full = path.join(directory, name);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) throw new Error('Staged symlink is forbidden: ' + full);
      if (info.isDirectory()) {
        walk(full);
        continue;
      }
      if (!info.isFile() || /\.(node|dylib|dll|so)(?:\.\d+)*$/.test(name)) {
        throw new Error('Unadapted native/non-file payload: ' + full);
      }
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

export async function stageTavernRuntime(options = {}) {
  const source = canonical(options.source || path.join(toolchain, 'dsh-tavern-v36-runtime-source'));
  const sidebarSource = canonical(
    options.sidebarSource || path.join(toolchain, 'dsh-sidebar-0.33.0/node_modules/dsh-better-sidebar'),
  );
  const destination = canonical(options.destination || path.join(toolchain, 'dsh-tavern-v36-runtime-device'));
  if (contains(source, destination) || contains(destination, source)) throw new Error('Source/destination overlap');
  if (existsSync(destination)) throw new Error('Candidate destination already exists: ' + destination);
  if (contains(destination, repository) || contains(source, repository)) throw new Error('Checkout/runtime overlap');

  const cliLockBytes = readFileSync(path.join(repository, 'config/cli-runtime/package-lock.json'));
  if (!readFileSync(path.join(source, 'package-lock.json')).equals(cliLockBytes)) {
    throw new Error('CLI runtime lock differs from the pinned lock');
  }
  const tavernLockBytes = readFileSync(path.join(repository, 'pnpm-lock.yaml'));
  const tavernLock = parse(tavernLockBytes.toString('utf8'));
  const policy = json(path.join(repository, 'config/dsh-compatibility.json'));
  const description = json(path.join(payload, 'tavern-phone-profile.json'));
  const repoPackage = json(path.join(repository, 'package.json'));
  const baseModules = path.join(source, 'node_modules');
  if (json(path.join(baseModules, '@deepseek-ai/dsh/package.json')).version !== policy.adaptedDshVersion) {
    throw new Error('DSH version differs from the adapted baseline: ' + policy.adaptedDshVersion);
  }
  if (!existsSync(path.join(sidebarSource, 'package.json'))) {
    throw new Error('Patched dsh-better-sidebar@0.33.0 source missing: ' + sidebarSource);
  }
  const sidebarPkg = json(path.join(sidebarSource, 'package.json'));
  if (sidebarPkg.name !== 'dsh-better-sidebar' || !sidebarPkg.dsh?.bundle) {
    throw new Error(
      'Invalid dsh-better-sidebar source (expected package dsh-better-sidebar with dsh.bundle): ' + sidebarSource,
    );
  }

  mkdirSync(path.dirname(destination), { recursive: true });
  const staging = mkdtempSync(path.join(path.dirname(destination), '.tavern-v36-runtime-'));
  const packages = [];
  try {
    const modules = path.join(staging, 'node_modules');
    copyTree(baseModules, modules);
    pruneUnneededNativeAndHeavy(modules);

    cpSync(path.join(payload, 'shims/sharp'), path.join(modules, 'sharp'), { recursive: true });
    const flockTarget = path.join(modules, '@deepseek-ai/node-addon-system/lib/flock.js');
    if (existsSync(path.dirname(flockTarget))) {
      cpSync(path.join(payload, 'shims/node-addon-system-flock.js'), flockTarget);
    }
    const builtinTarget = path.join(modules, 'node-addon-require-builtin/lib/index.js');
    if (existsSync(path.dirname(builtinTarget))) {
      cpSync(path.join(repository, 'android/native/shims/node-addon-require-builtin/lib/index.js'), builtinTarget);
    }

    // Materialize a single canonical tavern-plugin/ tree preserving all intra-workspace relative paths
    // (lib/, shared/, src/client/*.cjs, prompts/, mods/, packages/*) without duplication or symlinks.
    const tavernDest = path.join(staging, 'tavern-plugin');
    mkdirSync(tavernDest, { recursive: true });
    for (const name of ['package.json', 'cordis.patch.yml']) {
      cpSync(path.join(repository, 'tavern-plugin', name), path.join(tavernDest, name));
    }
    for (const dir of ['lib', 'shared', 'prompts', 'mods', 'packages']) {
      const from = path.join(repository, 'tavern-plugin', dir);
      if (existsSync(from)) copyTree(from, path.join(tavernDest, dir), true);
    }
    // Include shared .cjs runtime helpers living under tavern-plugin/src/client/
    const srcClientFrom = path.join(repository, 'tavern-plugin/src/client');
    if (existsSync(srcClientFrom)) {
      const srcClientDest = path.join(tavernDest, 'src/client');
      mkdirSync(srcClientDest, { recursive: true });
      for (const entry of readdirSync(srcClientFrom, { withFileTypes: true })) {
        if (entry.isFile() && /\.cjs$/.test(entry.name)) {
          cpSync(path.join(srcClientFrom, entry.name), path.join(srcClientDest, entry.name));
        }
      }
    }

    // Materialize patched dsh-web-mobile@3.1.0 & dsh-better-sidebar@0.33.0
    copyTree(path.join(repository, 'node_modules/dsh-web-mobile'), path.join(modules, 'dsh-web-mobile'), true);
    copyTree(sidebarSource, path.join(modules, 'dsh-better-sidebar'), true);

    // Materialize bin/, config/, presets/, LICENSE so tavern-plugin relative imports resolve identically
    for (const dir of ['bin', 'config', 'presets']) {
      const from = path.join(repository, dir);
      if (existsSync(from)) copyTree(from, path.join(staging, dir), true);
    }
    if (existsSync(path.join(repository, 'LICENSE'))) {
      cpSync(path.join(repository, 'LICENSE'), path.join(staging, 'LICENSE'));
    }

    // Materialize locked external runtime dependencies from root repo node_modules
    const allowed = new Set(Object.keys(tavernLock.packages || {}));
    const installed = new Map();
    function findPackage(name, anchor) {
      for (const directory of createRequire(anchor).resolve.paths(name + '/') || []) {
        const candidate = path.join(directory, name);
        if (existsSync(path.join(candidate, 'package.json'))) return realpathSync(candidate);
      }
      return null;
    }
    function materialize(name, anchor, parentTarget = staging, optional = false, peer = false) {
      if (
        name === 'sharp' ||
        name === '@deepseek-ai/cordis' ||
        name.startsWith('@deepseek-ai/dsh') ||
        name.startsWith('dsh-tavern')
      ) {
        return;
      }
      const original = findPackage(name, anchor);
      if (!original) {
        if (optional || peer) return;
        throw new Error('Missing installed Tavern dependency: ' + name);
      }
      const pkg = json(path.join(original, 'package.json'));
      const identity = pkg.name + '@' + pkg.version;
      if (!allowed.has(identity) && !existsSync(path.join(modules, name, 'package.json'))) {
        if (optional || peer) return;
      }
      const globalTarget = path.join(modules, name);
      const existingPkg = existsSync(path.join(globalTarget, 'package.json'))
        ? json(path.join(globalTarget, 'package.json'))
        : null;
      if (existingPkg && existingPkg.version === pkg.version) return;
      const previous = installed.get(globalTarget);
      const target =
        !existingPkg && (!previous || previous === identity)
          ? globalTarget
          : path.join(parentTarget, 'node_modules', name);
      if (installed.get(target) === identity) return;
      if (installed.has(target)) return;
      installed.set(target, identity);
      copyTree(original, target, true);
      packages.push({ name, version: pkg.version, path: path.relative(staging, target).split(path.sep).join('/') });
      const sourceAnchor = path.join(original, 'package.json');
      for (const dep of Object.keys(pkg.dependencies || {})) materialize(dep, sourceAnchor, target);
      for (const dep of Object.keys(pkg.optionalDependencies || {})) materialize(dep, sourceAnchor, target, true);
      for (const dep of Object.keys(pkg.peerDependencies || {})) {
        materialize(dep, sourceAnchor, target, pkg.peerDependenciesMeta?.[dep]?.optional === true, true);
      }
    }
    const rootAnchor = path.join(repository, 'package.json');
    for (const name of [...Object.keys(repoPackage.dependencies), 'react', 'react-dom', 'scheduler']) {
      materialize(name, rootAnchor);
    }

    // Re-prune in case any transitive dependency brought in non-OHOS native binaries
    pruneUnneededNativeAndHeavy(modules);
    // Ensure sharp shim stays intact after re-prune
    cpSync(path.join(payload, 'shims/sharp'), path.join(modules, 'sharp'), { recursive: true });
    // Apply official DSH 0.2.2 runtime patches
    const patches = applyDshPatches(modules);
    const dedup = hoistScopedDuplicatePackages(modules);
    const pruned = pruneRuntimeBloat(staging);
    const startupPatches = {
      appBootResolutionCache: patchAppBootResolutionCache({ runtimeNodeModules: modules }),
      clientModulesOnDemand: patchClientModulesOnDemand({ runtimeNodeModules: modules }),
      zodLazyLocalesRoot: patchZodLazyLocales({ runtimeNodeModules: modules }),
      zodLazyLocalesScoped: patchZodLazyLocales({
        runtimeNodeModules: path.join(modules, '@deepseek-ai', 'node_modules'),
      }),
      toolWebLazyTurndown: patchToolWebLazyTurndown({ runtimeNodeModules: modules }),
      sessionProjectionCacheLazy: patchSessionProjectionCacheLazy({ runtimeNodeModules: modules }),
      toolCordisLazyCatalog: patchToolCordisLazyCatalog({ runtimeNodeModules: modules }),
    };

    mkdirSync(path.join(staging, 'locks'), { recursive: true });
    writeFileSync(path.join(staging, 'locks/cli-runtime.package-lock.json'), cliLockBytes);
    writeFileSync(path.join(staging, 'locks/tavern.pnpm-lock.yaml'), tavernLockBytes);
    writeJson(path.join(staging, 'package.json'), {
      name: 'dsh-harmony-tavern-runtime',
      private: true,
      type: 'module',
      version: repoPackage.version,
    });

    const tree = inspectTree(staging);
    const manifest = {
      schema: 2,
      kind: 'harmony-tavern-v36',
      dshVersion: policy.adaptedDshVersion,
      tavernVersion: repoPackage.version,
      cliRuntimeLockSha256: digest(cliLockBytes),
      tavernLockSha256: digest(tavernLockBytes),
      ...tree,
      profile: description,
      patches,
      optimization: { dedup, pruned, startupPatches },
      shims: ['sharp-header-only', 'node-addon-system-flock-single-process', 'node-addon-require-builtin-internals'],
      hostSandboxDefaults: ['HOME', 'AGENTS_HOME', 'TMPDIR', 'workspace'],
      directoryPicker: 'browse',
    };
    writeJson(path.join(staging, 'runtime-manifest.json'), manifest);
    if (existsSync(destination)) throw new Error('Candidate destination already exists: ' + destination);
    renameSync(staging, destination);
    return manifest;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = {};
    for (let index = 2; index < process.argv.length; index++) {
      const name = process.argv[index];
      if (!['--source', '--destination', '--sidebar-source'].includes(name) || !process.argv[index + 1]) {
        throw new Error(
          'Usage: stage-tavern-runtime.mjs [--source PATH] [--destination NEW_PATH] [--sidebar-source PATH]',
        );
      }
      const key = name === '--sidebar-source' ? 'sidebarSource' : name.slice(2);
      options[key] = process.argv[++index];
    }
    const manifest = await stageTavernRuntime(options);
    console.log(
      `Staged Tavern ${manifest.tavernVersion} / DSH ${manifest.dshVersion}: ${manifest.files} files, ${(manifest.bytes / 1048576).toFixed(1)} MB, sha256=${manifest.treeSha256}`,
    );
  } catch (error) {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  }
}

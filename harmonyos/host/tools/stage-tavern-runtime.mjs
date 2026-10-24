#!/usr/bin/env node
/**
 * Offline build-time materializer. Input must be a separate copy of the pinned
 * CLI npm-ci tree, not either P2 tree. No package manager or child process runs.
 *
 * Public boot contract is serialized as manifest.profile and
 * tavern-phone-profile.json. Loading this profile is separate from staging;
 * the final restriction patch is NOT an ordinary early bundle/user patch.
 * Hash domain: sorted POSIX relative path + NUL + contents, every ordinary
 * output file except runtime-manifest.json (which contains the resulting hash).
 */
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, stringify } from 'yaml'

const repository = fileURLToPath(new URL('../../../', import.meta.url))
const toolchain = path.join(repository, 'output/harmonyos-toolchain')
const payload = fileURLToPath(new URL('../payload/', import.meta.url))
const digest = value => createHash('sha256').update(value).digest('hex')
function json(filename) {
  try { return JSON.parse(readFileSync(filename, 'utf8')) }
  catch (error) { throw new Error('Invalid staged JSON ' + filename + ': ' + error.message) }
}
const writeJson = (filename, value) => writeFileSync(filename, JSON.stringify(value, null, 2) + '\n')

// Resolve existing ancestors as well: a symlinked output parent must not alias P2.
function canonical(filename) {
  const full = path.resolve(filename)
  if (existsSync(full)) return realpathSync(full)
  const parent = path.dirname(full)
  return parent === full ? full : path.join(canonical(parent), path.basename(full))
}

function contains(parent, child) {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
}

export async function stageTavernRuntime(options = {}) {
  const source = canonical(options.source || path.join(toolchain, 'dsh-tavern-runtime-source'))
  const destination = canonical(options.destination || path.join(toolchain, 'dsh-tavern-runtime-device'))
  for (const protectedPath of ['dsh-runtime', 'dsh-runtime-device'].map(name => canonical(path.join(toolchain, name)))) {
    for (const candidate of [source, destination]) {
      if (contains(protectedPath, candidate) || contains(candidate, protectedPath)) throw new Error('Protected P2 runtime path: ' + candidate)
    }
  }
  if (contains(source, destination) || contains(destination, source)) throw new Error('Source/destination overlap')
  if (existsSync(destination)) throw new Error('Candidate destination already exists: ' + destination)
  // Never stage over the checkout or use it as a runtime input.
  if (contains(destination, repository) || contains(source, repository)) throw new Error('Checkout/runtime overlap')
  const cliLockBytes = readFileSync(path.join(repository, 'config/cli-runtime/package-lock.json'))
  if (!readFileSync(path.join(source, 'package-lock.json')).equals(cliLockBytes)) throw new Error('CLI runtime lock differs from the pinned lock')
  const cliLock = JSON.parse(cliLockBytes)
  const tavernLockBytes = readFileSync(path.join(repository, 'pnpm-lock.yaml'))
  const tavernLock = parse(tavernLockBytes.toString('utf8'))
  const policy = json(path.join(repository, 'config/dsh-compatibility.json'))
  const description = json(path.join(payload, 'tavern-phone-profile.json'))
  const repoPackage = json(path.join(repository, 'package.json'))
  const baseModules = path.join(source, 'node_modules')
  if (json(path.join(baseModules, '@deepseek-ai/dsh/package.json')).version !== policy.adaptedDshVersion) throw new Error('DSH version differs from the adapted baseline')
  // The CLI lock is installation-owned. Do not resolve a newer DSH core from
  // the development checkout, even when one happens to be installed there.
  for (const [location, locked] of Object.entries(cliLock.packages)) {
    if (!location || !locked.version) continue
    const manifest = path.join(source, location, 'package.json')
    if (existsSync(manifest) && json(manifest).version !== locked.version) throw new Error('Installed CLI package differs from lock: ' + location)
    if (!existsSync(manifest) && !locked.optional) throw new Error('Missing locked CLI package: ' + location)
  }
  const allowed = new Set(Object.keys(tavernLock.packages || {}))
  // Check direct importer versions too; accepting any historical transitive
  // version in the lock would not honour the root's locked selection.
  const direct = { ...tavernLock.importers?.['.']?.dependencies, ...tavernLock.importers?.['.']?.devDependencies }
  function lockedPackage(pkg) {
    if (!allowed.has(pkg.name + '@' + pkg.version)) throw new Error('Package absent from Tavern lock: ' + pkg.name + '@' + pkg.version)
  }
  for (const name of [...Object.keys(repoPackage.dependencies), 'dsh-web-mobile']) {
    const pkg = json(path.join(repository, 'node_modules', name, 'package.json'))
    const selected = String(direct[name]?.version || '').split('(')[0]
    if (pkg.version !== selected) throw new Error('Root package differs from locked importer: ' + name)
    lockedPackage(pkg)
  }
  assertPatchedMobile(path.join(repository, 'node_modules/dsh-web-mobile/lib/client.js'))
  assertPatchedSidebar(path.join(repository, 'tavern-plugin/packages/dsh-better-sidebar/lib/index.js'))

  mkdirSync(path.dirname(destination), { recursive: true })
  const staging = mkdtempSync(path.join(path.dirname(destination), '.tavern-runtime-'))
  const packages = []
  try {
    const modules = path.join(staging, 'node_modules')
    copyTree(baseModules, modules)
    pruneNativeModules(modules)
    cpSync(path.join(payload, 'shims/sharp'), path.join(modules, 'sharp'), { recursive: true })
    cpSync(path.join(payload, 'shims/node-addon-system-flock.js'), path.join(modules, '@deepseek-ai/node-addon-system/lib/flock.js'))
    const patches = []
    if (options.clientModulesLazyMap === true) {
      const { patchClientModules } = await import('../payload/client-modules-lazy-patch.mjs')
      const relative = 'node_modules/@deepseek-ai/dsh-client-modules/lib/index.js'
      const target = path.join(staging, relative)
      const patched = patchClientModules(readFileSync(target, 'utf8'))
      writeFileSync(target, patched.code)
      patches.push({ path: relative, ...patched.audit })
    }

    if (options.nativeLoopbackNetwork === true) {
      const { patchLoopbackConnection } = await import('../payload/loopback-connection-patch.mjs')
      const relative = 'node_modules/@deepseek-ai/dsh-client-connection/lib/client.js'
      const target = path.join(staging, relative)
      const patched = patchLoopbackConnection(readFileSync(target, 'utf8'))
      writeFileSync(target, patched.code)
      patches.push({ path: relative, ...patched.audit })
    }

    // Keep the repository's published aggregate layout: sourceRoot, presets,
    // config and the relative plugin.patch.yml entries continue to work after
    // relocation. The same plugin must NOT also be copied as a top-level bundle.
    const aggregate = path.join(modules, description.aggregatePackage)
    mkdirSync(aggregate, { recursive: true })
    const aggregateManifest = structuredClone(repoPackage)
    delete aggregateManifest.devDependencies
    delete aggregateManifest.scripts
    delete aggregateManifest.dsh.profile
    aggregateManifest.private = true
    writeJson(path.join(aggregate, 'package.json'), aggregateManifest)
    for (const name of ['plugin.patch.yml', 'cordis.patch.yml', 'LICENSE']) cpSync(path.join(repository, name), path.join(aggregate, name))
    for (const name of ['bin', 'presets']) copyTree(path.join(repository, name), path.join(aggregate, name))
    mkdirSync(path.join(aggregate, 'config'), { recursive: true })
    for (const name of ['dsh-compatibility.json', 'plugin-web.patch.yml', 'plugin-web.LICENSE']) {
      cpSync(path.join(repository, 'config', name), path.join(aggregate, 'config', name))
    }
    const plugin = path.join(aggregate, 'tavern-plugin')
    mkdirSync(plugin)
    for (const name of ['package.json', 'cordis.patch.yml']) cpSync(path.join(repository, 'tavern-plugin', name), path.join(plugin, name))
    copyTree(path.join(repository, 'tavern-plugin/lib'), path.join(plugin, 'lib'))
    copyTree(path.join(repository, 'tavern-plugin/prompts'), path.join(plugin, 'prompts'))
    for (const name of ['dsh-tavern-remote', 'dsh-better-sidebar', 'dsh-dream-skin', 'dsh-image-gen', 'dsh-tavern-card-memory']) {
      copyTree(path.join(repository, 'tavern-plugin/packages', name), path.join(plugin, 'packages', name))
    }
    // Includes in a preset are their own Loader tree: a root-level disabled row
    // cannot fence them. Replace only the staged preset and remove its bridge.
    cpSync(path.join(payload, 'tavern-phone-profile.agent.cordis.yml'), path.join(aggregate, 'presets/tavern/agent.cordis.yml'))
    cpSync(path.join(payload, 'tavern-phone-profile.agent.cordis.yml'), path.join(aggregate, 'presets/tavern-background/agent.cordis.yml'))
    rmSync(path.join(aggregate, 'presets/tavern/user-tools-bridge'), { recursive: true, force: true })
    // AgentPresets deliberately validates package presence by disk walking, not
    // loader hooks. The home profile has no node_modules on OHOS. Materialize
    // pinned core rows as relocatable file paths instead of fabricating links.
    const requireCore = createRequire(path.join(modules, '@deepseek-ai/dsh/package.json'))
    for (const name of ['tavern', 'tavern-background']) {
      const filename = path.join(aggregate, 'presets', name, 'agent.cordis.yml')
      const rows = parse(readFileSync(filename, 'utf8'))
      function relocate(entries) {
        for (const row of entries) {
          if (typeof row.name === 'string' && row.name.startsWith('@deepseek-ai/')) {
            const relative = path.relative(path.dirname(filename), requireCore.resolve(row.name)).split(path.sep).join('/')
            row.name = relative.startsWith('.') ? relative : './' + relative
          }
          if (row.group && Array.isArray(row.config)) relocate(row.config)
        }
      }
      relocate(rows)
      writeFileSync(filename, stringify(rows))
    }


    const externalModules = path.join(aggregate, 'node_modules')
    const installed = new Map()
    function findPackage(name, anchor) {
      // Some package names (notably punycode) also name a Node builtin;
      // the trailing slash asks for the external package's search paths.
      for (const directory of createRequire(anchor).resolve.paths(name + '/') || []) {
        const candidate = path.join(directory, name)
        if (existsSync(path.join(candidate, 'package.json'))) return realpathSync(candidate)
      }
      return null
    }
    function materialize(name, anchor, parentTarget = aggregate, optional = false, peer = false) {
      // One canonical DSH/Cordis installation, including peer imports of local
      // packages. Cosmokit/schemastery are ordinary lock-selected dependencies.
      if (name === '@deepseek-ai/cordis' || name.startsWith('@deepseek-ai/dsh')) {
        if (!existsSync(path.join(modules, name, 'package.json'))) {
          // Client-only peers can be virtual modules supplied by the shipped
          // frontend, not Node packages in the CLI's production lock.
          if (peer && name.startsWith('@deepseek-ai/dsh-client-')) return
          if (optional) return
          throw new Error('Missing pinned host dependency: ' + name)
        }
        return
      }
      const original = findPackage(name, anchor)
      if (!original) {
        if (optional) return
        throw new Error('Missing installed Tavern dependency: ' + name)
      }
      const pkg = json(path.join(original, 'package.json'))
      lockedPackage(pkg)
      const globalTarget = path.join(externalModules, name)
      const previous = installed.get(globalTarget)
      const identity = pkg.name + '@' + pkg.version
      const target = !previous || previous === identity ? globalTarget : path.join(parentTarget, 'node_modules', name)
      if (installed.get(target) === identity) return
      if (installed.has(target)) throw new Error('Conflicting nested dependency: ' + name)
      installed.set(target, identity)
      copyTree(original, target, true)
      packages.push({ name, packageName: pkg.name, version: pkg.version, path: path.relative(staging, target).split(path.sep).join('/') })
      const sourceAnchor = path.join(original, 'package.json')
      for (const dependency of Object.keys(pkg.dependencies || {})) materialize(dependency, sourceAnchor, target)
      for (const dependency of Object.keys(pkg.optionalDependencies || {})) materialize(dependency, sourceAnchor, target, true)
      for (const dependency of Object.keys(pkg.peerDependencies || {})) {
        materialize(dependency, sourceAnchor, target, pkg.peerDependenciesMeta?.[dependency]?.optional === true, true)
      }
    }
    const rootAnchor = path.join(repository, 'package.json')
    for (const name of Object.keys(repoPackage.dependencies)) materialize(name, rootAnchor)
    // Mobile lives beside the pinned installation so loadProfileDirectory can
    // resolve its bundle. Its peers resolve from that same installation/root.
    copyTree(path.join(repository, 'node_modules/dsh-web-mobile'), path.join(modules, 'dsh-web-mobile'), true)
    packages.push({ name: 'dsh-web-mobile', version: json(path.join(modules, 'dsh-web-mobile/package.json')).version, path: 'node_modules/dsh-web-mobile' })
    // React is not a dependency of the CLI install. Reuse the root lock's
    // selection for the mobile peer without copying a second Cordis tree.
    for (const name of ['react', 'react-dom', 'scheduler']) materialize(name, rootAnchor)
    for (const name of ['react', 'react-dom', 'scheduler']) {
      const target = path.join(modules, name)
      if (!existsSync(target)) {
        renameSync(path.join(externalModules, name), target)
        packages.find(item => item.path === path.relative(staging, path.join(externalModules, name)).split(path.sep).join('/')).path = 'node_modules/' + name
      }
    }

    // Inventory actual published host/local versions, not just new dependencies.
    for (const location of Object.keys(cliLock.packages)) {
      if (!location || !existsSync(path.join(staging, location, 'package.json'))) continue
      const pkg = json(path.join(staging, location, 'package.json'))
      packages.push({ name: pkg.name, version: pkg.version, path: location })
    }
    for (const location of ['.', 'tavern-plugin', ...['dsh-tavern-remote', 'dsh-better-sidebar', 'dsh-dream-skin', 'dsh-image-gen', 'dsh-tavern-card-memory'].map(name => 'tavern-plugin/packages/' + name)]) {
      const pkg = json(path.join(aggregate, location, 'package.json'))
      packages.push({ name: pkg.name, version: pkg.version, path: path.relative(staging, path.join(aggregate, location)).split(path.sep).join('/') })
    }

    const profileDir = path.join(staging, description.profileDirectory)
    mkdirSync(profileDir)
    writeJson(path.join(profileDir, 'package.json'), {
      name: 'dsh-profile-harmony-tavern', private: true,
      dsh: { profile: { bundles: description.bundles, patchReload: 'startup' } },
      dshTavern: { host: 'harmonyos', dataProfile: description.dataProfile },
    })
    writeFileSync(path.join(profileDir, 'cordis.yml'), '[]\n')
    writeFileSync(path.join(profileDir, 'cordis.patch.yml'), '[]\n')
    cpSync(path.join(payload, 'tavern-phone-profile.patch.yml'), path.join(staging, description.finalPatch))
    writeJson(path.join(staging, 'tavern-phone-profile.json'), description)
    mkdirSync(path.join(staging, 'locks'))
    writeFileSync(path.join(staging, 'locks/cli-runtime.package-lock.json'), cliLockBytes)
    writeFileSync(path.join(staging, 'locks/tavern.pnpm-lock.yaml'), tavernLockBytes)
    writeJson(path.join(staging, 'package.json'), { name: 'dsh-harmony-tavern-runtime', private: true, version: repoPackage.version })
    const tree = inspectTree(staging)
    const manifest = {
      schema: 1, kind: 'harmony-tavern-candidate', dshVersion: policy.adaptedDshVersion,
      tavernVersion: repoPackage.version, cliRuntimeLockSha256: digest(cliLockBytes), tavernLockSha256: digest(tavernLockBytes),
      ...tree, profile: description, packages: packages.sort((a, b) => a.path.localeCompare(b.path)), patches,
      shims: ['sharp-header-only', 'node-addon-system-flock-single-process'],
      limitations: ['Backend/browser capability guards required', 'Flock shim is not a multi-process lock', 'No image normalization or device/model verification'],
    }
    writeJson(path.join(staging, 'runtime-manifest.json'), manifest)
    // Never delete an existing release. Publish a complete, new candidate only.
    if (existsSync(destination)) throw new Error('Candidate destination already exists: ' + destination)
    renameSync(staging, destination)
    return manifest
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

function assertPatchedMobile(filename) {
  const code = readFileSync(filename, 'utf8')
  if (!code.includes('--dsh-content-font-delta') || !code.includes('// (0, session_menu_ts_1.installSessionMenuDelete)(ctx)')) {
    throw new Error('dsh-web-mobile does not contain the locked Tavern patch')
  }
}

function assertPatchedSidebar(filename) {
  const code = readFileSync(filename, 'utf8')
  if (!code.includes('function threadBoundaryEvents(') || !code.includes('handle.header?.seedLength')) throw new Error('Vendored sidebar does not contain the locked Tavern patch')
}

function copyTree(source, destination, omitModules = false) {
  // Resolve a package-manager root link once, but reject internal links before
  // any shim/patch can write through them into the original installation.
  const actual = realpathSync(source)
  function allowed(filename) {
    const parts = path.relative(actual, filename).split(path.sep)
    return !parts.some(name => ['.git', '.bin', '.pnpm', '.DS_Store', '.env', '.npmrc', '.yarnrc', '.yarnrc.yml', 'coverage', 'tests', 'test', 'node_modules'].includes(name)
      && (name !== 'node_modules' || omitModules))
  }
  function inspect(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name)
      if (!allowed(filename)) continue
      if (entry.isSymbolicLink()) throw new Error('Internal source link is forbidden: ' + filename)
      if (entry.isDirectory()) inspect(filename)
    }
  }
  inspect(actual)
  cpSync(actual, destination, { recursive: true, filter: allowed })
}

function pruneNativeModules(modules) {
  for (const name of ['sharp', 'sharp.upstream', 'node-pty', '@img', '@koromix', '@vscode', '@deepseek-ai/dsh-win32-process']) rmSync(path.join(modules, name), { recursive: true, force: true })
  for (const name of readdirSync(modules)) {
    if (name.startsWith('node-addon-require-builtin-') || name.startsWith('@deepseek-ai/node-addon-system-')) rmSync(path.join(modules, name), { recursive: true, force: true })
  }
  for (const name of readdirSync(path.join(modules, '@deepseek-ai'))) {
    if (name.startsWith('node-addon-system-')) rmSync(path.join(modules, '@deepseek-ai', name), { recursive: true, force: true })
  }
}

function inspectTree(root) {
  let files = 0, bytes = 0
  const hash = createHash('sha256')
  function walk(directory) {
    for (const name of readdirSync(directory).sort()) {
      const full = path.join(directory, name)
      const info = lstatSync(full)
      if (info.isSymbolicLink()) throw new Error('Staged symlink is forbidden: ' + full)
      if (info.isDirectory()) { walk(full); continue }
      if (!info.isFile() || /\.(node|dylib|dll|so)(?:\.\d+)*$/.test(name)) throw new Error('Unadapted native/non-file payload: ' + full)
      const content = readFileSync(full)
      hash.update(path.relative(root, full).split(path.sep).join('/') + '\0')
      hash.update(content)
      files++; bytes += content.length
    }
  }
  walk(root)
  return { files, bytes, treeSha256: hash.digest('hex') }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = {}
    for (let index = 2; index < process.argv.length; index++) {
      const name = process.argv[index]
      if (name === '--client-modules-lazy-map') { options.clientModulesLazyMap = true; continue }
      if (name === '--native-loopback-network') { options.nativeLoopbackNetwork = true; continue }
      if (!['--source', '--destination'].includes(name) || !process.argv[index + 1]) throw new Error('Usage: stage-tavern-runtime.mjs [--source PATH] [--destination NEW_PATH] [--client-modules-lazy-map]')
      options[name.slice(2)] = process.argv[++index]
    }
    const manifest = await stageTavernRuntime(options)
    console.log(`Staged Tavern ${manifest.tavernVersion} / DSH ${manifest.dshVersion}: ${manifest.files} files, sha256=${manifest.treeSha256}`)
    console.log('Profile: harmony-tavern; data: profile-data/tavern-mobile; final patch: phone-restrictions.patch.yml')
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}

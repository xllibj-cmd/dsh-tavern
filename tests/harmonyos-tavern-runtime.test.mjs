import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile, readdir, lstat, symlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stageTavernRuntime } from '../harmonyos/host/tools/stage-tavern-runtime.mjs'

const repository = fileURLToPath(new URL('../', import.meta.url))

test('candidate staging refuses P2 paths, overlapping trees, and existing destinations without deleting data', { skip: !existsSync(path.join(repository, 'output/harmonyos-toolchain/dsh-runtime')) }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tavern-stage-guard-'))
  try {
    const source = path.join(root, 'candidate-source')
    const destination = path.join(root, 'candidate-device')
    const alias = path.join(root, 'p2-alias')
    await symlink(path.join(repository, 'output/harmonyos-toolchain/dsh-runtime'), alias)
    await mkdir(destination)
    await writeFile(path.join(destination, 'keep.txt'), 'existing candidate')
    for (const options of [
      { source: path.join(repository, 'output/harmonyos-toolchain/dsh-runtime'), destination },
      { source, destination: path.join(repository, 'output/harmonyos-toolchain/dsh-runtime-device') },
      { source, destination: path.join(source, 'nested') },
      { source, destination: root },
      { source, destination: path.join(alias, 'candidate') },
      { source, destination },
    ]) await assert.rejects(stageTavernRuntime(options), /protected|overlap|exists/i)
    assert.equal(await readFile(path.join(destination, 'keep.txt'), 'utf8'), 'existing candidate')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('lock drift fails before publishing or modifying a candidate', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tavern-stage-lock-'))
  try {
    const source = path.join(root, 'source')
    await mkdir(source)
    await writeFile(path.join(source, 'package-lock.json'), '{}\n')
    await assert.rejects(stageTavernRuntime({ source, destination: path.join(root, 'device') }), /lock differs/)
    assert.deepEqual(await readdir(root), ['source'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

const candidateSource = path.join(repository, 'output/harmonyos-toolchain/dsh-tavern-runtime-source')

test('locked candidate materializes a relocatable Tavern profile and applies phone restrictions last', {
  skip: !existsSync(path.join(candidateSource, 'package-lock.json')),
  timeout: 180000,
}, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tavern-stage-real-'))
  try {
    const destination = path.join(root, 'runtime')
    const manifest = await stageTavernRuntime({ source: candidateSource, destination, clientModulesLazyMap: true })
    assert.equal(manifest.dshVersion, '0.1.5-rc.2')
    assert.equal(manifest.profile.name, 'harmony-tavern')
    assert.equal(manifest.profile.dataProfile, 'tavern-mobile')
    assert.deepEqual(manifest.profile.patchOrder, ['bundles', 'profile', 'home', 'host', 'phone-restrictions'])
    assert.equal(manifest.profile.environment.DSH_TAVERN_RUNTIME_HOST, 'harmonyos')
    assert.equal(manifest.profile.environment.DSH_TAVERN_DATA_PROFILE, 'tavern-mobile')
    assert.equal(manifest.patches[0].version, 'client-modules-lazy-map-v1')
    assert.equal(manifest.packages.find(pkg => pkg.name === 'dsh-tavern-plugin').version, '2.7.0')
    for (const name of ['cliRuntimeLockSha256', 'tavernLockSha256', 'treeSha256']) assert.match(manifest[name], /^[a-f0-9]{64}$/)
    const anchor = path.join(destination, manifest.profile.installAnchor)
    const requireRuntime = createRequire(anchor)
    const boot = await import(pathToFileURL(requireRuntime.resolve('@deepseek-ai/dsh-app-boot')).href)
    const profile = boot.loadProfileDirectory('dsh', path.join(destination, 'profile'), anchor)
    assert.deepEqual(profile.layers.map(layer => layer.packageName), [
      '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-web-mobile', 'dsh-profile-tavern',
    ])
    const final = boot.loadOverlayPatches('dsh', path.join(destination, manifest.profile.finalPatch))
    const entries = boot.composeEntries([
      ...profile.layers.map(layer => layer.patches),
      profile.patches,
      [{ id: 'tool-bash', disabled: false }, { id: 'subprocess', disabled: false }],
      final,
    ])
    function row(id) {
      function find(rows) {
        for (const entry of rows) {
          if (entry.id === id) return entry
          if (entry.group && Array.isArray(entry.config)) { const found = find(entry.config); if (found) return found }
        }
      }
      return find(entries)
    }
    for (const id of ['subprocess', 'bash-sandbox', 'tool-bash', 'tool-pwsh', 'tool-fs', 'ui-settings-plugins', 'cordis-host-runner', 'cordis-client-runner', 'ui-cordis']) {
      assert.equal(row(id)?.disabled, true, id)
    }
    assert.ok(!row('dsh-tavern').inject.includes('shell'))
    assert.match(row('session-persistence-jsonl').config.root.__jsExpr, /tavern-mobile/)
    assert.equal(row('dsh-tavern').config.mobileCapabilities, 'harmonyos-basic')
    const aggregate = path.join(destination, 'node_modules/dsh-profile-tavern')
    const requirePlugin = createRequire(path.join(aggregate, 'tavern-plugin/package.json'))
    for (const name of ['jsdom', 'chevrotain', 'mathjs', 'yaml', 'marked', 'zod', 'dsh-mnemon']) assert.ok(requirePlugin.resolve(name), name)
    assert.equal(requirePlugin.resolve('@deepseek-ai/cordis'), requireRuntime.resolve('@deepseek-ai/cordis'))
    assert.equal(requirePlugin.resolve('@deepseek-ai/dsh-tools'), requireRuntime.resolve('@deepseek-ai/dsh-tools'))
    assert.ok(existsSync(path.join(aggregate, 'tavern-plugin/packages/dsh-tavern-remote/lib/client.js')))
    assert.ok(existsSync(path.join(aggregate, 'tavern-plugin/prompts/system-append.md')))
    assert.ok(existsSync(path.join(aggregate, 'tavern-plugin/packages/dsh-better-sidebar/lib/client.js')))
    assert.ok(existsSync(path.join(destination, 'node_modules/dsh-web-mobile/lib/client.js')))
    const pluginModule = await import(pathToFileURL(path.join(aggregate, 'tavern-plugin/lib/index.js')).href)
    assert.equal(typeof pluginModule.apply, 'function')
    for (const name of ['dsh-tavern-remote', 'dsh-better-sidebar']) {
      const module = await import(pathToFileURL(path.join(aggregate, 'tavern-plugin/packages', name, 'lib/index.js')).href)
      assert.ok(typeof module.apply === 'function' || typeof module.default === 'function', name)
    }
    const preset = await readFile(path.join(aggregate, 'presets/tavern/agent.cordis.yml'), 'utf8')
    assert.doesNotMatch(preset, /name: (?:.*user-tools|.*dsh-tool-cordis|.*dsh-fs-local|@deepseek-ai\/)/)
    assert.match(preset, /name: \.\.\/\.\.\/\.\.\/@deepseek-ai\/dsh-persona\/lib\/index\.js/)
    assert.equal(existsSync(path.join(aggregate, 'presets/tavern/user-tools-bridge')), false)
    async function inspect(directory) {
      for (const entry of await readdir(directory)) {
        const full = path.join(directory, entry)
        const info = await lstat(full)
        assert.equal(info.isSymbolicLink(), false, full)
        assert.doesNotMatch(entry, /\.(node|dylib|dll|so)$/)
        if (info.isDirectory()) await inspect(full)
      }
    }
    await inspect(destination)
    assert.equal(existsSync(path.join(destination, 'node_modules/node-pty')), false)
    assert.equal(existsSync(path.join(destination, 'node_modules/dsh-pocket')), false)
    assert.equal(existsSync(path.join(destination, 'profile-data')), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

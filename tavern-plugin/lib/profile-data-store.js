import path from 'node:path'
import { readdir, stat } from 'node:fs/promises'
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { createDurableFilePromotion } from './durable-file-promotion.js'

// Shared by duplicate ESM imports in ONE backend JS realm. This is a lifecycle
// guard, not an OS lock, a Worker boundary, or a cross-process lock contract.
const OWNERS = Symbol.for('dsh-tavern.profile-data-store.owners.v1')

function canonicalDataRoot(filename) {
  const absolute = path.resolve(filename)
  try {
    const canonical = realpathSync(absolute)
    if (!statSync(canonical).isDirectory()) throw new Error('Profile 数据根不是目录')
    return canonical
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    // A missing child is allowed; an existing dangling symlink is not. Resolve
    // the nearest real ancestor without creating the root as a side effect.
    try { lstatSync(absolute) } catch (missing) {
      if (missing?.code !== 'ENOENT') throw missing
      const parent = path.dirname(absolute)
      if (parent === absolute) throw error
      return path.join(canonicalDataRoot(parent), path.basename(absolute))
    }
    throw error
  }
}

function claimOwner(dataRoot, exclusive) {
  const owners = globalThis[OWNERS] ??= new Map()
  if (owners.has(dataRoot)) {
    throw Object.assign(new Error('该数据根已有 Tavern 后端存储所有者'), { code: 'DSH_TAVERN_STORAGE_OWNER_CONFLICT' })
  }
  if (!exclusive) return () => {}
  const token = Symbol()
  owners.set(dataRoot, token)
  return () => { if (owners.get(dataRoot) === token) owners.delete(dataRoot) }
}

function resolveSafePath(dataRoot, relativePath) {
  if (typeof relativePath !== 'string' || relativePath === '' || path.isAbsolute(relativePath)) throw new Error('Profile 数据路径不合法')
  const target = path.resolve(dataRoot, relativePath)
  const relative = path.relative(dataRoot, target)
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('Profile 数据路径不合法')
  return target
}

function decodeJson(value) {
  return value === undefined ? undefined : JSON.parse(value.toString('utf8'))
}

function encodeJson(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** Safe relative-path JSON adapter over durable absolute-file promotion. */
export function createProfileDataStore(options) {
  if (options.mobileCapabilities !== undefined && options.mobileCapabilities !== 'harmonyos-basic') {
    throw Object.assign(new Error('未知存储 mobileCapabilities 模式'), { code: 'DSH_TAVERN_STORAGE_MODE_INVALID' })
  }
  const exclusive = options.mobileCapabilities === 'harmonyos-basic'
  // Even a default-config adapter must respect a live phone owner through aliases.
  const dataRoot = exclusive || globalThis[OWNERS]?.size ? canonicalDataRoot(options.dataRoot) : path.resolve(options.dataRoot)
  const files = createDurableFilePromotion(options)
  const releaseOwner = claimOwner(dataRoot, exclusive)
  const pending = new Set()
  let closing = null
  function run(operation) {
    if (closing !== null) return Promise.reject(Object.assign(new Error('Profile 存储已关闭或正在关闭'), { code: 'DSH_TAVERN_STORAGE_CLOSED' }))
    const task = Promise.resolve().then(operation)
    pending.add(task)
    task.then(() => pending.delete(task), () => pending.delete(task))
    return task
  }
  return Object.freeze({
    // Call only after domain producers/timers and Chat maintenance are stopped.
    // Accepted API calls drain before ownership is released; close is idempotent.
    close() {
      if (closing === null) closing = Promise.allSettled([...pending]).then(releaseOwner)
      return closing
    },
    version(relativePath) { return run(() => files.version(resolveSafePath(dataRoot, relativePath))) },
    size(relativePath) { return run(async () => { try { return (await stat(resolveSafePath(dataRoot, relativePath))).size } catch (error) { if (error?.code === 'ENOENT') return 0; throw error } }) },
    readJson(relativePath) { return run(async () => decodeJson(await files.read(resolveSafePath(dataRoot, relativePath)))) },
    readText(relativePath) { return run(async () => (await files.read(resolveSafePath(dataRoot, relativePath)))?.toString('utf8')) },
    appendText(relativePath, text, options) { return run(() => {
      return files.append(resolveSafePath(dataRoot, relativePath), text, {
        ...options,
        compact: async (current, frame) => options.compact(current?.toString('utf8'), frame.toString('utf8'))
      })
    }) },
    readBytes(relativePath) { return run(() => files.read(resolveSafePath(dataRoot, relativePath))) },
    writeBytes(relativePath, data) { return run(() => files.write(resolveSafePath(dataRoot, relativePath), data)) },
    writeJson(relativePath, value) { return run(() => files.write(resolveSafePath(dataRoot, relativePath), encodeJson(value))) },
    updateJson(relativePath, updater) { return run(async () => {
      const result = await files.update(resolveSafePath(dataRoot, relativePath), async function (current) {
        const next = await updater(decodeJson(current))
        return next === undefined ? undefined : encodeJson(next)
      })
      return decodeJson(result)
    }) },
    remove(relativePath) { return run(async () => { await files.remove(resolveSafePath(dataRoot, relativePath)) }) },
    /** Directory entries; a missing directory is empty. */
    list(relativePath) { return run(async () => {
      try {
        const entries = await readdir(resolveSafePath(dataRoot, relativePath), { withFileTypes: true })
        return entries.map(entry => ({ name: entry.name, directory: entry.isDirectory() }))
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw error
      }
    }) }
  })
}

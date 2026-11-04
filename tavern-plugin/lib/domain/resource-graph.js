import { normalizeResourcePath, resourceKind } from './file-resources.js'

function str(value) { return typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value)) }

/** Keep resource files, bindings, Chat references and indexes as one recoverable graph. */
export function createResourceGraph(options = {}) {
  const resources = options.resources
  const presets = options.presets
  const chats = options.chats
  const operations = options.operations
  const fault = typeof options.fault === 'function' ? options.fault : async function () {}
  let tail = Promise.resolve()
  for (const method of ['rename', 'remove']) if (!resources || typeof resources[method] !== 'function') throw new Error('Resource Graph 缺少 resources.' + method)
  for (const method of ['readIndex', 'updateIndex', 'readChat', 'writeChat']) if (!chats || typeof chats[method] !== 'function') throw new Error('Resource Graph 缺少 chats.' + method)
  for (const method of ['read', 'write', 'remove']) if (!operations || typeof operations[method] !== 'function') throw new Error('Resource Graph 缺少 operations.' + method)

  async function checkpoint(operation, stage) {
    operation.stage = stage
    await operations.write(operation)
    await fault({ operation, stage })
  }

  async function projectRename(operation, proof) {
    const oldPath = operation.path
    // A persisted result is evidence from this graph operation, not a guess
    // based on today's filesystem. Do not repeat an already committed rename.
    const renamed = proof ? { ...operation.result, oldPath, path: proof.path } : operation.result || await resources.rename(oldPath, operation.name)
    operation.result = renamed
    await checkpoint(operation, 'resource-renamed')
    const kind = resourceKind(oldPath)
    if (kind === 'card') {
      await options.cardOrganization?.movePath(renamed.oldPath, renamed.path)
      await options.castAssets?.movePath(renamed.oldPath, renamed.path)
      await checkpoint(operation, 'card-assets-moved')
    }
    if (kind === 'preset' && presets && typeof presets.rename === 'function') await presets.rename(renamed.oldPath, renamed.path)
    const replacements = new Map([[renamed.oldPath, renamed.path]])
    if (renamed.scriptOldPath && renamed.scriptPath) replacements.set(renamed.scriptOldPath, renamed.scriptPath)
    const index = await chats.readIndex()
    for (const row of index.chats || []) {
      const chat = await chats.readChat(row.id)
      if (chat === undefined) continue
      let changed = false
      if (replacements.has(chat.cardPath)) {
        chat.cardPath = replacements.get(chat.cardPath)
        row.cardPath = chat.cardPath
        changed = true
      }
      if (kind === 'preset') {
        if (chat.runtimePresetPath === renamed.oldPath) { chat.runtimePresetPath = renamed.path; changed = true }
        if (chat.runtimePresetSnapshot && typeof chat.runtimePresetSnapshot === 'object') {
          const snapshot = chat.runtimePresetSnapshot
          if (snapshot.presetPath === renamed.oldPath) { snapshot.presetPath = renamed.path; changed = true }
          for (const source of (snapshot.sources || []).concat(snapshot.regexSources || [])) {
            if (source && source.path === renamed.oldPath) { source.path = renamed.path; changed = true }
          }
        }
      }
      if (chat.workspace && typeof chat.workspace === 'object') {
        const nextSources = (chat.workspace.sourcePaths || []).map(function (item) { return replacements.get(item) || item })
        if (JSON.stringify(nextSources) !== JSON.stringify(chat.workspace.sourcePaths || [])) { chat.workspace.sourcePaths = nextSources; changed = true }
        const nextMounted = (chat.workspace.mountedResources || []).map(function (item) {
          if (!item || !replacements.has(item.path)) return item
          const nextPath = replacements.get(item.path)
          const filename = nextPath.split('/').pop()
          return Object.assign({}, item, { path: nextPath, label: filename.replace(/\.[^.]+$/, '') })
        })
        if (JSON.stringify(nextMounted) !== JSON.stringify(chat.workspace.mountedResources || [])) { chat.workspace.mountedResources = nextMounted; changed = true }
      }
      if (changed) await chats.writeChat(chat)
    }
    await chats.updateIndex(current => ({ ...current,
      chats: (current?.chats || []).map(row => replacements.has(row.cardPath) ? { ...row, cardPath: replacements.get(row.cardPath) } : row)
    }))
    await checkpoint(operation, 'projected')
    await operations.remove()
    return { kind, path: renamed.path }
  }

  async function projectRemove(operation, proof) {
    const normalized = normalizeResourcePath(operation.path, operation.expectedKind)
    if (!proof && operation.stage === 'prepared') await resources.remove(normalized)
    await checkpoint(operation, 'resource-removed')
    if (resourceKind(normalized) === 'card') await options.cardOrganization?.movePath(normalized, null)
    if (resourceKind(normalized) === 'preset' && presets && typeof presets.remove === 'function') await presets.remove(normalized)
    const index = await chats.readIndex()
    for (const row of index.chats || []) {
      const chat = await chats.readChat(row.id)
      if (chat === undefined || !chat.workspace || typeof chat.workspace !== 'object') continue
      const nextSources = (chat.workspace.sourcePaths || []).filter(function (item) { return item !== normalized })
      const nextMounted = (chat.workspace.mountedResources || []).filter(function (item) { return !item || item.path !== normalized })
      if (JSON.stringify(nextSources) === JSON.stringify(chat.workspace.sourcePaths || []) && JSON.stringify(nextMounted) === JSON.stringify(chat.workspace.mountedResources || [])) continue
      chat.workspace.sourcePaths = nextSources
      chat.workspace.mountedResources = nextMounted
      await chats.writeChat(chat)
    }
    await checkpoint(operation, 'projected')
    await operations.remove()
    return { kind: resourceKind(normalized), path: normalized }
  }

  async function execute(operation, proof) {
    const work = async () => {
      if (operation.kind === 'rename') return await projectRename(operation, proof)
      if (operation.kind === 'remove') return await projectRemove(operation, proof)
      throw new Error('未知 Resource Graph operation: ' + str(operation.kind))
    }
    return resources.withOperationReceipt ? resources.withOperationReceipt(operation.operationIdentity, work) : work()
  }

  function conflict() { return Object.assign(new Error('资源操作身份冲突'), { code: 'MOBILE_RESOURCE_CONFLICT' }) }

  async function recoverOperation(operation, proof) {
    const identity = operation.operationIdentity
    // Desktop graph journals retain their legacy command-replay contract.
    if (!identity) return execute(operation)
    // Reading the physical receipt also recovers an already published physical
    // mutation journal. A graph's prepared intent alone is never effect proof.
    if (proof === undefined) proof = await resources.readOperationReceipt(identity.requestId)
    if (!proof) {
      if (operation.stage !== 'prepared' || operation.result) throw conflict()
      // Only release our graph slot; the durable request journal/history is
      // untouched, so its owner can report this request as interrupted.
      await operations.remove()
      return null
    }
    if (proof.schema !== 1 || proof.requestId !== identity.requestId || proof.hash !== identity.hash || proof.kind !== identity.kind) throw conflict()
    try {
      normalizeResourcePath(proof.path, resourceKind(operation.path))
    } catch { throw conflict() }
    if (operation.kind === 'remove' && proof.path !== operation.path) throw conflict()
    if (operation.result && (operation.result.oldPath !== operation.path || operation.result.path !== proof.path)) throw conflict()
    // Project exclusively from the proven path, never operation.name or a new
    // same-path file. In particular, do not call physical rename/remove again.
    return execute(operation, proof)
  }

  function serialize(work) {
    const current = tail.catch(function () {}).then(work)
    tail = current
    return current
  }

  async function recover() {
    return serialize(async function () {
      const operation = await operations.read()
      return operation ? await recoverOperation(operation) : null
    })
  }

  async function rename(path, name) {
    const operationIdentity = resources.operationIdentity?.()
    return serialize(async function () {
      const previous = await operations.read()
      if (previous) await recoverOperation(previous)
      const operation = { schemaVersion: 1, kind: 'rename', path: normalizeResourcePath(path), name: str(name), stage: 'prepared', ...(operationIdentity ? { operationIdentity } : {}) }
      await operations.write(operation)
      return await execute(operation)
    })
  }

  async function remove(path, expectedKind) {
    const operationIdentity = resources.operationIdentity?.()
    return serialize(async function () {
      const previous = await operations.read()
      if (previous) await recoverOperation(previous)
      const operation = { schemaVersion: 1, kind: 'remove', path: normalizeResourcePath(path, expectedKind), expectedKind: str(expectedKind), stage: 'prepared', ...(operationIdentity ? { operationIdentity } : {}) }
      await operations.write(operation)
      return await execute(operation)
    })
  }

  // Host receipt lookups must use this boundary: a physical rename receipt
  // alone does not prove that organization/assets/Chat projections are ready.
  async function readOperationReceipt(requestId) {
    return serialize(async () => {
      const proof = await resources.readOperationReceipt(requestId)
      if (proof && (proof.schema !== 1 || proof.requestId !== requestId)) throw conflict()
      const previous = await operations.read()
      if (previous?.operationIdentity?.requestId === requestId) await recoverOperation(previous, proof)
      return proof
    })
  }

  return Object.freeze({ recover, rename, remove, readOperationReceipt })
}

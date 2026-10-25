export const MOBILE_SAVE_IMPORT_FORMAT = 'dsh.mobile-save-import'
export const MOBILE_SAVE_IMPORT_VERSION = 1
export const MOBILE_SAVE_IMPORT_CODES = Object.freeze(Object.fromEntries([
  'INVALID', 'RECORD', 'CONFLICT', 'VALIDATION', 'STORE', 'FAILED', 'INTERRUPTED',
  'CLEANUP', 'PUBLICATION_UNKNOWN', 'NOT_PUBLISHED'
].map(name => [name, `TAVERN_MOBILE_IMPORT_${name}`])))
const C = MOBILE_SAVE_IMPORT_CODES
const fail = code => Object.assign(new Error(code), { code })
const idPattern = /^[A-Za-z0-9_-]{1,128}$/
const ticketPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const stages = ['resources', 'history', 'native', 'publish']
const clone = value => JSON.parse(JSON.stringify(value))
function freeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}
function json(value, limit = 16384) {
  let count = 0
  function visit(input, depth) {
    if (++count > 4096 || depth > 12) throw fail(C.INVALID)
    if (typeof input === 'string' && input.length > limit) throw fail(C.INVALID)
    if (input === null || typeof input === 'boolean' || typeof input === 'string') return input
    if (typeof input === 'number' && Number.isFinite(input)) return input
    if (!input || typeof input !== 'object' ||
        (!Array.isArray(input) && Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)) throw fail(C.INVALID)
    const keys = Object.keys(input)
    if (keys.length > 4096 || Object.getOwnPropertySymbols(input).length) throw fail(C.INVALID)
    if (Array.isArray(input) && (input.length !== keys.length || keys.some((key, index) => key !== String(index)))) throw fail(C.INVALID)
    const result = Array.isArray(input) ? [] : {}
    for (const key of keys.sort()) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) throw fail(C.INVALID)
      const descriptor = Object.getOwnPropertyDescriptor(input, key)
      if (!Object.hasOwn(descriptor, 'value')) throw fail(C.INVALID)
      result[key] = visit(descriptor.value, depth + 1)
    }
    return result
  }
  const result = visit(value, 0)
  if (JSON.stringify(result).length > limit) throw fail(C.INVALID)
  return result
}
function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw fail(C.INVALID)
}
function requestOf(input) {
  const value = json(input)
  exact(value, ['requestId', 'ticket', 'digest', 'options'])
  if (typeof value.requestId !== 'string' || !idPattern.test(value.requestId) ||
      typeof value.ticket !== 'string' || !ticketPattern.test(value.ticket) ||
      typeof value.digest !== 'string' || !/^[0-9a-f]{64}$/.test(value.digest)) throw fail(C.INVALID)
  const options = value.options === undefined ? {} : value.options
  exact(options, Object.keys(options || {}))
  return { requestId: value.requestId, ticket: value.ticket, digest: value.digest, options }
}
function targetsOf(input) {
  const value = json(input)
  exact(value, ['chatId', 'sessionId', 'cardPath'])
  if (typeof value.chatId !== 'string' || !idPattern.test(value.chatId) ||
      typeof value.sessionId !== 'string' || !idPattern.test(value.sessionId) ||
      typeof value.cardPath !== 'string' || !/^cards\/[A-Za-z0-9_-]{1,128}\.json$/.test(value.cardPath)) throw fail(C.INVALID)
  return value
}
function validationTombstone(record) {
  const summary = record.summaries?.validate
  return record.phase === 'failed' && record.failure?.code === C.VALIDATION && record.cleanup?.state === 'completed' &&
    Object.keys(record.summaries).length === 1 && summary && typeof summary === 'object' && !Array.isArray(summary) &&
    Object.keys(summary).length === 1 && summary.rejected === true
}
function recordOf(input, requestId) {
  try {
    const value = json(input, 131072)
    const keys = ['format', 'version', 'request', 'targets', 'phase', 'summaries', 'failure', 'cleanup']
    exact(value, keys)
    if (keys.some(key => !Object.hasOwn(value, key)) || value.format !== MOBILE_SAVE_IMPORT_FORMAT ||
        value.version !== MOBILE_SAVE_IMPORT_VERSION ||
        !['planned', 'resources', 'history', 'native', 'published', 'completed', 'failed'].includes(value.phase)) throw fail(C.RECORD)
    const request = requestOf(value.request)
    if (request.requestId !== requestId) throw fail(C.RECORD)
    const targets = targetsOf(value.targets)
    exact(value.summaries, ['validate', ...stages, 'cleanup'])
    if (!Object.hasOwn(value.summaries, 'validate')) throw fail(C.RECORD)
    let missing = false
    for (const stage of stages) {
      if (!Object.hasOwn(value.summaries, stage)) missing = true
      else if (missing) throw fail(C.RECORD)
    }
    const completedStages = { planned: 0, resources: 1, history: 2, native: 3, published: 4 }[value.phase]
    if (completedStages !== undefined && stages.some((stage, index) => Object.hasOwn(value.summaries, stage) !== (index < completedStages))) throw fail(C.RECORD)
    for (const summary of Object.values(value.summaries)) json(summary)
    exact(value.cleanup, ['state'])
    if (!['not-needed', 'pending', 'completed', 'failed', 'blocked'].includes(value.cleanup.state)) throw fail(C.RECORD)
    if (value.phase === 'failed') {
      exact(value.failure, ['code'])
      if (!Object.values(C).includes(value.failure.code) || value.cleanup.state === 'not-needed') throw fail(C.RECORD)
    } else if (value.failure !== null || value.cleanup.state !== 'not-needed') throw fail(C.RECORD)
    // Reserved, terminal no-effects marker; never accept it on a stage-bearing
    // record where skipping publication/ownership checks would be unsafe.
    if (value.summaries.validate?.rejected === true && !validationTombstone(value)) throw fail(C.RECORD)
    return { format: MOBILE_SAVE_IMPORT_FORMAT, version: MOBILE_SAVE_IMPORT_VERSION,
      request, targets, phase: value.phase, summaries: value.summaries, failure: value.failure, cleanup: value.cleanup }
  } catch { throw fail(C.RECORD) }
}
/** Pure validation of an atomically read journal snapshot; no locks, I/O, or callbacks. */
export function validateMobileSaveImportRecord(raw, requestId) { return recordOf(raw, requestId) }

function plan(record) { return freeze({ ...clone(record.request), targets: clone(record.targets) }) }
function cleanupPlan(record) { return freeze({ requestId: record.request.requestId, targets: clone(record.targets) }) }

/** Exports: createMobileSaveImport, MOBILE_SAVE_IMPORT_FORMAT,
 * MOBILE_SAVE_IMPORT_VERSION, MOBILE_SAVE_IMPORT_CODES, validateMobileSaveImportRecord. No default export.
 *
 * Public async API:
 * commit({requestId,ticket,digest,options?}) -> completed record or fixed-code error.
 * query(requestId) -> detached record|null, with NO recovery or side effects.
 * recover(requestId) -> detached completed/failed record|null, never replays stages.
 * recoverAll() -> unique requestId[] from store.list(), after sequential recovery;
 * stops on malformed records or store errors. No deletion/pruning API exists.
 * Duplicate canonical JSON parameters share the original intent/result. Different
 * parameters conflict even after failure. Failed imports never re-run validation,
 * ID allocation, resources, history, native, or publication; duplicate commit may
 * reconcile publication/cleanup, just like explicit recover. Cleanup failures
 * block cleanup retries too; an interrupted pending cleanup may be retried.
 *
 * requestId and chat/session IDs: 1..128 ASCII letters/digits/underscore/hyphen;
 * ticket: lowercase UUID v4; digest: lowercase 64-character SHA-256 hex.
 * options defaults to a plain JSON object; it is not a source/target path API.
 * Each request/summary is <=16,384 JSON characters, depth <=12, <=4,096 nodes;
 * the whole record is <=131,072 characters and <=4,096 nodes. Do NOT put archive
 * bytes, streams, credentials or native history payloads in receipt summaries.
 *
 * Pure callback coordinator; no I/O or automatic recovery at construction.
 * Store contract: read(id)->record|null, write(id,record)->durably atomic promise,
 * list()->requestId[]. read must return null/undefined ONLY for absence, never
 * swallow read/corruption errors as absence. Use ONE live coordinator per store; cross-process locking
 * and atomic fsync/rename belong to the adapter. Records must never be pruned.
 * makeIds({requestId}) is pure and returns fresh {chatId,sessionId,cardPath}; card
 * paths are restricted to cards/SAFE_ID.json. It must not return source targets.
 * All callbacks except makeIds and cleanup receive an immutable plan
 * {requestId,ticket,digest,options,targets}. makeIds runs before validation solely
 * to form this plan, with NO side effects. validate(plan) MUST throw on invalid
 * content and runs before any durable write or effect. Once request/targets are
 * valid, rejection writes a terminal failed tombstone with validate:{rejected:true},
 * failure VALIDATION and cleanup completed. It is queryable and binds parameters
 * across restart; duplicate/recover never validate, probe publication or cleanup.
 * Tombstone write errors remain STORE: a failed/absent write is not represented
 * as a confirmed durable rejection. Malformed requests/targets have no record.
 * All stage callbacks MUST
 * throw on failure, not return an error as a receipt. They must never dispatch a
 * model. resources/history/native/publish(plan) must use
 * exclusive create / ownership checks, never overwrite existing objects, and
 * never dispatch a model. Each returns a small JSON summary (or null).
 * isPublished(plan)->EXACT boolean must check durable visibility and ownership.
 * cleanup({requestId,targets}) is idempotent and MUST verify ownership before
 * deleting. No source ticket, options, incoming archive or source paths are
 * passed to cleanup. The adapter, not this coordinator, enforces filesystem
 * ownership and an atomic publication barrier against concurrent writers.
 */
export function createMobileSaveImport(dependencies = {}) {
  const { store, makeIds, validate, resources, history, native, publish, isPublished, cleanup } = dependencies
  if (!store || ['read', 'write', 'list'].some(key => typeof store[key] !== 'function') ||
      [makeIds, validate, resources, history, native, publish, isPublished, cleanup].some(fn => typeof fn !== 'function')) throw fail(C.INVALID)
  const locks = new Map()
  async function locked(id, action) {
    if (typeof id !== 'string' || !idPattern.test(id)) throw fail(C.INVALID)
    const task = (locks.get(id) || Promise.resolve()).catch(() => {}).then(action)
    locks.set(id, task)
    try { return await task } finally { if (locks.get(id) === task) locks.delete(id) }
  }
  async function read(id) {
    let value
    try { value = await store.read(id) } catch { throw fail(C.STORE) }
    return value == null ? null : recordOf(value, id)
  }
  async function save(record) {
    record = recordOf(record, record.request.requestId)
    try { await store.write(record.request.requestId, clone(record)) } catch { throw fail(C.STORE) }
    return record
  }
  async function visible(record) {
    let result
    try { result = await isPublished(plan(record)) } catch { throw fail(C.PUBLICATION_UNKNOWN) }
    if (typeof result !== 'boolean') throw fail(C.PUBLICATION_UNKNOWN)
    return result
  }
  async function settle(record, reason = C.INTERRUPTED) {
    if (record.phase === 'completed' || validationTombstone(record)) return record
    let published
    try { published = await visible(record) } catch {
      if (record.phase === 'failed' && ['failed', 'completed'].includes(record.cleanup.state)) return record
      return save({ ...record, phase: 'failed', failure: { code: C.PUBLICATION_UNKNOWN }, cleanup: { state: 'blocked' } })
    }
    if (published) return save({ ...record, phase: 'completed', failure: null, cleanup: { state: 'not-needed' } })
    if (record.phase === 'failed' && ['failed', 'completed'].includes(record.cleanup.state)) return record
    record = await save({ ...record, phase: 'failed', failure: { code: record.failure?.code || reason }, cleanup: { state: 'pending' } })
    let summary
    try { summary = json((await cleanup(cleanupPlan(record))) ?? null) } catch {
      return save({ ...record, failure: { code: C.CLEANUP }, cleanup: { state: 'failed' } })
    }
    return save({ ...record, summaries: { ...record.summaries, cleanup: summary }, cleanup: { state: 'completed' } })
  }
  const callbacks = { resources, history, native, publish }
  const api = {
    async commit(input) {
      const request = requestOf(input)
      return locked(request.requestId, async () => {
        const existing = await read(request.requestId)
        if (existing) {
          if (JSON.stringify(existing.request) !== JSON.stringify(request)) throw fail(C.CONFLICT)
          const settled = existing.phase === 'completed' ? existing : await settle(existing)
          if (settled.phase !== 'completed') throw fail(settled.failure.code)
          return clone(settled)
        }
        const targets = targetsOf(await makeIds(freeze({ requestId: request.requestId })))
        let record = { format: MOBILE_SAVE_IMPORT_FORMAT, version: MOBILE_SAVE_IMPORT_VERSION,
          request, targets, phase: 'planned', summaries: {}, failure: null, cleanup: { state: 'not-needed' } }
        try { record.summaries.validate = json((await validate(plan(record))) ?? null) } catch {
          // validate is read-only: no resource/native ownership was acquired.
          // Bind the rejected identity durably without probing or cleaning any
          // possibly conflicting targets. A failed write remains STORE (unknown
          // durability), never a fabricated confirmed VALIDATION outcome.
          await save({ ...record, phase: 'failed', summaries: { validate: { rejected: true } },
            failure: { code: C.VALIDATION }, cleanup: { state: 'completed' } })
          throw fail(C.VALIDATION)
        }
        await save(record)
        try {
          for (const stage of stages) {
            const summary = json((await callbacks[stage](plan(record))) ?? null)
            record = { ...record, phase: stage === 'publish' ? 'published' : stage,
              summaries: { ...record.summaries, [stage]: summary } }
            await save(record)
          }
          if (!await visible(record)) throw fail(C.NOT_PUBLISHED)
          record = { ...record, phase: 'completed' }
          await save(record)
          return clone(record)
        } catch (cause) {
          // An effect (especially publish) may have happened before it threw.
          const reason = Object.values(C).includes(cause?.code) ? cause.code : C.FAILED
          // A receipt write may have succeeded before rejection, or a callback
          // summary may be invalid. Only the validated durable intent is trusted.
          const durable = await read(request.requestId)
          if (!durable) throw fail(C.STORE)
          record = await settle(durable, reason)
          if (record.phase === 'completed') return clone(record)
          throw fail(record.failure.code)
        }
      })
    },
    async recoverAll() {
      let ids
      try { ids = await store.list() } catch { throw fail(C.STORE) }
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !idPattern.test(id))) throw fail(C.RECORD)
      const unique = [...new Set(ids)]
      for (const id of unique) await api.recover(id)
      return unique
    },
    async recover(requestId) {
      return locked(requestId, async () => {
        const record = await read(requestId)
        return record ? clone(await settle(record)) : null
      })
    },
    async query(requestId) { return locked(requestId, async () => clone(await read(requestId) ?? null)) }
  }
  return Object.fromEntries(Object.entries(api).map(([name, method]) => [name, async (...args) => {
    try { return await method(...args) } catch (cause) {
      throw fail(Object.values(C).includes(cause?.code) ? cause.code : C.FAILED)
    }
  }]))
}

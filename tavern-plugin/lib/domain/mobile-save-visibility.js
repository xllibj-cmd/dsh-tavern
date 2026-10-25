import { validateMobileSaveImportRecord } from './mobile-save-import.js'

const fail = code => Object.assign(new Error(code), { code })
const INVALID = 'TAVERN_MOBILE_SAVE_VISIBILITY_INVALID'
const DENIED = 'TAVERN_MOBILE_SAVE_NOT_VISIBLE'
const reservedSession = id => typeof id === 'string' && id.startsWith('session-mobile-')
const reservedPath = path => typeof path === 'string' && /^(?:cards|worldbooks)\/mobile-chat-mobile-/.test(path)
const bookPath = targets => 'worldbooks/mobile-' + targets.chatId + '.json'
const planOf = record => ({ requestId: record.request.requestId, digest: record.request.digest, targets: record.targets })
const abort = signal => signal?.throwIfAborted()
function idsOfRow(row) {
  if (typeof row === 'string') return [row]
  if (!row || typeof row.sessionId !== 'string') throw fail(INVALID)
  return [row.sessionId, ...(typeof row.parentSessionId === 'string' ? [row.parentSessionId] : [])]
}
function pathOf(row) { const path = typeof row === 'string' ? row : row?.path; if (typeof path !== 'string') throw fail(INVALID); return path }

/** Read-only visibility over atomic durable journal snapshots. NEVER query() or
 * any transaction lock. Caller supplies a validated owner companion lookup:
 * hasReservation(plan, kind='session'|'card'|'book', signal?) -> exact boolean.
 * awaitReady is an optional startup/recovery barrier, NOT the active commit tail.
 * Each batch scans list/read once; no stale positive/negative visibility cache.
 * Unknown/corrupt reserved sessions fail closed. Only prepared noncompleted
 * reservations hide resources; a no-owner validation tombstone hides nothing.
 * Ordinary non-reserved IDs/paths bypass I/O. Errors/aborts never grant access.
 */
export function createMobileSaveVisibility({ store, hasReservation, awaitReady = async () => {} } = {}) {
  if (!store || typeof store.read !== 'function' || typeof store.list !== 'function' || typeof hasReservation !== 'function' || typeof awaitReady !== 'function') throw fail(INVALID)
  async function snapshot(signal) {
    abort(signal); await awaitReady(signal); abort(signal)
    const ids = await store.list(signal)
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))) throw fail(INVALID)
    const records = []
    for (const id of new Set(ids)) {
      abort(signal)
      const raw = await store.read(id, signal)
      abort(signal)
      // A concurrent atomic creation/removal may yield absence, never partial JSON.
      if (raw != null) records.push(validateMobileSaveImportRecord(raw, id))
    }
    return records
  }
  async function sessionMask(ids, signal) {
    const wanted = new Set(ids.filter(reservedSession)), visible = new Set(), hidden = new Set()
    if (!wanted.size) { abort(signal); return () => true }
    for (const record of await snapshot(signal)) {
      const id = record.targets.sessionId
      if (!wanted.has(id)) continue
      const owner = await hasReservation(planOf(record), 'session', signal)
      abort(signal)
      if (owner !== true) continue
      if (record.phase === 'completed') visible.add(id)
      else hidden.add(id)
    }
    return id => !reservedSession(id) || (visible.has(id) && !hidden.has(id))
  }
  async function pathMask(paths, signal) {
    const wanted = new Set(paths.filter(reservedPath)), hidden = new Set()
    if (!wanted.size) { abort(signal); return () => true }
    for (const record of await snapshot(signal)) {
      if (record.phase === 'completed') continue
      for (const [kind,path] of [['card',record.targets.cardPath],['book',bookPath(record.targets)]]) {
        if (wanted.has(path) && await hasReservation(planOf(record), kind, signal) === true) hidden.add(path)
        abort(signal)
      }
    }
    return path => !hidden.has(path)
  }
  const api = {
    async sessionVisible(id, signal) {
      if (typeof id !== 'string') throw fail(INVALID)
      return (await sessionMask([id], signal))(id)
    },
    async resourceVisible(path, signal) {
      if (typeof path !== 'string') throw fail(INVALID)
      return (await pathMask([path], signal))(path)
    },
    async filterSessions(rows, signal) {
      if (!Array.isArray(rows)) throw fail(INVALID)
      const ids = rows.map(idsOfRow), mask = await sessionMask(ids.flat(), signal)
      return rows.filter((_row,index) => ids[index].every(mask))
    },
    async filterPaths(rows, signal) {
      if (!Array.isArray(rows)) throw fail(INVALID)
      const paths = rows.map(pathOf), mask = await pathMask(paths, signal)
      return rows.filter((_row,index) => mask(paths[index]))
    }
  }
  return Object.freeze(api)
}

const addressed = ['resolveAgent','inspect','create','selectModel','rename','fork','prompt','attachment','updateQueue','cancel','page','projections','openWorkspacePath']
function requestIds(value) {
  if (typeof value === 'string') return [value]
  if (!value || typeof value !== 'object') return []
  const ids = []
  for (const key of ['sessionId','parentSessionId','childSessionId']) if (typeof value[key] === 'string') ids.push(value[key])
  if (value.address && typeof value.address === 'object') {
    for (const key of ['sessionId','parentSessionId','childSessionId']) if (typeof value.address[key] === 'string') ids.push(value.address[key])
  }
  return [...new Set(ids)]
}
const signalOf = args => args.find(value => typeof AbortSignal !== 'undefined' && value instanceof AbortSignal)

/** Instance-only controller guard. Pass the visibility object for batched scans,
 * or a sessionVisible(id,signal) function. All original arguments and receiver
 * are retained (including AbortSignal and any future trailing arguments).
 * Ordinary sync methods stay synchronous. Addressed imported sync methods may
 * return promises, which the Remote carrier awaits. follow/control stay iterables.
 * Pinned control baseline queues/jobs/projections and sessionId frames supported;
 * unknown baseline fields or unaddressed frames fail closed, never leak raw data.
 * Install before admitting requests. Restore LIFO; disposer compares OWN raw
 * descriptors, not Cordis contextual method reads. It is idempotent and refuses
 * to overwrite a replacement installed by another owner. No ctx/global patch.
 */
export function installMobileSaveVisibility(controller, visibility) {
  const visible = typeof visibility === 'function' ? visibility : visibility?.sessionVisible
  if (!controller || typeof visible !== 'function') throw fail(INVALID)
  async function filter(rows, signal) {
    abort(signal)
    if (typeof visibility?.filterSessions === 'function') return visibility.filterSessions(rows, signal)
    const selected = []
    for (const row of rows) {
      let allowed = true
      for (const id of idsOfRow(row)) if (reservedSession(id) && await visible.call(visibility,id,signal) !== true) allowed = false
      abort(signal)
      if (allowed) selected.push(row)
    }
    return selected
  }
  async function admit(ids, signal) {
    abort(signal)
    if ((await filter(ids,signal)).length !== ids.length) throw fail(DENIED)
    abort(signal)
  }
  function wrapper(name, original) {
    if (name === 'list' || name === 'search') return async function (...args) {
      const signal = signalOf(args); abort(signal)
      const result = await Reflect.apply(original,this,args)
      if (!result || !Array.isArray(result.items)) throw fail(INVALID)
      return { ...result, items: await filter(result.items,signal) }
    }
    if (name === 'control') return function (...args) {
      const self = this, signal = signalOf(args)
      return (async function* () {
        abort(signal)
        for await (const frame of Reflect.apply(original,self,args)) {
          abort(signal)
          if (frame?.type === 'baseline') {
            const value = frame.value
            if (!value || typeof value !== 'object' || Object.keys(value).some(key => !['queues','jobs','projections'].includes(key))) throw fail(INVALID)
            const ids = new Set()
            for (const map of Object.values(value)) {
              if (!map || typeof map !== 'object' || Array.isArray(map)) throw fail(INVALID)
              for (const id of Object.keys(map)) ids.add(id)
            }
            const allowed = new Set(await filter([...ids],signal)), filtered = {}
            for (const [key,map] of Object.entries(value)) filtered[key] = Object.fromEntries(Object.entries(map).filter(([id]) => allowed.has(id)))
            yield { ...frame, value: filtered }
          } else {
            if (typeof frame?.sessionId !== 'string') throw fail(INVALID)
            if ((await filter([frame.sessionId],signal)).length) yield frame
          }
        }
      })()
    }
    if (name === 'follow') return function (...args) {
      const self = this, signal = signalOf(args), ids = requestIds(args[0])
      return (async function* () {
        await admit(ids,signal)
        for await (const frame of Reflect.apply(original,self,args)) { abort(signal); yield frame }
      })()
    }
    return function (...args) {
      const ids = requestIds(args[0]), signal = signalOf(args)
      abort(signal)
      if (!ids.some(reservedSession)) return Reflect.apply(original,this,args)
      const self = this
      return admit(ids,signal).then(() => Reflect.apply(original,self,args))
    }
  }
  const entries = []
  // Resolve only the reviewed public surface, never enumerate secret/private
  // service accessors. Preflight every descriptor before changing any method.
  for (const name of ['list','search','control','follow',...addressed]) {
    const original = controller[name]
    if (typeof original !== 'function') continue
    const descriptor = Object.getOwnPropertyDescriptor(controller,name)
    if (descriptor?.configurable === false) throw fail(INVALID)
    entries.push({ name, descriptor, installed: wrapper(name,original) })
  }
  const applied = []
  function restore(entry) {
    if (entry.descriptor) Object.defineProperty(controller,entry.name,entry.descriptor)
    else if (!Reflect.deleteProperty(controller,entry.name)) throw fail(INVALID)
  }
  try {
    for (const entry of entries) {
      Object.defineProperty(controller,entry.name,{value:entry.installed,writable:true,configurable:true,enumerable:entry.descriptor?.enumerable ?? false})
      applied.push(entry)
    }
  } catch (cause) {
    for (const entry of applied.reverse()) restore(entry)
    throw cause
  }
  let disposed = false
  return () => {
    if (disposed) return
    for (const entry of entries) if (Object.getOwnPropertyDescriptor(controller,entry.name)?.value !== entry.installed) throw fail('TAVERN_MOBILE_SAVE_VISIBILITY_CHANGED')
    for (const entry of [...entries].reverse()) restore(entry)
    disposed = true
  }
}

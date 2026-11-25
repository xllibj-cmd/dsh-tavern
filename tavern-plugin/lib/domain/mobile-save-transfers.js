import { MOBILE_CARD_ARCHIVE_FILENAME, MOBILE_CARD_ARCHIVE_LIMIT } from './mobile-card-archive.js'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, lstat, open, readdir, rename, unlink, chmod } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'

export const MOBILE_SAVE_TRANSFER_MAX_BYTES = 50 * 1024 * 1024
export const MOBILE_SAVE_TRANSFER_TTL_MS = 15 * 60 * 1000
export const MOBILE_SAVE_TRANSFER_CODES = Object.freeze({
  AUTH: 'TAVERN_MOBILE_TRANSFER_AUTH', INVALID: 'TAVERN_MOBILE_TRANSFER_INVALID',
  NOT_FOUND: 'TAVERN_MOBILE_TRANSFER_NOT_FOUND', DIRECTION: 'TAVERN_MOBILE_TRANSFER_DIRECTION',
  STATE: 'TAVERN_MOBILE_TRANSFER_STATE', EXPIRED: 'TAVERN_MOBILE_TRANSFER_EXPIRED',
  LIMIT: 'TAVERN_MOBILE_TRANSFER_LIMIT', ABORTED: 'TAVERN_MOBILE_TRANSFER_ABORTED',
  CANCELLED: 'TAVERN_MOBILE_TRANSFER_CANCELLED', IO: 'TAVERN_MOBILE_TRANSFER_IO',
  INTERRUPTED: 'TAVERN_MOBILE_TRANSFER_INTERRUPTED', CLOSED: 'TAVERN_MOBILE_TRANSFER_CLOSED'
})
const C = MOBILE_SAVE_TRANSFER_CODES
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const error = code => Object.assign(new Error(code), { code })
const staticDownloadLimits = new Map([
  ['dsh-tavern-system-prompts.json', 1024 * 1024],
  [MOBILE_CARD_ARCHIVE_FILENAME, MOBILE_CARD_ARCHIVE_LIMIT]
])
const validFilename = (name, direction) => typeof name === 'string' && name.length <= 200 &&
  !/[\/\\:\x00-\x1f\x7f]/u.test(name) && (name.endsWith('.dshsave') || direction === 'download' && staticDownloadLimits.has(name))
const snapshot = ({ ownsFile, ...record }) => ({ ...record })

/** Dedicated private root, ONE live factory per root (no multi-process writers).
 * All transfer methods are async; creation returns a UUID string. authorize(context,
 * {action,ticket?,direction?}) must return exactly true (sync or async).
 * No context, request headers, external paths or content are stored in records.
 * ready means bytes are durable, NOT that archive content is valid or imported.
 * createUpload(context), createDownload({bytes,filename}, context) -> ticket.
 * receive(ticket, Readable, context), status/cancel/markImported(ticket, context)
 * -> metadata. openUpload/openDownload(ticket, context) -> {...metadata,stream}.
 * Caller must pipe/destroy returned streams, authenticate EACH HTTP request,
 * and only markImported after its own successful validation/import transaction.
 * bytes counts successfully written body bytes; total is absent until ready.
 * Download status describes the stored artifact, never HTTP delivery progress.
 * Methods and startup check expiry; unref timers also reap idle owned files.
 * Files are root/UUID.json and root/UUID.bin; filenames are display-only.
 * No URI, URL, external file path, archive parser, or import logic is accepted.
 * close() -> Promise<void> is a LOCAL lifecycle operation (no authorization and
 * no HTTP route). It permanently rejects new transfer calls with CLOSED from
 * invocation onward; repeated calls return the same promise. Await it BEFORE
 * releasing profile ownership or constructing the next factory for this root.
 * It clears timers, destroys active request/read streams, awaits initialization,
 * in-flight operations, writer/file closure and already-dispatched expiry work.
 * It does not cancel tickets or delete persisted data. Interrupted receives
 * reject CLOSED and retain their receiving record/bytes for startup recovery;
 * ready artifacts remain usable by the next owner until normal expiry/import.
 * Calls admitted before close may finish their existing durable operation;
 * no old-factory filesystem work remains after the close promise resolves.
 */
export function createMobileSaveTransfers({ root, now = Date.now, maxBytes = MOBILE_SAVE_TRANSFER_MAX_BYTES, authorize } = {}) {
  if (typeof root !== 'string' || !root || typeof now !== 'function' || typeof authorize !== 'function' ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MOBILE_SAVE_TRANSFER_MAX_BYTES) throw error(C.INVALID)
  const directory = resolve(root)
  const records = new Map()
  const locks = new Map()
  const writers = new Map()
  const readers = new Map()
  const timers = new Map()
  const active = new Set()
  let closing = false
  let closePromise
  function assertOpen() { if (closing) throw error(C.CLOSED) }
  function schedule(record) {
    if (closing || ['cancelled', 'expired', 'imported', 'failed'].includes(record.phase)) return
    const timer = setTimeout(() => {
      timers.delete(record.ticket)
      locked(record.ticket, () => expire(record)).catch(() => {})
    }, Math.max(1, record.expiresAt - now()))
    timer.unref()
    timers.set(record.ticket, timer)
  }
  async function stop(record) {
    clearTimeout(timers.get(record.ticket)); timers.delete(record.ticket)
    writers.get(record.ticket)?.request.destroy()
    await Promise.all([...readers.get(record.ticket) || []].map(stream => new Promise(resolve => {
      if (stream.closed) return resolve()
      stream.once('close', resolve)
      stream.destroy()
    })))
  }
  async function expire(record) {
    if (closing || now() < record.expiresAt || ['expired', 'cancelled', 'imported'].includes(record.phase)) return
    record.phase = 'expired'; record.errorCode = C.EXPIRED
    await persist(record)
    await stop(record)
    if (!writers.has(record.ticket)) await removeBytes(record)
  }
  function live(record) { if (record.phase === 'expired') throw error(C.EXPIRED) }
  async function locked(ticket, operation) {
    const previous = locks.get(ticket) || Promise.resolve()
    const current = previous.catch(() => {}).then(operation)
    locks.set(ticket, current)
    try { return await current } finally { if (locks.get(ticket) === current) locks.delete(ticket) }
  }
  async function removeBytes(record) {
    if (!record.ownsFile) return
    await unlink(file(record.ticket, 'bin')).catch(e => { if (e.code !== 'ENOENT') throw e })
  }
  const file = (ticket, suffix) => join(directory, `${ticket}.${suffix}`)
  async function persist(record) {
    const temp = file(record.ticket, `${randomUUID()}.tmp`)
    let handle
    try {
      handle = await open(temp, 'wx', 0o600)
      await handle.writeFile(JSON.stringify(record))
      await handle.sync()
      await handle.close(); handle = null
      await rename(temp, file(record.ticket, 'json'))
      const dir = await open(directory, 'r')
      try { await dir.sync() } finally { await dir.close() }
    } finally {
      if (handle) await handle.close()
      await unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e })
    }
  }
  const initialized = (async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (!(await lstat(directory)).isDirectory()) throw error(C.IO)
    await chmod(directory, 0o700)
    for (const name of await readdir(directory)) {
      if (!name.endsWith('.json') || !uuid.test(name.slice(0, -5))) continue
      const handle = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW)
      let record
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size > 4096) throw error(C.IO)
        const value = JSON.parse(await handle.readFile('utf8'))
        const keys = ['ticket', 'direction', 'phase', 'bytes', 'filename', 'createdAt', 'expiresAt', 'ownsFile', 'total', 'sha256', 'errorCode']
        if (Object.keys(value).some(key => !keys.includes(key))) throw error(C.IO)
        record = Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]))
        if (record.ticket !== name.slice(0, -5) || !['upload', 'download'].includes(record.direction) ||
            !['pending', 'receiving', 'writing', 'ready', 'failed', 'cancelled', 'expired', 'imported'].includes(record.phase) ||
            !Number.isSafeInteger(record.bytes) || record.bytes < 0 || record.bytes > MOBILE_SAVE_TRANSFER_MAX_BYTES ||
            !Number.isSafeInteger(record.createdAt) || !Number.isSafeInteger(record.expiresAt) ||
            record.expiresAt - record.createdAt !== MOBILE_SAVE_TRANSFER_TTL_MS ||
            !validFilename(record.filename, record.direction) ||
            record.bytes > (staticDownloadLimits.get(record.filename) ?? MOBILE_SAVE_TRANSFER_MAX_BYTES) ||
            (record.ownsFile !== undefined && typeof record.ownsFile !== 'boolean') ||
            (record.errorCode !== undefined && !Object.values(C).includes(record.errorCode))) throw error(C.IO)
      } finally { await handle.close() }
      if (closing) break
      records.set(record.ticket, record)
      if (['receiving', 'writing'].includes(record.phase)) {
        record.phase = 'failed'; record.errorCode = C.INTERRUPTED
        delete record.total; delete record.sha256
        await removeBytes(record)
        await persist(record)
      } else if (['failed', 'cancelled', 'expired', 'imported'].includes(record.phase)) {
        await removeBytes(record)
      }
      await expire(record)
      if (record.phase === 'ready') {
        let data
        try {
          if (record.ownsFile !== true || record.total !== record.bytes || !/^[0-9a-f]{64}$/.test(record.sha256)) throw error(C.IO)
          data = await open(file(record.ticket, 'bin'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
          const info = await data.stat()
          if (!info.isFile() || info.nlink !== 1 || info.size !== record.total) throw error(C.IO)
          const hash = createHash('sha256')
          for await (const chunk of data.createReadStream({ autoClose: false })) hash.update(chunk)
          if (hash.digest('hex') !== record.sha256) throw error(C.IO)
        } catch {
          if (data) { await data.close(); data = null }
          record.phase = 'failed'; record.errorCode = C.IO
          delete record.total; delete record.sha256
          await removeBytes(record)
          await persist(record)
        } finally { if (data) await data.close() }
      }
      schedule(record)
    }
  })()
  // Prevent an unhandled rejection if initialization fails before the first call.
  initialized.catch(() => {})
  async function allowed(action, ticket, context, direction) {
    let accepted = false
    try { accepted = await authorize(context, { action, ticket, direction }) } catch { /* fail closed */ }
    assertOpen()
    if (accepted !== true) throw error(C.AUTH)
    try { await initialized } catch { throw error(C.IO) }
    assertOpen()
  }
  async function get(ticket, action, context, direction) {
    await allowed(action, ticket, context, direction)
    if (typeof ticket !== 'string' || !uuid.test(ticket)) throw error(C.INVALID)
    const record = records.get(ticket)
    if (!record) throw error(C.NOT_FOUND)
    if (direction && record.direction !== direction) throw error(C.DIRECTION)
    await locked(ticket, () => expire(record))
    if (record.phase === 'expired') await writers.get(ticket)?.done
    return record
  }
  async function openBytes(ticket, context, direction, action) {
    const record = await get(ticket, action, context, direction)
    return locked(ticket, async () => {
      assertOpen()
      await expire(record)
      live(record)
      if (record.phase !== 'ready') throw error(C.STATE)
      const handle = await open(file(ticket, 'bin'), constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.nlink !== 1 || info.size !== record.total) throw error(C.IO)
        // Even if a trusted local writer accidentally appends later, never
        // disclose bytes beyond this ticket's published artifact.
        let stream
        if (record.total === 0) { await handle.close(); stream = Readable.from([]) }
        else stream = handle.createReadStream({ start: 0, end: record.total - 1 })
        const set = readers.get(ticket) || new Set()
        set.add(stream); readers.set(ticket, set)
        stream.once('close', () => { set.delete(stream); if (!set.size) readers.delete(ticket) })
        return { ...snapshot(record), stream }
      } catch (cause) { await handle.close(); throw cause }
    })
  }
  const api = {
    async createDownload({ bytes, filename } = {}, context) {
      await allowed('createDownload', undefined, context, 'download')
      if (!(bytes instanceof Uint8Array) || !validFilename(filename, 'download')) throw error(C.INVALID)
      if (bytes.byteLength > Math.min(maxBytes, staticDownloadLimits.get(filename) ?? maxBytes)) throw error(C.LIMIT)
      const data = Buffer.from(bytes)
      const stamp = now()
      const record = { ticket: randomUUID(), direction: 'download', phase: 'writing', bytes: 0,
        filename, createdAt: stamp, expiresAt: stamp + MOBILE_SAVE_TRANSFER_TTL_MS }
      await persist(record)
      records.set(record.ticket, record)
      schedule(record)
      let handle
      try {
        handle = await open(file(record.ticket, 'bin'), 'wx', 0o600)
        record.ownsFile = true
        await persist(record)
        await handle.writeFile(data)
        await handle.sync()
        await handle.close(); handle = null
        if ((await lstat(file(record.ticket, 'bin'))).size !== data.length) throw error(C.IO)
        const ready = { ...record, bytes: data.length, total: data.length,
          sha256: createHash('sha256').update(data).digest('hex'), phase: 'ready' }
        await persist(ready)
        Object.assign(record, ready)
        return record.ticket
      } catch {
        if (handle) await handle.close()
        await removeBytes(record)
        record.phase = 'failed'; record.errorCode = C.IO
        delete record.total; delete record.sha256
        await persist(record)
        throw error(C.IO)
      }
    },
    async openDownload(ticket, context) { return openBytes(ticket, context, 'download', 'openDownload') },
    async createUpload(context) {
      await allowed('createUpload', undefined, context, 'upload')
      const stamp = now()
      const record = { ticket: randomUUID(), direction: 'upload', phase: 'pending', bytes: 0,
        filename: 'save.dshsave', createdAt: stamp, expiresAt: stamp + MOBILE_SAVE_TRANSFER_TTL_MS }
      await persist(record)
      records.set(record.ticket, record)
      schedule(record)
      return record.ticket
    },
    async receive(ticket, request, context) {
      // IncomingMessage may error while authorization/fsync is awaiting. Merely
      // listening does not consume a byte or grant authorization.
      const observeError = () => {}
      request?.on?.('error', observeError)
      try {
        const record = await get(ticket, 'receive', context, 'upload')
        const writer = await locked(ticket, async () => {
          assertOpen()
          await expire(record)
          live(record)
          if (record.phase !== 'pending') throw error(C.STATE)
          if (!request || typeof request[Symbol.asyncIterator] !== 'function' || typeof request.destroy !== 'function') throw error(C.INVALID)
          record.phase = 'receiving'
          await persist(record)
          let finish
          const done = new Promise(resolve => { finish = resolve })
          const writer = { request, done, finish }
          writers.set(ticket, writer)
          return writer
        })
        let handle
        const hash = createHash('sha256')
        try {
          await locked(ticket, async () => {
            assertOpen()
            await expire(record)
            if (record.phase !== 'receiving') throw error(record.errorCode || C.STATE)
            handle = await open(file(ticket, 'bin'), 'wx', 0o600)
            record.ownsFile = true
            await persist(record)
          })
          for await (const chunk of request) {
            await locked(ticket, async () => {
              assertOpen()
              await expire(record)
              if (record.phase !== 'receiving') throw error(record.errorCode || C.STATE)
              if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) throw error(C.INVALID)
              if (record.bytes + chunk.byteLength > maxBytes) throw error(C.LIMIT)
              await handle.writeFile(chunk)
              hash.update(chunk)
              record.bytes += chunk.byteLength
            })
          }
          await locked(ticket, async () => {
            assertOpen()
            await expire(record)
            if (record.phase !== 'receiving') throw error(record.errorCode || C.STATE)
            if (request.aborted || request.complete === false) throw error(C.ABORTED)
            if ((await handle.stat()).size !== record.bytes) throw error(C.IO)
            await handle.sync()
            await handle.close(); handle = null
            const ready = { ...record, total: record.bytes, sha256: hash.digest('hex'), phase: 'ready' }
            await persist(ready)
            Object.assign(record, ready)
          })
          return snapshot(record)
        } catch (cause) {
          if (handle) { await handle.close(); handle = null }
          if (closing) throw error(C.CLOSED)
          const failure = await locked(ticket, async () => {
            await removeBytes(record)
            if (record.phase === 'receiving') {
              record.phase = 'failed'
              record.errorCode = Object.values(C).includes(cause.code) ? cause.code :
                (request.errored || request.destroyed ? C.ABORTED : C.IO)
            }
            delete record.total
            delete record.sha256
            await persist(record)
            return record.errorCode || C.IO
          })
          throw error(failure)
        } finally {
          writers.delete(ticket)
          writer.finish()
        }
      } finally { request?.off?.('error', observeError) }
    },
    // Call ONLY after the caller's validation and import transaction have committed.
    async markImported(ticket, context) {
      const record = await get(ticket, 'markImported', context, 'upload')
      return locked(ticket, async () => {
        assertOpen()
        await expire(record)
        live(record)
        if (record.phase === 'imported') return snapshot(record)
        if (record.phase !== 'ready') throw error(C.STATE)
        const imported = { ...record, phase: 'imported' }
        await persist(imported)
        Object.assign(record, imported)
        await stop(record)
        await removeBytes(record)
        return snapshot(record)
      })
    },
    async cancel(ticket, context) {
      const record = await get(ticket, 'cancel', context)
      await locked(ticket, async () => {
        assertOpen()
        if (['cancelled', 'expired', 'imported'].includes(record.phase)) return
        record.phase = 'cancelled'
        record.errorCode = C.CANCELLED
        await persist(record)
        await stop(record)
        if (!writers.has(ticket)) await removeBytes(record)
      })
      await writers.get(ticket)?.done
      return snapshot(record)
    },
    async status(ticket, context) { return snapshot(await get(ticket, 'status', context)) },
    async openUpload(ticket, context) { return openBytes(ticket, context, 'upload', 'openUpload') }
  }
  // Lifecycle is local ownership management, NOT an HTTP-facing operation:
  // it does not authorize, expire, cancel, import, or remove persisted bytes.
  function close() {
    if (closePromise) return closePromise
    closing = true
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    closePromise = Promise.resolve().then(async () => {
      const shutdowns = new Map()
      function halt(stream) {
        if (!stream || typeof stream.destroy !== 'function' || typeof stream.once !== 'function' || shutdowns.has(stream)) return
        const done = new Promise(resolve => {
          if (stream.closed) return resolve()
          const observeError = () => {}
          stream.on('error', observeError)
          stream.once('close', () => { stream.off('error', observeError); resolve() })
          stream.destroy()
        })
        shutdowns.set(stream, done)
      }
      function haltActive() {
        for (const operation of active) halt(operation.request)
        for (const writer of writers.values()) halt(writer.request)
        for (const streams of readers.values()) for (const stream of streams) halt(stream)
      }
      haltActive()
      await initialized.catch(() => {})
      // Include already-dispatched expiry callbacks and operations that were
      // awaiting authorization, filesystem I/O or a per-ticket lock at close.
      do {
        haltActive()
        await Promise.allSettled([...active].map(operation => operation.done).concat(
          [...locks.values()], [...shutdowns.values()]))
      } while (active.size || locks.size || writers.size || readers.size)
    })
    return closePromise
  }
  // Filesystem errors never leak private paths, auth data, or transport messages.
  return { close, ...Object.fromEntries(Object.entries(api).map(([name, method]) => [name, (...args) => {
    if (closing) return Promise.reject(error(C.CLOSED))
    const operation = { request: name === 'receive' ? args[1] : null }
    active.add(operation)
    operation.done = (async () => {
      try { return await method(...args) } catch (cause) {
        throw error(Object.values(C).includes(cause?.code) ? cause.code : C.IO)
      }
    })().finally(() => active.delete(operation))
    return operation.done
  }])) }
}

import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rm, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'

const FORMAT = 'dsh.mobile-save-import-owner'
const fail = name => Object.assign(new Error(`TAVERN_MOBILE_IMPORT_${name}`), { code: `TAVERN_MOBILE_IMPORT_${name}` })
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a],[b]) => a.localeCompare(b))) : item)
const equal = (a, b) => canonical(a) === canonical(b)
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const ownKeys = (value, expected) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join() === [...expected].sort().join()
const targetsOf = value => ({ chatId: value.chatId, sessionId: value.sessionId, cardPath: value.cardPath })
const ownerName = '.mobile-save-import-owner.json'
const keys = { card: ['cardWorking', 'cardOriginal'], book: ['bookWorking', 'bookOriginal'] }
async function info(path) { try { return await lstat(path) } catch (e) { if (e.code === 'ENOENT') return null; throw e } }
async function proof(path, key) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 50 * 1024 * 1024) throw fail('OWNERSHIP')
    const hash = createHash('sha256')
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk)
    return { key, dev: String(stat.dev), ino: String(stat.ino), size: stat.size, sha256: hash.digest('hex') }
  } finally { await handle.close() }
}

/** Profile-local companion to createMobileSaveImport. ONE import at a time.
 * store.read/write(id, record) MUST preserve errors and write durably/atomically.
 * paths({targets,cardKind}) is TRUSTED and derives all physical paths; no paths
 * from a request or persisted receipt are ever used as filesystem addresses.
 * createResource/createNative journal pending BEFORE effects. Library files
 * without durable per-file receipts are NEVER guessed owned after a crash.
 * Native directory creation is exclusive, with a fsynced nonce owner marker.
 * Cleanup first checks activity, publication and ALL target ownership; a mismatch
 * leaves everything intact. It unlinks exact receipted files, never same-stem
 * originals/recovery files. A fully proved sessions-only/index-only publication
 * reports isPublished=false and recovery removes ONLY its own partial registry
 * entries/bytes. Complete publication is never cleaned; conflicting mappings,
 * aliases or incomplete proofs are retained. No model/resource/native replay.
 * Partial unreceipted artifacts require manual review.
 * attach(plan)->true means durably attached; false/throw leaves a persistent
 * workspace pending task. repairWorkspace never rolls back a published game.
 * hasReservation(plan, kind?, signal?) validates the owner via load; it never
 * trusts a raw journal target or requires immutable file proofs just to reserve
 * a name. book is reserved only when prepare declared hasBook=true.
 * No model dispatch, credential/config access, source reads, or archive deletion.
 */
export function createMobileSaveImportAdapter({ store, paths, readChat, readLinks, readIndex, isActive, removeChat, unbind, detach, attach }) {
  function checkPlan(plan) {
    const t = plan?.targets
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(plan?.requestId || '') || !t ||
        typeof t.chatId !== 'string' || !t.chatId.startsWith('chat-mobile-') || !uuid.test(t.chatId.slice('chat-mobile-'.length)) ||
        typeof t.sessionId !== 'string' || !t.sessionId.startsWith('session-mobile-') || !uuid.test(t.sessionId.slice('session-mobile-'.length)) ||
        t.cardPath !== `cards/mobile-${t.chatId}.json`) throw fail('OWNERSHIP')
  }
  function addresses(record) {
    const result = paths({ targets: record.targets, cardKind: record.cardKind })
    const names = [...keys.card, ...keys.book, 'nativeDirectory', 'nativeFile']
    if (names.some(key => typeof result[key] !== 'string' || !isAbsolute(result[key])) ||
        new Set(names.map(key => result[key])).size !== names.length || dirname(result.nativeFile) !== result.nativeDirectory) throw fail('OWNERSHIP')
    return result
  }
  async function load(plan) {
    checkPlan(plan)
    const record = await store.read(plan.requestId)
    if (record == null) return null
    const allowed = ['format','version','requestId','digest','targets','cardKind','hasBook','resources','native','workspace']
    if (Object.keys(record).some(key => !allowed.includes(key)) || allowed.some(key => !Object.hasOwn(record,key)) ||
        record.format !== FORMAT || record.version !== 1 || record.requestId !== plan.requestId ||
        !equal(targetsOf(record.targets), targetsOf(plan.targets)) || Object.keys(record.targets).length !== 3 ||
        !/^[0-9a-f]{64}$/.test(record.digest) || (plan.digest !== undefined && record.digest !== plan.digest) ||
        !['text','png'].includes(record.cardKind) || typeof record.hasBook !== 'boolean' ||
        !record.resources || Object.keys(record.resources).sort().join() !== 'book,card' ||
        !ownKeys(record.workspace,['state','errorCode']) || !['pending','attached'].includes(record.workspace.state) ||
        ![null,'TAVERN_MOBILE_IMPORT_WORKSPACE_PENDING','TAVERN_MOBILE_IMPORT_PUBLICATION_INCOMPLETE'].includes(record.workspace.errorCode) ||
        !ownKeys(record.native,['phase','nonce','dev','ino']) || !['new','pending','owned'].includes(record.native.phase) || !uuid.test(record.native.nonce || '') ||
        !((record.native.phase !== 'owned' && record.native.dev === null && record.native.ino === null) ||
          (typeof record.native.dev === 'string' && /^\d+$/.test(record.native.dev) && typeof record.native.ino === 'string' && /^\d+$/.test(record.native.ino)))) throw fail('OWNERSHIP')
    for (const kind of ['card','book']) {
      const row = record.resources[kind]
      if (!row || Object.keys(row).sort().join() !== 'phase,proofs' || !['new','pending','owned'].includes(row.phase) || !Array.isArray(row.proofs) ||
          (row.phase === 'owned' ? row.proofs.length !== 2 : row.proofs.length !== 0)) throw fail('OWNERSHIP')
      for (const [index,p] of row.proofs.entries()) {
        if (Object.keys(p).sort().join() !== 'dev,ino,key,sha256,size' || p.key !== keys[kind][index] ||
            !/^\d+$/.test(p.dev) || !/^\d+$/.test(p.ino) || !Number.isSafeInteger(p.size) || p.size < 0 ||
            !/^[0-9a-f]{64}$/.test(p.sha256)) throw fail('OWNERSHIP')
      }
    }
    addresses(record)
    return structuredClone(record)
  }
  async function save(record) { await store.write(record.requestId, structuredClone(record)); return record }
  function chatOwned(chat, record) {
    return chat && chat.id === record.targets.chatId && chat.sessionId === record.targets.sessionId &&
      chat.cardPath === record.targets.cardPath && chat.mobileSaveImport?.requestId === record.requestId && chat.mobileSaveImport?.digest === record.digest
  }
  async function publication(plan) {
    const links = await readLinks(), index = await readIndex()
    const rows = (index.chats || []).filter(row => row.id === plan.targets.chatId)
    return { linked: links[plan.targets.sessionId] === plan.targets.chatId,
      indexed: rows.length > 0,
      cardMatches: rows.length === 1 && rows[0].cardPath === plan.targets.cardPath,
      // removeChat removes aliases too. Never let cleanup touch another session
      // mapping, a reused target session, conflicting card identity or duplicate
      // index entries, even when the Chat itself still has our owner marker.
      conflict: (Object.hasOwn(links,plan.targets.sessionId) && links[plan.targets.sessionId] !== plan.targets.chatId) ||
        Object.entries(links).some(([id,chatId]) => chatId === plan.targets.chatId && id !== plan.targets.sessionId) ||
        rows.length > 1 || rows.some(row => row.cardPath !== plan.targets.cardPath) }
  }
  async function verifyResource(record, kind, requirePresent) {
    const p = addresses(record), row = record.resources[kind]
    for (const key of keys[kind]) {
      if (!await info(p[key])) { if (requirePresent) throw fail('OWNERSHIP'); continue }
      if (row.phase !== 'owned' || !equal(await proof(p[key], key), row.proofs.find(item => item.key === key))) throw fail('OWNERSHIP')
    }
    if (requirePresent && row.phase !== 'owned') throw fail('OWNERSHIP')
  }
  async function verifyNative(record, requirePresent) {
    const p = addresses(record), stat = await info(p.nativeDirectory)
    if (!stat) { if (requirePresent) throw fail('OWNERSHIP'); return false }
    if (!stat.isDirectory() || stat.isSymbolicLink() || record.native.dev !== String(stat.dev) || record.native.ino !== String(stat.ino)) throw fail('OWNERSHIP')
    const handle = await open(join(p.nativeDirectory,ownerName), constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      if ((await handle.stat()).size > 4096) throw fail('OWNERSHIP')
      const marker = JSON.parse(await handle.readFile('utf8'))
      if (!equal(marker, { requestId: record.requestId, digest: record.digest, targets: record.targets, nonce: record.native.nonce })) throw fail('OWNERSHIP')
    } finally { await handle.close() }
    if (requirePresent) {
      const file = await info(p.nativeFile)
      if (record.native.phase !== 'owned' || !file?.isFile() || file.size === 0 || file.isSymbolicLink() || file.nlink !== 1) throw fail('OWNERSHIP')
    }
    return true
  }
  const api = {
    async hasReservation(plan, kind = 'session', signal) {
      signal?.throwIfAborted()
      if (!['session','card','book'].includes(kind)) throw fail('OWNERSHIP')
      const record = await load(plan)
      signal?.throwIfAborted()
      return !!record && (kind !== 'book' || record.hasBook)
    },
    async prepare(plan, { cardKind, hasBook }) {
      checkPlan(plan)
      if (!['text','png'].includes(cardKind) || typeof hasBook !== 'boolean' || !/^[0-9a-f]{64}$/.test(plan.digest || '')) throw fail('OWNERSHIP')
      const previous = await load(plan)
      if (previous) {
        if (previous.cardKind !== cardKind || previous.hasBook !== hasBook) throw fail('OWNERSHIP')
        return
      }
      const record = { format: FORMAT, version: 1, requestId: plan.requestId, digest: plan.digest, targets: targetsOf(plan.targets), cardKind, hasBook,
        resources: { card: { phase: 'new', proofs: [] }, book: { phase: 'new', proofs: [] } },
        native: { phase: 'new', nonce: randomUUID(), dev: null, ino: null }, workspace: { state: 'pending', errorCode: null } }
      for (const key of [...keys.card,...keys.book,'nativeDirectory']) if (await info(addresses(record)[key])) throw fail('OWNERSHIP')
      if (await readChat(plan.targets.chatId)) throw fail('OWNERSHIP')
      await save(record)
    },
    async assertHistoryTarget(plan) {
      if (!await load(plan) || await readChat(plan.targets.chatId)) throw fail('OWNERSHIP')
    },
    async createResource(plan, kind, effect) {
      if (!keys[kind]) throw fail('OWNERSHIP')
      const record = await load(plan)
      if (!record || record.resources[kind].phase !== 'new' || (kind === 'book' && !record.hasBook)) throw fail('OWNERSHIP')
      const p = addresses(record)
      for (const key of keys[kind]) if (await info(p[key])) throw fail('OWNERSHIP')
      record.resources[kind].phase = 'pending'; await save(record)
      const result = await effect()
      record.resources[kind] = { phase: 'owned', proofs: await Promise.all(keys[kind].map(key => proof(p[key],key))) }
      await save(record)
      return result
    },
    async createNative(plan, effect) {
      const record = await load(plan)
      if (!record || record.native.phase !== 'new') throw fail('OWNERSHIP')
      const p = addresses(record)
      record.native.phase = 'pending'; await save(record)
      await mkdir(dirname(p.nativeDirectory), { recursive: true })
      await mkdir(p.nativeDirectory, { mode: 0o700 }) // exclusive, NO recursive overwrite
      const marker = await open(join(p.nativeDirectory,ownerName),'wx',0o600)
      try { await marker.writeFile(JSON.stringify({requestId:record.requestId,digest:record.digest,targets:record.targets,nonce:record.native.nonce})); await marker.sync() }
      finally { await marker.close() }
      const directory = await open(p.nativeDirectory,'r')
      try { await directory.sync() } finally { await directory.close() }
      const stat = await info(p.nativeDirectory)
      record.native.dev = String(stat.dev); record.native.ino = String(stat.ino); await save(record)
      const result = await effect()
      record.native.phase = 'owned'; await save(record)
      await verifyNative(record,true)
      return result
    },
    async isPublished(plan) {
      checkPlan(plan)
      const flags = await publication(plan)
      if (flags.conflict) throw fail('PUBLICATION_INCOMPLETE')
      if (!flags.linked && !flags.indexed) return false
      try {
        const record = await load(plan)
        if ((flags.indexed && !flags.cardMatches) || !record || !chatOwned(await readChat(plan.targets.chatId), record)) throw fail('OWNERSHIP')
        await verifyResource(record,'card',true)
        await verifyResource(record,'book',record.hasBook)
        await verifyNative(record,true)
      } catch { throw fail('PUBLICATION_INCOMPLETE') }
      // Fully proved own half-publications are incomplete, not ambiguous. Let
      // coordinator recovery clean them as interrupted imports, without replay.
      return flags.linked && flags.indexed
    },
    async repairWorkspace(plan) {
      const record = await load(plan)
      if (!record) throw fail('OWNERSHIP')
      // Only completed records are offered by the caller. Once attached, normal
      // post-import edits must not be compared to immutable creation receipts.
      if (record.workspace.state === 'attached') return { pending: false }
      let published = false
      try { published = await api.isPublished(plan) } catch { /* preserve game, retain task */ }
      if (!published) {
        record.workspace = { state: 'pending', errorCode: 'TAVERN_MOBILE_IMPORT_PUBLICATION_INCOMPLETE' }
        await save(record)
        return { pending: true }
      }
      let attached = false
      try { attached = await attach(plan) === true } catch { /* durable pending task already exists */ }
      record.workspace = { state: attached ? 'attached' : 'pending', errorCode: attached ? null : 'TAVERN_MOBILE_IMPORT_WORKSPACE_PENDING' }
      await save(record)
      return { pending: !attached }
    },
    async cleanup(plan) {
      checkPlan(plan)
      if (await isActive(plan.targets.sessionId)) throw fail('ACTIVE')
      const flags = await publication(plan)
      if (flags.conflict) throw fail('OWNERSHIP')
      if (flags.linked && flags.indexed) throw fail('PUBLICATION_INCOMPLETE')
      const partial = flags.linked || flags.indexed
      const record = await load(plan), chat = await readChat(plan.targets.chatId)
      if (!record) {
        // A crash before prepare has no side effects. Anything present is NOT ours.
        const empty = { targets: plan.targets, cardKind: 'text' }
        if (partial || chat || (await Promise.all(Object.values(addresses(empty)).map(info))).some(Boolean)) throw fail('OWNERSHIP')
        return { cleaned: true }
      }
      if ((partial || chat) && !chatOwned(chat,record)) throw fail('OWNERSHIP')
      // ALL ownership checks precede unbind, map/index removal and byte deletion.
      // For a half-publication require the same complete proofs as publication;
      // ordinary unpublished staging still supports absent files and absent card.
      await verifyResource(record,'card',partial)
      await verifyResource(record,'book',partial && record.hasBook)
      const nativeOwned = await verifyNative(record,partial), p = addresses(record)
      if (await isActive(plan.targets.sessionId)) throw fail('ACTIVE')
      const current = await publication(plan)
      if (current.conflict) throw fail('OWNERSHIP')
      if (!equal(current,flags)) throw fail('PUBLICATION_INCOMPLETE')
      if (await info(p.cardWorking)) await unbind(plan.targets.cardPath) // absent card is normal BEFORE publication
      if (chat) await removeChat(plan.targets.chatId)
      for (const kind of ['card','book']) for (const key of keys[kind]) {
        if (!await info(p[key])) continue
        // Recheck immediately before exact unlink; never call broad stem removal.
        if (!equal(await proof(p[key],key),record.resources[kind].proofs.find(item=>item.key===key))) throw fail('OWNERSHIP')
        await unlink(p[key])
      }
      if (nativeOwned) { await detach(plan); await verifyNative(record,false); await rm(p.nativeDirectory,{recursive:true,force:true}) }
      return { cleaned: true }
    }
  }
  return api
}

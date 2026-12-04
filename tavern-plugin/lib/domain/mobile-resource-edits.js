import { createHash, randomUUID } from 'node:crypto'
import { createMobileCapabilities } from './mobile-capabilities.js'
import { updateWorldBookDocument, WORLD_BOOK_PATCH_FIELDS } from './worldbook-resource.js'
import { inspectMobilePreset } from './mobile-preset-resources.js'
import { parseMobileCardManagementPayload } from './mobile-card-management.js'

const clone = value => structuredClone(value)
const error = code => Object.assign(new Error(code), { code })
const invalid = () => { throw error('MOBILE_RESOURCE_INVALID') }
const capabilities = createMobileCapabilities('harmonyos-basic')
function text(value, limit = 16000) { if (typeof value !== 'string' || value.length > limit) invalid(); return value }
function identity(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value) || value === 'prototype' || Object.hasOwn(Object.prototype, value)) invalid(); return value }
function integer(value) { if (!Number.isSafeInteger(value) || value < 0) invalid(); return value }
function digest(value) { if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) invalid(); return value }
function json(value, depth = 0) {
 if (depth > 16) invalid()
 if (value === null || typeof value === 'boolean' || typeof value === 'string' && value.length <= 200000 || typeof value === 'number' && Number.isFinite(value)) return value
 if (Array.isArray(value)) { if (value.length > 2000) invalid(); return value.map(item => json(item, depth + 1)) }
 if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid()
 const result = {}
 for (const key of Object.keys(value).sort()) {
  if (['__proto__','constructor','prototype'].includes(key)) invalid()
  const descriptor = Object.getOwnPropertyDescriptor(value,key)
  if (!Object.hasOwn(descriptor,'value')) invalid()
  result[key] = json(descriptor.value, depth + 1)
 }
 return result
}
function keys(value, names) { if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !names.includes(key))) invalid() }
function stable(value) {
 if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'
 if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}'
 return JSON.stringify(value) ?? 'null'
}
const digestOf = value => createHash('sha256').update(stable(value ?? null)).digest('hex')
function resourcePath(value) {
 if (typeof value !== 'string' || !value.length || value.length > 300 || value.startsWith('/') || value.includes('..') || value.includes('\\') || /[\u0000-\u001f]/.test(value)) invalid()
 return value
}
const CARD_FIELDS = Object.freeze(['name','description','personality','scenario','first_mes','alternate_greetings','mes_example','system_prompt','post_history_instructions','creator_notes','tags'])
const WORLD_BOOK_UPDATE_FIELDS = Object.freeze(['name','description','scanDepth','tokenBudget','recursiveScanning','operations'])
const WORLD_BOOK_ENTRY_FIELDS = Object.freeze(WORLD_BOOK_PATCH_FIELDS)
const KINDS = new Set(['resource.scriptChange','resource.cardCreate','resource.cardArchiveImport','resource.cardSave','resource.worldbookSave','resource.presetImport','resource.presetSave','resource.applyToGame','resource.cardOrganize','resource.cardRename','resource.cardDelete'])


function cardPatchOf(raw) {
 keys(raw, CARD_FIELDS)
 const patch = {}
 for (const field of Object.keys(raw)) {
  const value = raw[field]
  if (field === 'name') { const name = text(value, 120).trim(); if (!name) invalid(); patch.name = name }
  else if (field === 'tags') {
   if (!Array.isArray(value) || value.length > 64) invalid()
   patch.tags = value.map(item => text(item, 64).trim()).filter(Boolean)
  } else if (field === 'alternate_greetings') {
   if (!Array.isArray(value) || value.length > 32) invalid()
   patch.alternate_greetings = value.map(item => text(item, 200000))
  } else patch[field] = text(value, 200000)
 }
 return patch
}
export function validateMobileCardDraft(raw) {
 keys(raw, ['name','description','first_mes'])
 const fields = cardPatchOf(raw)
 if (!fields.name || !fields.first_mes?.trim() || (fields.description || '').length > 30000 || fields.first_mes.length > 30000) invalid()
 if (fields.name.includes('..') || /[<>:"/\\|?*\u0000-\u001f]/.test(fields.name) || /[. ]$/.test(fields.name) || Buffer.byteLength(fields.name) > 240) invalid()
 try { capabilities.assertContent(fields) } catch { invalid() }
 return fields
}
function locatorOf(raw) {
 keys(raw, ['kind','path','cardPath'])
 if (raw.kind === 'card') { if (typeof raw.cardPath !== 'string') invalid(); return { kind: 'card', cardPath: resourcePath(raw.cardPath) } }
 if (raw.kind === 'standalone') { if (typeof raw.path !== 'string') invalid(); return { kind: 'standalone', path: resourcePath(raw.path) } }
 invalid()
}
function worldBookUpdateOf(raw) {
 keys(raw, WORLD_BOOK_UPDATE_FIELDS)
 const update = {}
 for (const field of Object.keys(raw)) {
  const value = raw[field]
  if (field === 'name') { const name = text(value, 200).trim(); if (!name) invalid(); update.name = name }
  else if (field === 'description') update.description = text(value, 8000)
  else if (field === 'scanDepth' || field === 'tokenBudget') update[field] = integer(value)
  else if (field === 'recursiveScanning') { if (typeof value !== 'boolean') invalid(); update.recursiveScanning = value }
  else {
   if (!Array.isArray(value) || value.length > 2000) invalid()
   update.operations = value.map(operation => {
    if (!operation || typeof operation !== 'object' || Array.isArray(operation)) invalid()
    if (operation.op === 'delete') { keys(operation, ['op','ref']); return { op: 'delete', ref: text(operation.ref, 128) } }
    if (operation.op === 'update') { keys(operation, ['op','ref','patch']); keys(operation.patch, WORLD_BOOK_ENTRY_FIELDS); return { op: 'update', ref: text(operation.ref, 128), patch: json(operation.patch) } }
    if (operation.op === 'add') {
     keys(operation, ['op','uid','entry'])
     if (Object.hasOwn(operation, 'uid')) operation.uid = integer(operation.uid)
     keys(operation.entry, WORLD_BOOK_ENTRY_FIELDS)
     return { op: 'add', ...(Object.hasOwn(operation, 'uid') ? { uid: operation.uid } : {}), entry: json(operation.entry) }
    }
    invalid()
   })
  }
 }
 return update
}
function presetUpdateOf(raw) {
 keys(raw, ['name','entryPatch','move','orderGroupIndex'])
 const update = {}
 if (Object.hasOwn(raw, 'orderGroupIndex')) { integer(raw.orderGroupIndex); update.orderGroupIndex = raw.orderGroupIndex }
 if (Object.hasOwn(raw, 'name')) { const name = text(raw.name, 200).trim(); if (!name) invalid(); update.name = name }
 if ([raw.entryPatch, raw.move].filter(Boolean).length > 1) invalid()
 if (raw.entryPatch !== undefined) {
  keys(raw.entryPatch, ['entryKey','patch'])
  const patch = raw.entryPatch.patch ?? {}
  keys(patch, ['name','role','content','enabled'])
  if (!Object.keys(patch).length) invalid()
  if (Object.hasOwn(patch, 'name')) { patch.name = text(patch.name, 200).trim(); if (!patch.name) invalid() }
  if (Object.hasOwn(patch, 'role') && !['system','user','assistant'].includes(patch.role)) invalid()
  if (Object.hasOwn(patch, 'content')) patch.content = text(patch.content, 200000)
  if (Object.hasOwn(patch, 'enabled') && typeof patch.enabled !== 'boolean') invalid()
  update.entryPatch = { entryKey: text(raw.entryPatch.entryKey, 256), patch }
 }
 if (raw.move !== undefined) {
  keys(raw.move, ['entryKey','phase','beforeEntryKey'])
  if (!['front','middle','back'].includes(raw.move.phase)) invalid()
  update.move = { entryKey: text(raw.move.entryKey, 256), phase: raw.move.phase,
   ...(raw.move.beforeEntryKey === undefined ? {} : { beforeEntryKey: text(raw.move.beforeEntryKey, 256) }) }
 }
 return update
}
function applyTargetOf(raw) {
 keys(raw, ['sessionId','chatId','version','branchId','revision','turn','messageCount','body'])
 identity(raw.sessionId); identity(raw.chatId); integer(raw.version); text(raw.branchId, 128); integer(raw.revision); integer(raw.turn); integer(raw.messageCount); digest(raw.body)
 return { sessionId: raw.sessionId, chatId: raw.chatId, version: raw.version, branchId: raw.branchId, revision: raw.revision, turn: raw.turn, messageCount: raw.messageCount, body: raw.body }
}
function requestOf(raw) {
 const request = json(raw); keys(request, ['requestId','sessionId','kind','target','payload'])
 identity(request.requestId); if (!KINDS.has(request.kind)) invalid()
 const kind = request.kind, target = request.target ?? {}, payload = request.payload ?? {}
 if (kind === 'resource.applyToGame') applyTargetOf(target)
 else { keys(target, ['version']); integer(target.version) }
 if (kind === 'resource.scriptChange') {
  const action = payload.action
  if (!['importAndBind','bind','unbind'].includes(action)) invalid()
  keys(payload, ['action','cardPath','expectedPath', ...(action === 'bind' ? ['scriptPath'] : action === 'importAndBind' ? ['name','text'] : [])])
  payload.cardPath = resourcePath(payload.cardPath).normalize('NFC')
  if (!/^cards\/[^/]+\.json$/i.test(payload.cardPath)) invalid()
  const materialPath = /^materials\/[^/]+\.(?:txt|md)$/i
  if (payload.expectedPath !== null) {
   payload.expectedPath = resourcePath(payload.expectedPath).normalize('NFC')
   if (!/^materials\/[^/]+(?:\/[^/]+)*$/i.test(payload.expectedPath) &&
       !/^scripts\/[^/]+(?:\/[^/]+)+$/i.test(payload.expectedPath)) invalid()
  }
  if (action === 'bind') {
   payload.scriptPath = resourcePath(payload.scriptPath).normalize('NFC')
   if (!materialPath.test(payload.scriptPath)) invalid()
  }
  if (action === 'importAndBind') {
   const name = text(payload.name,120).trim().normalize('NFC')
   if (!name || Buffer.byteLength(name) > 240 || name.includes('..') || /[<>:"/\\|?*\u0000-\u001f]/.test(name) || !/\.(txt|md)$/i.test(name)) invalid()
   const body = text(payload.text,100000)
   if (!body.trim() || Buffer.byteLength(body) > 100000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(body)) invalid()
   payload.name = name
  }
 } else if (kind === 'resource.cardArchiveImport') {
  keys(payload, ['ticket','digest'])
  if (typeof payload.ticket !== 'string' || !/^[0-9a-f-]{36}$/.test(payload.ticket)) invalid()
  digest(payload.digest)
 } else if (kind === 'resource.cardCreate') {
  keys(payload, ['fields'])
  keys(payload.fields, ['name','description','first_mes'])
  payload.fields = cardPatchOf(payload.fields)
 } else if (kind === 'resource.cardSave') {
  keys(payload, ['mode','sourcePath','expectedDigest','patch','reviewTicket'])
  if (!['copy','original'].includes(payload.mode)) invalid()
  payload.sourcePath = resourcePath(payload.sourcePath); payload.expectedDigest = digest(payload.expectedDigest)
  payload.patch = cardPatchOf(payload.patch ?? {})
  if (payload.reviewTicket !== undefined && (payload.mode !== 'original' ||
      typeof payload.reviewTicket !== 'string' || !/^[0-9a-f-]{36}$/.test(payload.reviewTicket))) invalid()
 } else if (kind === 'resource.worldbookSave') {
  keys(payload, ['mode','source','expectedDigest','update','reviewTicket'])
  if (payload.reviewTicket !== undefined && (payload.mode !== 'original' || typeof payload.reviewTicket !== 'string' || !/^[a-f0-9-]{36}$/.test(payload.reviewTicket))) invalid()
  if (!['copy','original'].includes(payload.mode)) invalid()
  payload.source = locatorOf(payload.source); payload.expectedDigest = digest(payload.expectedDigest)
  payload.update = worldBookUpdateOf(payload.update ?? {})
 } else if (kind === 'resource.presetImport') {
  keys(payload, ['uploadId','expectedDigest','name','orderGroupIndex'])
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payload.uploadId)) invalid()
  payload.expectedDigest = digest(payload.expectedDigest)
  if (payload.name !== undefined) { payload.name = text(payload.name, 200).trim(); if (!payload.name) invalid() }
  if (payload.orderGroupIndex !== undefined) integer(payload.orderGroupIndex)
 } else if (kind === 'resource.presetSave') {
  keys(payload, ['mode','sourcePath','expectedDigest','update'])
  if (!['copy','original'].includes(payload.mode)) invalid()
  payload.sourcePath = resourcePath(payload.sourcePath); payload.expectedDigest = digest(payload.expectedDigest)
  payload.update = presetUpdateOf(payload.update ?? {})
 } else if (kind === 'resource.cardOrganize' || kind === 'resource.cardRename' || kind === 'resource.cardDelete') {
  request.payload = parseMobileCardManagementPayload(kind, payload)
 } else {
  // mode 决定 targetPath 或 sources，另一个键可以整体缺省。
  keys(payload, ['sessionId','mode','targetPath','sources','expectedGameDigest','expectedResourceDigest'])
  identity(payload.sessionId)
  if (target.sessionId !== payload.sessionId) throw error('MOBILE_RESOURCE_TARGET')
  if (payload.mode === 'card') {
   if (payload.sources !== undefined) invalid()
   payload.targetPath = resourcePath(payload.targetPath)
  } else if (payload.mode === 'worldbook') {
   if (payload.targetPath !== undefined) invalid()
   if (!Array.isArray(payload.sources) || !payload.sources.length || payload.sources.length > 8) invalid()
   payload.sources = payload.sources.map(locatorOf)
  } else invalid()
  payload.expectedGameDigest = digest(payload.expectedGameDigest); payload.expectedResourceDigest = digest(payload.expectedResourceDigest)
 }
 if (request.sessionId !== undefined && request.sessionId !== ownerOf(request)) throw error('MOBILE_RESOURCE_TARGET')
 if (JSON.stringify(request).length > 262144) invalid()
 return json(request)
}
function hashOf(request) { return createHash('sha256').update(JSON.stringify(request)).digest('hex') }
const ownerOf = request => request.kind === 'resource.applyToGame' ? request.payload.sessionId : 'resources'
const journalPath = owner => 'mobile-resource-commands/' + identity(owner) + '.json'
const copyName = name => String(name || '').trim().replace(/\.json$/,'') + ' 副本'
const digestOfCard = card => digestOf({ path: card?.path || '', name: card?.name || '', description: card?.description || '', personality: card?.personality || '', scenario: card?.scenario || '', first_mes: card?.first_mes || '', mes_example: card?.mes_example || '', system_prompt: card?.system_prompt || '', post_history_instructions: card?.post_history_instructions || '', creator_notes: card?.creator_notes || '', alternate_greetings: card?.alternate_greetings || [], tags: card?.tags || [], character_book: card?.character_book ?? null, extensions: card?.extensions ?? null })
const digestOfBook = record => digestOf({ source: record?.source ?? null, document: record?.view?.raw ?? record?.document ?? null })
const digestOfSources = records => digestOf(records.map(digestOfBook))
function versionOf(doc) { return Number(doc?.version) || 0 }
function bodyOf(chat) {
 const last = (chat?.messages || []).at(-1)
 return digestOf(last ? [last.id || '', last.role, last.sourceText ?? last.text ?? '', last.swipeId || 0] : [])
}
function gameTargetOf(chat, sessionId) {
 const last = (chat?.messages || []).at(-1)
 return { chatId: chat.id, sessionId, version: Number(chat._storageRevision) || 0, branchId: chat.timeline?.branchId || '', revision: Number(chat.timeline?.revision) || 0,
  turn: Number(last?.turn) || 0, messageCount: (chat.messages || []).length || 0, body: bodyOf(chat) }
}
function assertGameTarget(chat, sessionId, target) {
 if (!chat || chat.id !== target.chatId || chat.sessionId !== sessionId || target.sessionId !== sessionId || !['story','script'].includes(chat.mode)) throw error('MOBILE_RESOURCE_TARGET')
 const current = gameTargetOf(chat, sessionId)
 for (const field of ['version','branchId','revision','turn','messageCount','body']) {
  if (String(current[field]) !== String(target[field])) throw error(field === 'version' ? 'MOBILE_RESOURCE_STALE' : 'MOBILE_RESOURCE_TARGET')
 }
 return current
}
function summaryText(value) { const flat = String(value ?? '').replace(/\s+/g, ' ').trim(); return flat.length > 80 ? flat.slice(0, 80) + '…' : flat }
function cardFieldChanges(before, after) {
 const base = before && typeof before === 'object' ? before : {}
 return CARD_FIELDS.filter(field => stable(base[field] ?? null) !== stable(after?.[field] ?? null))
  .map(field => ({ field, from: summaryText(base[field] ?? ''), to: summaryText(after?.[field] ?? '') }))
}
function bookEntries(document) {
 const entries = document?.entries
 if (Array.isArray(entries)) return entries
 if (entries && typeof entries === 'object') return Object.entries(entries).map(([, entry]) => entry)
 return []
}
function bookEntryTitle(entry) { return summaryText(entry?.comment || entry?.name || '') }
function bookEntryChanges(before, after) {
 const left = new Map(bookEntries(before).map((entry, index) => [String(entry?.uid ?? entry?.id ?? index), entry]))
 const right = new Map(bookEntries(after).map((entry, index) => [String(entry?.uid ?? entry?.id ?? index), entry]))
 const added = [], removed = [], changed = []
 for (const [id, entry] of right) if (!left.has(id)) added.push({ ref: id, title: bookEntryTitle(entry) })
 for (const [id, entry] of left) {
  if (!right.has(id)) removed.push({ ref: id, title: bookEntryTitle(entry) })
  else if (stable(left.get(id)) !== stable(right.get(id))) changed.push({ ref: id, title: bookEntryTitle(entry) })
 }
 return { added, removed, changed }
}

/** One durable phone surface for library resource edits and apply-to-current-game.
 * Every request is a canonical JSON document with a stable identity hash; effects
 * and their receipts are committed together (chat writes embed the receipt in the
 * same atomic update, library journals persist operation intent separately; interrupted effects require reconciliation).
 * Digests bind the reviewed resource and the reviewed game target; a stale target
 * never silently merges. No body text is ever globally searched or replaced. */
export function createMobileResourceEdits({ store, readCard, previewCardChange, updateCard, importCard, createCard, importCardArchive, changeScript, readWorldBook, readWorldBookForReview, saveReviewedWorldBook, updateWorldBook, importWorldBook,
 readPreset, writePreset, importPreset, preparePresetEdit, readPresetUpload,
 chatForSession, updateChat, libraryEffect = (_plan, work) => work(), recoverLibraryEffect = async () => null, synchronize = async () => {}, exclusive = async (_owner, work) => work(), applyCardReplacement, cardManagement = null, now = Date.now }) {
 for (const name of ['readJson','writeJson','updateJson']) {
  if (typeof store?.[name] !== 'function') throw Object.assign(new Error('缺少手机资源编辑依赖: store.' + name), { code: 'MOBILE_RESOURCE_DEPS' })
 }
 for (const [name, value] of Object.entries({ readCard, updateCard, importCard, readWorldBook, updateWorldBook, importWorldBook, chatForSession, updateChat, applyCardReplacement })) {
  if (typeof value !== 'function') throw Object.assign(new Error('缺少手机资源编辑依赖: ' + name), { code: 'MOBILE_RESOURCE_DEPS' })
 }
 if (cardManagement) for (const name of ['view', 'previewDelete', 'execute', 'recover']) {
  if (typeof cardManagement[name] !== 'function') throw Object.assign(new Error('缺少手机资源编辑依赖: cardManagement.' + name), { code: 'MOBILE_RESOURCE_DEPS' })
 }
 const live = new Map()
 const cardReviews = new Map()
 const bookReviews = new Map()
 const purgeCardReviews = () => { for (const [id,review] of cardReviews) if (review.expiry <= now()) cardReviews.delete(id) }
 let closed = false, closing
 const assertOpen = () => { if (closed) throw error('MOBILE_RESOURCE_CLOSED') }
 async function load(owner) {
  const doc = await store.readJson(journalPath(owner))
  if (doc && (doc.schema !== 1 || doc.owner !== owner || typeof doc.version !== 'number' || !doc.receipts || typeof doc.receipts !== 'object' || !doc.plans || typeof doc.plans !== 'object')) throw error('MOBILE_RESOURCE_RECORD')
  return doc
 }
 const response = (plan, result, version) => ({ requestId: plan.request.requestId, status: 'completed', targetVersion: version, result: clone(result) })
 async function planWrite(owner, mutate) {
  await store.updateJson(journalPath(owner), raw => {
   if (raw && (raw.schema !== 1 || raw.owner !== owner || !raw.plans || !raw.receipts)) throw error('MOBILE_RESOURCE_RECORD')
   const doc = raw || { schema: 1, owner, version: 0, plans: {}, receipts: {} }
   const next = mutate(doc)
   return next
  })
 }
 function receiptOf(doc, plan) {
  const found = doc?.receipts?.[plan.request.requestId]
  if (found && found.hash !== plan.hash) throw error('MOBILE_RESOURCE_CONFLICT')
  return found
 }
 async function cardSave(plan) {
  const { mode, sourcePath, expectedDigest, patch, reviewTicket } = plan.request.payload
  if (mode === 'original' && previewCardChange) {
   purgeCardReviews()
   const review = cardReviews.get(reviewTicket)
   if (!review || review.proof !== digestOf({path:sourcePath,digest:expectedDigest,patch,version:plan.request.target.version}))
    throw error('MOBILE_RESOURCE_CARD_REVIEW_REQUIRED')
   cardReviews.delete(reviewTicket)
   const change = await updateCard(sourcePath,patch,review.workingDigest)
   return { mode, path:sourcePath, created:false, name:change?.card?.name || review.name, card:change?.card ?? null, changed:change?.changed !== false }
  }
  const source = await readCard(sourcePath)
  if (source === undefined || source === null) throw error('MOBILE_RESOURCE_TARGET')
  capabilities.assertContent({ ...source, ...patch })
  if (digestOfCard(source) !== expectedDigest) throw Object.assign(new Error('人物卡已被修改，未保存草稿；请刷新后重试'), { code: 'MOBILE_RESOURCE_STALE' })
  if (mode === 'original') {
   const change = await updateCard(sourcePath, patch)
   return { mode, path: sourcePath, created: false, name: change?.card?.name || source.name, card: change?.card ?? null, changed: change?.changed !== false }
  }
  const name = Object.hasOwn(patch, 'name') ? patch.name : copyName(source.name)
  try {
   const created = await importCard({ kind: 'copy', sourcePath, name, patch })
   return { mode, path: created?.path || '', name: created?.name || name, card: created?.card ?? null, created: true }
  } catch (cause) {
   if (/存在|exists|EEXIST/i.test(String(cause?.message || cause))) {
    // 恢复/重试路径可能已经创建过同一副本：内容一致时复用既有资源身份。
    const candidate = 'cards/' + String(name).replace(/\.json$/, '') + '.json'
    const existing = await readCard(candidate)
    if (existing && digestOfCard(existing) === digestOfCard({ ...source, ...patch, path: candidate })) {
     return { mode, path: candidate, name: existing.name || name, card: existing, created: true, idempotent: true }
    }
    throw Object.assign(new Error('同名人物卡已存在，副本未创建；请换个名称'), { code: 'MOBILE_RESOURCE_NAME_TAKEN', cause })
   }
   throw cause
  }
 }
 async function worldbookSave(plan) {
  const { mode, source, expectedDigest, update } = plan.request.payload
  const record = await readWorldBook(source)
  if (!record || !record.view) throw error('MOBILE_RESOURCE_TARGET')
  if (digestOfBook(record) !== expectedDigest) throw Object.assign(new Error('世界书已被修改，未保存草稿；请刷新后重试'), { code: 'MOBILE_RESOURCE_STALE' })
  let changed
  try { changed = updateWorldBookDocument(clone(record.view.raw), update) }
  catch (cause) { throw Object.assign(new Error('世界书修改未通过校验：' + String(cause?.message || cause)), { code: 'MOBILE_RESOURCE_INVALID', cause }) }
  try { capabilities.assertContent(changed.document) }
  catch (cause) {
   throw Object.assign(new Error('该世界书包含动态或未知扩展，手机端仅支持静态内容；原件未修改：' + String(cause?.message || cause)), { code: 'MOBILE_RESOURCE_CAPABILITY', cause })
  }
  if (mode === 'original') {
   const ticket = plan.request.payload.reviewTicket
   const review = bookReviews.get(ticket)
   const proof = digestOf({ source, expectedDigest, update, version: plan.request.target.version })
   if (!review || review.expiry <= now() || review.proof !== proof) throw error('MOBILE_RESOURCE_WORLDBOOK_REVIEW_REQUIRED')
   bookReviews.delete(ticket)
   const saved = await saveReviewedWorldBook(source, review.document, review.workingDigest)
   return { mode, source: saved?.source || record.source, created: false, worldBook: saved ?? null }
  }
  const name = Object.hasOwn(update, 'name') ? update.name : copyName(record.view.displayName)
  try {
   const imported = await importWorldBook({ name, text: JSON.stringify(changed.document) })
   const path = imported?.worldBook?.path || imported?.path || ''
   if (!path) throw error('MOBILE_RESOURCE_FAILED')
   return { mode, source: { kind: 'standalone', path }, created: true, worldBook: imported ?? null }
  } catch (cause) {
   if (/存在|exists|EEXIST/i.test(String(cause?.message || cause))) {
    const candidate = 'worldbooks/' + String(name).replace(/\.json$/, '') + '.json'
    const existing = await readWorldBook({ kind: 'standalone', path: candidate })
    if (existing && digestOfBook(existing) === digestOfBook({ source: { kind: 'standalone', path: candidate }, document: changed.document })) {
     return { mode, source: { kind: 'standalone', path: candidate }, created: true, idempotent: true, worldBook: existing }
    }
    throw Object.assign(new Error('同名世界书已存在，副本未创建；请换个名称'), { code: 'MOBILE_RESOURCE_NAME_TAKEN', cause })
   }
   throw cause
  }
 }
 function requirePresetDeps() {
  for (const [name, value] of Object.entries({ readPreset, writePreset, importPreset, preparePresetEdit, readPresetUpload })) {
   if (typeof value !== 'function') throw Object.assign(new Error('手机预设功能不可用: ' + name), { code: 'MOBILE_RESOURCE_DEPS' })
  }
 }
 async function presetImport(plan) {
  const { uploadId, expectedDigest, name, orderGroupIndex } = plan.request.payload
  requirePresetDeps()
  const upload = await readPresetUpload(uploadId)
  const filename = name || upload.name || '未命名预设.json'
  const summary = inspectMobilePreset(upload.text, filename, orderGroupIndex === undefined ? {} : { orderGroupIndex })
  if (summary.digest !== expectedDigest) throw Object.assign(new Error('预设文件已被替换，未导入；请重新选择'), { code: 'MOBILE_RESOURCE_STALE' })
  try {
   const imported = await importPreset({ name: filename, text: upload.text })
   const path = imported?.path || ''
   if (!path) throw error('MOBILE_RESOURCE_FAILED')
   await upload.remove().catch(() => {})
   return { kind: 'preset', mode: 'import', path, name: imported?.title || summary.title, preset: summary, created: true }
  } catch (cause) {
   if (/存在|exists|EEXIST/i.test(String(cause?.message || cause))) {
    throw Object.assign(new Error('同名预设已存在，未导入；请换个名称'), { code: 'MOBILE_RESOURCE_NAME_TAKEN', cause })
   }
   throw cause
  }
 }
 async function presetSave(plan) {
  const { mode, sourcePath, expectedDigest, update } = plan.request.payload
  requirePresetDeps()
  const source = await readPreset(sourcePath)
  if (!source) throw error('MOBILE_RESOURCE_TARGET')
  if (source.revision !== expectedDigest) throw Object.assign(new Error('预设已被修改，未保存草稿；请刷新后重试'), { code: 'MOBILE_RESOURCE_STALE' })
  const prepared = await preparePresetEdit(sourcePath, { ...update, revision: expectedDigest })
  const filename = update.name || (mode === 'copy' ? copyName(source.title) : source.title)
  const summary = inspectMobilePreset(prepared.text, filename + (filename.toLowerCase().endsWith('.json') ? '' : '.json'), update.orderGroupIndex === undefined ? {} : { orderGroupIndex: update.orderGroupIndex })
  if (mode === 'original') {
   if (update.name) throw Object.assign(new Error('修改原件不能重命名预设；请另存副本'), { code: 'MOBILE_RESOURCE_INVALID' })
   await writePreset(sourcePath, prepared.text, { expectedDigest })
   return { kind: 'preset', mode, path: sourcePath, name: source.title, preset: summary, created: false, changed: prepared.changed.length > 0 }
  }
  try {
   const imported = await importPreset({ name: filename, text: prepared.text })
   return { kind: 'preset', mode, path: imported?.path || '', name: imported?.title || filename, preset: summary, created: true }
  } catch (cause) {
   if (/存在|exists|EEXIST/i.test(String(cause?.message || cause))) {
    throw Object.assign(new Error('同名预设已存在，副本未创建；请换个名称'), { code: 'MOBILE_RESOURCE_NAME_TAKEN', cause })
   }
   throw cause
  }
 }
 async function gameResourceOf(chat, payload) {
  if (payload.mode === 'card') {
   const card = await readCard(payload.targetPath)
   if (card === undefined || card === null) throw error('MOBILE_RESOURCE_TARGET')
   return { card, resourceDigest: digestOfCard(card) }
  }
  const card = await readCard(chat.cardPath)
  if (card === undefined || card === null) throw error('MOBILE_RESOURCE_TARGET')
  const records = []
  for (const source of payload.sources) {
   const record = await readWorldBook(source)
   if (!record || !record.view) throw error('MOBILE_RESOURCE_TARGET')
   records.push(record)
  }
  return { card, resourceDigest: digestOfSources(records) }
 }
 async function resolveReplacement(chat, payload, expectedDigest) {
  const { card, resourceDigest } = await gameResourceOf(chat, payload)
  const resolutionChat = payload.mode === 'card' ? { ...chat, cardPath: payload.targetPath } : chat
  let replacement
  try {
   replacement = await applyCardReplacement({
   chat: clone(resolutionChat), card: clone(card), sources: payload.mode === 'worldbook' ? clone(payload.sources) : undefined, expectedDigest
  })
  } catch (cause) {
   if (typeof cause?.code === 'string' && cause.code.startsWith('MOBILE_RESOURCE_')) throw cause
   // The replacement dep rejects exactly when the reviewed card+worldbook pair changed.
   throw Object.assign(new Error('当前游戏的人物卡或世界书已变化，未应用；请刷新后重试'), { code: 'MOBILE_RESOURCE_STALE', cause })
  }
  const patch = replacement?.patch
  if (!patch || typeof patch !== 'object' || Number(patch.cardContextRevision) !== (Number(chat.cardContextRevision) || 0) + 1) {
   throw Object.assign(new Error('人物卡/世界书快照替换结果无效'), { code: 'MOBILE_RESOURCE_INVALID' })
  }
  return { patch, digest: replacement.digest, card, resourceDigest }
}
 async function applyToGame(plan) {
  const { payload, target } = plan.request
  const chat = await chatForSession(payload.sessionId)
  assertGameTarget(chat, payload.sessionId, target)
  const resolution = await resolveReplacement(chat, payload, payload.expectedGameDigest)
  if (resolution.resourceDigest !== payload.expectedResourceDigest) {
   throw Object.assign(new Error('资源在预览后已变化，未应用；请刷新后重试'), { code: 'MOBILE_RESOURCE_STALE' })
  }
  let result
  await updateChat(chat.id, current => {
   const found = current?.mobileResourceReceipts?.[plan.request.requestId]
   if (found) {
    if (found.hash !== plan.hash) throw error('MOBILE_RESOURCE_CONFLICT')
    result = found.response
    return undefined
   }
   assertGameTarget(current, payload.sessionId, target)
   const next = Object.assign({}, current, resolution.patch)
   if (payload.mode === 'card') next.cardPath = payload.targetPath
   next.timeline = { ...current.timeline, revision: (Number(current.timeline?.revision) || 0) + 1 }
   next.tavernHelperLifecycleRevision = (Number(current.tavernHelperLifecycleRevision) || 0) + 1
   result = response(plan, { mode: payload.mode, ...(payload.mode === 'card' ? { cardPath: payload.targetPath } : { sources: payload.sources }),
    cardContextRevision: resolution.patch.cardContextRevision, nextTurnOnly: true, appliedTo: payload.sessionId }, target.version + 1)
   next.mobileResourceReceipts = { ...current.mobileResourceReceipts, [plan.request.requestId]: { hash: plan.hash, response: { ...result, status: 'projecting' }, at: now() } }
   return next
  }, { source: 'mobile-resource.apply-to-game' })
  if (!result) throw error('MOBILE_RESOURCE_FAILED')
  return finishProjection(payload.sessionId, plan.request.requestId)
 }
 async function finishProjection(owner, id) {
  const chat = await chatForSession(owner)
  const receipt = chat?.mobileResourceReceipts?.[id]
  if (!receipt) throw error('MOBILE_RESOURCE_RECORD')
  if (receipt.response.status !== 'projecting') return clone(receipt.response)
  await synchronize(owner, chat)
  let result
  await updateChat(chat.id, current => {
   const currentReceipt = current.mobileResourceReceipts?.[id]
   if (!currentReceipt || currentReceipt.hash !== receipt.hash) throw error('MOBILE_RESOURCE_CONFLICT')
   result = { ...currentReceipt.response, status: 'completed' }
   current.mobileResourceReceipts = { ...current.mobileResourceReceipts, [id]: { ...currentReceipt, response: result } }
   return current
  }, { source: 'mobile-resource.projection-confirmed' })
  return result
 }
 async function chatReceipt(owner, plan) {
  if (owner === 'resources') return null
  const chat = await chatForSession(owner)
  return chat?.mobileResourceReceipts?.[plan.request.requestId] || null
 }
 async function recoverLibrary(plan) {
  const result = await recoverLibraryEffect(plan)
  if (!result) return null
  let completed
  await planWrite('resources', doc => {
   const previous = doc.receipts[plan.request.requestId]
   if (previous) { if (previous.hash !== plan.hash) throw error('MOBILE_RESOURCE_CONFLICT'); completed = previous.response; return undefined }
   completed = response(plan, result, versionOf(doc) + 1)
   return { ...doc, version: versionOf(doc) + 1,
    plans: { ...doc.plans, [plan.request.requestId]: { ...plan, status: 'completed', updatedAt: now() } },
    receipts: { ...doc.receipts, [plan.request.requestId]: { hash: plan.hash, response: completed, at: now() } } }
  })
  return completed
 }
 async function execute(owner, request, hash) {
  const id = request.requestId
  const plan = { schema: 1, request, hash, status: 'planned', createdAt: now() }
  const journal = await load(owner)
  const existingPlan = journal?.plans?.[id]
  if (existingPlan && existingPlan.hash !== hash) throw error('MOBILE_RESOURCE_CONFLICT')
  const receipt = receiptOf(journal, { request, hash })
  if (receipt) return clone(receipt.response)
  const chatSide = await chatReceipt(owner, { request, hash })
  if (chatSide) {
   if (chatSide.hash !== hash) throw error('MOBILE_RESOURCE_CONFLICT')
   const result = await exclusive(owner, () => finishProjection(owner, id))
   await planWrite(owner, doc => ({ ...doc, receipts: { ...doc.receipts, [id]: { ...chatSide, response: result } } }))
   return result
  }
  if (owner === 'resources' && existingPlan) { const recovered = await recoverLibrary({ ...existingPlan, request, hash }); if (recovered) return recovered }
  if (!existingPlan) await planWrite(owner, doc => ({ ...doc, plans: { ...doc.plans, [id]: plan } }))
  else if (existingPlan.status === 'running') {
   await planWrite(owner, doc => ({ ...doc, plans: { ...doc.plans, [id]: { ...doc.plans[id], status: 'interrupted', errorCode: 'MOBILE_RESOURCE_INTERRUPTED', updatedAt: now() } } }))
   throw error('MOBILE_RESOURCE_INTERRUPTED')
  } else if (existingPlan.status === 'failed' || existingPlan.status === 'interrupted') throw Object.assign(new Error('上次资源操作未完成，已保留失败记录；请核对新草稿后重试'), { code: existingPlan.errorCode || 'MOBILE_RESOURCE_FAILED' })
  const run = async () => {
   await planWrite(owner, doc => ({ ...doc, plans: { ...doc.plans, [id]: { ...doc.plans[id], status: 'running', updatedAt: now() } } }))
   let result
   if (owner !== 'resources') {
    const current = await chatForSession(owner)
    if (Object.entries(current?.mobileResourceReceipts || {}).some(([key, receipt]) => key !== id && receipt.response?.status === 'projecting')) throw error('MOBILE_RESOURCE_PROJECTION_PENDING')
   }
   if (request.kind !== 'resource.applyToGame' && request.target.version !== versionOf(await load(owner))) throw error('MOBILE_RESOURCE_STALE')
   if (request.kind === 'resource.applyToGame') result = await applyToGame({ request, hash })
   else {
     const effect = await libraryEffect({ request, hash }, () => {
      if (request.kind === 'resource.cardOrganize' || request.kind === 'resource.cardRename' || request.kind === 'resource.cardDelete') {
       if (!cardManagement) throw error('MOBILE_RESOURCE_DEPS')
       return cardManagement.execute({ requestId: id, hash, payload: request.payload })
      }
      if (request.kind === 'resource.scriptChange') {
       if (!changeScript) throw error('MOBILE_RESOURCE_DEPS')
       return changeScript(request.payload)
      }
      if (request.kind === 'resource.cardArchiveImport') {
       if (!importCardArchive) throw error('MOBILE_RESOURCE_DEPS')
       return importCardArchive(request.payload, request.target.version)
      }
      if (request.kind === 'resource.cardCreate') {
       if (!createCard) throw error('MOBILE_RESOURCE_DEPS')
       return createCard(validateMobileCardDraft(request.payload.fields))
      }
      if (request.kind === 'resource.cardSave') return cardSave({ request, hash })
     if (request.kind === 'resource.presetImport') return presetImport({ request, hash })
     if (request.kind === 'resource.presetSave') return presetSave({ request, hash })
     return worldbookSave({ request, hash })
    })
    const journalNow = await load(owner)
    if ((journalNow?.plans?.[id]?.hash || hash) !== hash) throw error('MOBILE_RESOURCE_CONFLICT')
    result = response({ request, hash }, effect, versionOf(journalNow) + 1)
    await planWrite(owner, doc => ({ ...doc, version: versionOf(doc) + 1,
     plans: { ...doc.plans, [id]: { ...doc.plans[id], status: 'completed', updatedAt: now() } },
     receipts: { ...doc.receipts, [id]: { hash, response: result, at: now() } } }))
   }
   if (request.kind === 'resource.applyToGame') {
    await planWrite(owner, doc => ({ ...doc, version: versionOf(doc) + 1,
     plans: { ...doc.plans, [id]: { ...doc.plans[id], status: 'completed', updatedAt: now() } },
     receipts: { ...doc.receipts, [id]: { hash, response: result, at: now() } } }))
   }
   return result
  }
  try {
   return await exclusive(owner, run, request.kind)
  } catch (cause) {
   const recovered = await chatReceipt(owner, { request, hash })
   if (owner === 'resources') { const saved = await recoverLibrary({ request, hash }).catch(() => null); if (saved) return saved }
   if (recovered?.response?.status === 'projecting') throw Object.assign(new Error('资源已保存，原生投影待同步；请查询原请求，不要重发'), { code: 'MOBILE_RESOURCE_PROJECTION_PENDING', cause })
   if (recovered && recovered.hash === hash) {
    await planWrite(owner, doc => ({ ...doc, plans: { ...doc.plans, [id]: { ...doc.plans[id], status: 'completed', updatedAt: now() } }, receipts: { ...doc.receipts, [id]: recovered } }))
    return clone(recovered.response)
   }
   const code = typeof cause?.code === 'string' && (cause.code.startsWith('MOBILE_RESOURCE_') || cause.code.startsWith('MOBILE_PRESET_')) ? cause.code : 'MOBILE_RESOURCE_FAILED'
   await planWrite(owner, doc => ({ ...doc, plans: { ...doc.plans, [id]: { ...doc.plans[id], status: 'failed', errorCode: code, updatedAt: now() } } })).catch(() => {})
   const failure = error(code)
   if (cause instanceof Error && cause.message && cause.code === code) { failure.message = cause.message }
   if (cause instanceof Error) failure.cause = cause
   throw failure
  }
 }
 async function presetVersion(path) {
  assertOpen(); requirePresetDeps()
  const preset = await readPreset(resourcePath(path))
  if (!preset) throw Object.assign(new Error('预设不存在: ' + path), { code: 'MOBILE_RESOURCE_TARGET' })
  return { kind: 'preset', path: preset.path || String(path), name: preset.title || '', digest: preset.revision, version: versionOf(await load('resources')) }
 }
 async function previewPresetUpload({ uploadId, name, orderGroupIndex }) {
  assertOpen(); requirePresetDeps()
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(uploadId))) throw error('MOBILE_RESOURCE_INVALID')
  if (orderGroupIndex !== undefined) integer(orderGroupIndex)
  const upload = await readPresetUpload(uploadId)
  return { ...inspectMobilePreset(upload.text, name || upload.name || '未命名预设.json', orderGroupIndex === undefined ? {} : { orderGroupIndex }), version: versionOf(await load('resources')) }
 }
 async function cardVersion(path) {
  assertOpen()
  const card = await readCard(resourcePath(path))
  if (card === undefined || card === null) throw Object.assign(new Error('人物卡不存在: ' + path), { code: 'MOBILE_RESOURCE_TARGET' })
  return { kind: 'card', path: card.path || String(path), name: card.name || '', digest: digestOfCard(card), version: versionOf(await load('resources')) }
 }
 async function previewCardEdit(raw) {
  assertOpen()
  if (!previewCardChange) throw error('MOBILE_RESOURCE_DEPS')
  keys(raw,['path','base','patch','mode'])
  if (raw.mode !== undefined && !['original','copy'].includes(raw.mode)) invalid()
  const path = resourcePath(raw.path)
  if (!/^cards\/[^/]+\.json$/i.test(path)) invalid()
  const patch = cardPatchOf(raw.patch)
  const fields = Object.keys(patch)
  keys(raw.base,fields)
  if (JSON.stringify({base:raw.base,patch}).length > 240000 ||
      Object.values(raw.base).some(value => typeof value === 'string' && value.length > 200000))
   throw error('MOBILE_RESOURCE_REVIEW_LIMIT')
  const base = json(raw.base)
  if (!fields.length || Object.keys(base).length !== fields.length) invalid()
  const {source,after,workingDigest} = await previewCardChange(path,patch)
  digest(workingDigest)
  const value = (card,field) => card[field] ?? (field === 'tags' || field === 'alternate_greetings' ? [] : '')
  if (fields.some(field => stable(base[field]) !== stable(value(source,field)))) throw error('MOBILE_RESOURCE_STALE')
  capabilities.assertContent({ ...source, ...patch })
  const changes = {}
  for (const field of fields) {
   const before = value(source,field), next = value(after,field)
   if (stable(before) === stable(next)) delete patch[field]
   else changes[field] = { before, after:next }
  }
  const result = { changes, patch, digest:digestOfCard(source), version:versionOf(await load('resources')) }
  if (raw.mode !== 'copy' && Object.keys(changes).length) {
   purgeCardReviews()
   while (cardReviews.size >= 32) cardReviews.delete(cardReviews.keys().next().value)
   result.reviewTicket = randomUUID()
   cardReviews.set(result.reviewTicket,{
    proof:digestOf({path,digest:result.digest,patch,version:result.version}),
    workingDigest,name:source.name,expiry:now()+15*60*1000,
   })
  }
  return result
 }
 async function previewWorldbookEdit(raw) {
  assertOpen()
  if (!readWorldBookForReview || !saveReviewedWorldBook) throw error('MOBILE_RESOURCE_DEPS')
  keys(raw, ['source','expectedDigest','update'])
  const source = locatorOf(raw.source), expectedDigest = digest(raw.expectedDigest)
  const update = worldBookUpdateOf(raw.update)
  const refs = (update.operations || []).filter(operation => operation.op !== 'add').map(operation => operation.ref)
  if (new Set(refs).size !== refs.length) invalid()
  const record = await readWorldBookForReview(source)
  if (digestOfBook(record) !== expectedDigest) throw error('MOBILE_RESOURCE_STALE')
  const knownRefs = new Set(record.view.entries.map(entry => entry.ref))
  if (refs.some(ref => !knownRefs.has(ref))) invalid()
  const entries = []
  const compareFields = (left, right) => {
   const changes = []
   for (const field of new Set([...Object.keys(left || {}), ...Object.keys(right || {})])) {
    const before = Object.hasOwn(left || {}, field) ? { value: left[field] } : {}
    const after = Object.hasOwn(right || {}, field) ? { value: right[field] } : {}
    if (stable(before) !== stable(after)) changes.push({ field, before, after })
   }
   return changes
  }
  let reviewed
  try {
   capabilities.assertContent(record.document)
  } catch { throw error('MOBILE_RESOURCE_CAPABILITY') }
  try {
   reviewed = updateWorldBookDocument(record.document, update, (op, ref, left, right) => {
    const fields = compareFields(left, right)
    if (fields.length || op !== 'update') entries.push({ op, ref, label: String(right?.comment || left?.comment || ref), fields })
   })
  } catch { throw error('MOBILE_RESOURCE_INVALID') }
  try { capabilities.assertContent(reviewed.document) }
  catch { throw error('MOBILE_RESOURCE_CAPABILITY') }
  const { entries: _before, ...beforeBook } = record.view.raw
  const { entries: _after, ...afterBook } = reviewed.view.raw
  const changes = { book: compareFields(beforeBook, afterBook), entries }
  if (JSON.stringify(changes).length > 240000 || Buffer.byteLength(JSON.stringify(reviewed.document, null, 2)) > 2 * 1024 * 1024)
   throw error('MOBILE_RESOURCE_REVIEW_LIMIT')
  const version = versionOf(await load('resources'))
  if (!changes.book.length && !entries.length) return { changes, update, digest: expectedDigest, version }
  for (const [id, review] of bookReviews) if (review.expiry <= now()) bookReviews.delete(id)
  // Bound after-images independently from the existing card ticket cache.
  while (bookReviews.size >= 16) bookReviews.delete(bookReviews.keys().next().value)
  const reviewTicket = randomUUID()
  bookReviews.set(reviewTicket, { proof: digestOf({ source, expectedDigest, update, version }),
   workingDigest: digest(record.workingDigest), document: reviewed.document, expiry: now() + 15 * 60 * 1000 })
  return { changes, update, digest: expectedDigest, version, reviewTicket }
 }
 async function worldbookVersion(source, editor = false) {
  assertOpen()
  const locator = locatorOf(source)
  const record = editor ? await readWorldBookForReview(locator) : await readWorldBook(locator)
  if (!record || !record.view) throw Object.assign(new Error('世界书不存在'), { code: 'MOBILE_RESOURCE_TARGET' })
  return { kind: 'worldbook', source: record.source || clone(source), digest: digestOfBook(record), version: versionOf(await load('resources')),
   ...(editor ? { view: record.view } : {}) }
 }
 async function previewApplyToGame({ sessionId, mode, targetPath, sources }) {
  assertOpen()
  identity(sessionId)
  const payload = { sessionId, mode, ...(mode === 'card' ? { targetPath: resourcePath(targetPath) } : { sources: (Array.isArray(sources) ? sources : [sources]).map(locatorOf) }) }
  const chat = await chatForSession(sessionId)
  if (!chat || !['story','script'].includes(chat.mode)) throw Object.assign(new Error('请先打开游玩会话'), { code: 'MOBILE_RESOURCE_TARGET' })
  const target = gameTargetOf(chat, sessionId)
  const resolution = await resolveReplacement(chat, payload, undefined)
  const patch = resolution.patch
  const beforeBook = chat.openingWorldbookSnapshot?.document ?? null
  const afterBook = patch.openingWorldbookSnapshot?.document ?? null
  const summary = {
   card: { fields: cardFieldChanges(chat.cardDefinitionSnapshot, resolution.card), identityChange: mode === 'card' && chat.cardPath !== payload.targetPath ? { from: chat.cardPath, to: payload.targetPath } : null },
   worldbook: { entries: bookEntryChanges(beforeBook, afterBook), sourceChange: stable(chat.openingWorldbookSnapshot?.source ?? null) !== stable(patch.openingWorldbookSnapshot?.source ?? null) ? { from: chat.openingWorldbookSnapshot?.source ?? null, to: patch.openingWorldbookSnapshot?.source ?? null } : null },
   preserves: ['guides','用户偏好快照','消息历史','开场白','输入草稿'],
   effect: 'next-turn-only'
  }
  return { sessionId, mode, ...(mode === 'card' ? { targetPath: payload.targetPath } : { sources: payload.sources }), target,
   gameDigest: resolution.digest, resourceDigest: resolution.resourceDigest, summary }
 }
 async function cardManagementView() {
  assertOpen()
  if (!cardManagement) throw error('MOBILE_RESOURCE_DEPS')
  const view = await cardManagement.view()
  return { ...view, version: versionOf(await load('resources')) }
 }
 async function previewCardDelete(paths) {
  assertOpen()
  if (!cardManagement) throw error('MOBILE_RESOURCE_DEPS')
  const preview = await cardManagement.previewDelete(paths)
  return { ...preview, version: versionOf(await load('resources')) }
 }
 return Object.freeze({
  libraryVersion: async () => versionOf(await load('resources')),
  cardVersion, previewCardEdit, previewWorldbookEdit, worldbookVersion, presetVersion, previewPresetUpload, previewApplyToGame, cardManagementView, previewCardDelete,
  query: async (owner, requestId) => {
   assertOpen(); identity(owner); identity(requestId)
   const journal = await load(owner)
   const receipt = journal?.receipts?.[requestId]
   if (receipt) {
    const plan = journal?.plans?.[requestId]
    if (plan && plan.hash !== receipt.hash) throw error('MOBILE_RESOURCE_CONFLICT')
    return clone(receipt.response)
   }
   if (owner !== 'resources') {
    const chat = await chatForSession(owner)
    const chatSide = chat?.mobileResourceReceipts?.[requestId]
    if (chatSide) {
     const result = await exclusive(owner, () => finishProjection(owner, requestId))
     await planWrite(owner, doc => ({ ...doc, receipts: { ...doc.receipts, [requestId]: { ...chatSide, response: result } } }))
     return result
    }
   }
   const plan = journal?.plans?.[requestId]
   if (live.has(owner + ':' + requestId)) return { requestId, status: 'running' }
   if (!plan) return null
   if (owner === 'resources') { const saved = await exclusive(owner, () => recoverLibrary(plan)); if (saved) return saved }
   if (plan.status === 'running' || plan.status === 'planned') {
    await planWrite(owner, doc => ({ ...doc, plans: { ...doc.plans, [requestId]: { ...doc.plans[requestId], status: 'interrupted', errorCode: 'MOBILE_RESOURCE_INTERRUPTED', updatedAt: now() } } }))
    return { requestId, status: 'interrupted', errorCode: 'MOBILE_RESOURCE_INTERRUPTED' }
   }
   if (plan.status === 'completed') return clone(journal.receipts[requestId]?.response || { requestId, status: 'completed' })
   return { requestId, status: plan.status, errorCode: plan.errorCode }
  },
  commit(raw) {
   assertOpen()
   let request, hash, owner
   try { request = requestOf(raw); hash = hashOf(request); owner = ownerOf(request) }
   catch (cause) { return Promise.reject(cause) }
   const key = owner + ':' + request.requestId
   const existing = live.get(key)
   if (existing) { if (existing.hash !== hash) return Promise.reject(error('MOBILE_RESOURCE_CONFLICT')); return existing.promise }
   const promise = Promise.resolve().then(() => execute(owner, request, hash)).finally(() => { if (live.get(key)?.promise === promise) live.delete(key) })
   live.set(key, { hash, promise })
   return promise
  },
  close() {
   if (!closing) { closed = true; closing = Promise.allSettled([...live.values()].map(item => item.promise)).then(() => {}) }
   return closing
  }
 })
}

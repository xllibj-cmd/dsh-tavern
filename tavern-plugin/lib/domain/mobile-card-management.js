import { createHash } from 'node:crypto'
import { safeResourceName, normalizeResourcePath } from './file-resources.js'

const error = code => Object.assign(new Error(code), { code })
const invalid = () => { throw error('MOBILE_RESOURCE_INVALID') }
const stable = value => Array.isArray(value)
  ? '[' + value.map(stable).join(',') + ']'
  : value && typeof value === 'object'
    ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}'
    : JSON.stringify(value ?? null)
const digestOf = value => createHash('sha256').update(stable(value ?? null)).digest('hex')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))
function keys(value, allowed) { if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) invalid() }
function text(value, limit) {
  if (typeof value !== 'string' || !value.length || value.length > limit || /[\u0000-\u001f]/.test(value)) invalid()
  return value
}
function pathOf(value) {
  if (typeof value !== 'string' || !value.length || value.length > 300 || /[\u0000-\u001f\\]/.test(value)) invalid()
  try { if (normalizeResourcePath(value, 'card') !== value || !value.startsWith('cards/')) invalid() } catch { invalid() }
  return value
}
function identity(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value) || value === 'prototype' || Object.hasOwn(Object.prototype, value)) invalid()
  return value
}
function groupName(value) { const name = text(value, 80).trim(); if (!name) invalid(); return name }
function fileName(value) {
  const name = text(value, 120).trim()
  if (!name || /[/\\]/.test(name)) invalid()
  try { if (safeResourceName(name) !== name) invalid() } catch { invalid() }
  return name
}
function hashOf(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) invalid()
  return value
}
function digestOfCard(card, fallback = null) {
  if (object(card)) return digestOf({
    path: card.path || '', name: card.name || '', description: card.description || '',
    personality: card.personality || '', scenario: card.scenario || '', first_mes: card.first_mes || '',
    mes_example: card.mes_example || '', system_prompt: card.system_prompt || '',
    post_history_instructions: card.post_history_instructions || '', creator_notes: card.creator_notes || '',
    alternate_greetings: card.alternate_greetings || [], tags: card.tags || [],
    character_book: card.character_book ?? null, extensions: card.extensions ?? null
  })
  if (!fallback) throw error('MOBILE_RESOURCE_TARGET')
  return digestOf({ unavailable: true, path: fallback.path || '', name: fallback.name || '', readError: fallback.readError || '' })
}
function normalizeOrganization(value) {
  if (!object(value) || !Array.isArray(value.groups)) invalid()
  const groups = value.groups.map(group => text(group, 80))
  if (new Set(groups).size !== groups.length) invalid()
  if (!object(value.cards)) invalid()
  const cards = {}
  for (const [path, item] of Object.entries(value.cards)) {
    if (!object(item) || Object.keys(item).some(key => !['starred', 'group'].includes(key))) invalid()
    cards[pathOf(path)] = { starred: item.starred === true, group: item.group === undefined || item.group === '' ? '' : groupName(item.group) }
  }
  return { groups, cards }
}

function organizeOperationOf(raw) {
  keys(raw, ['action', 'name', 'group', 'paths', 'starred'])
  if (raw.action === 'create') {
    if (Object.hasOwn(raw, 'group') || Object.hasOwn(raw, 'paths') || Object.hasOwn(raw, 'starred')) invalid()
    return { action: 'create', name: groupName(raw.name) }
  }
  if (raw.action === 'rename') {
    if (Object.hasOwn(raw, 'paths') || Object.hasOwn(raw, 'starred')) invalid()
    return { action: 'rename', group: text(raw.group, 80), name: groupName(raw.name) }
  }
  if (raw.action === 'delete') {
    if (Object.hasOwn(raw, 'name') || Object.hasOwn(raw, 'paths') || Object.hasOwn(raw, 'starred')) invalid()
    return { action: 'delete', group: text(raw.group, 80) }
  }
  if (raw.action !== 'cards') invalid()
  if (Object.hasOwn(raw, 'name')) invalid()
  if (!Array.isArray(raw.paths) || !raw.paths.length || raw.paths.length > 200) invalid()
  const paths = [...new Set(raw.paths.map(pathOf))]
  if (paths.length !== raw.paths.length) invalid()
  if (raw.group !== undefined) raw.group = raw.group === '' ? '' : groupName(raw.group)
  if (raw.starred !== undefined && typeof raw.starred !== 'boolean') invalid()
  if (raw.group === undefined && raw.starred === undefined) invalid()
  return { action: 'cards', paths, ...(raw.group === undefined ? {} : { group: raw.group }), ...(raw.starred === undefined ? {} : { starred: raw.starred }) }
}
function organizePayloadOf(raw) {
  keys(raw, ['operation', 'expectedOrganizationDigest', 'expectedLibraryDigest'])
  return { kind: 'resource.cardOrganize', operation: organizeOperationOf(raw.operation), expectedOrganizationDigest: hashOf(raw.expectedOrganizationDigest), expectedLibraryDigest: hashOf(raw.expectedLibraryDigest) }
}
function renamePayloadOf(raw) {
  keys(raw, ['path', 'expectedDigest', 'name'])
  return { kind: 'resource.cardRename', path: pathOf(raw.path), expectedDigest: hashOf(raw.expectedDigest), name: fileName(raw.name) }
}
function deletePayloadOf(raw) {
  keys(raw, ['path', 'expectedDigest', 'deleteChats', 'chatIds'])
  if (typeof raw.deleteChats !== 'boolean' || !Array.isArray(raw.chatIds) || raw.chatIds.length > 200) invalid()
  const chatIds = raw.chatIds.map(value => text(value, 160))
  if (new Set(chatIds).size !== chatIds.length) invalid()
  if (!raw.deleteChats && chatIds.length) invalid()
  return { kind: 'resource.cardDelete', path: pathOf(raw.path), expectedDigest: hashOf(raw.expectedDigest), deleteChats: raw.deleteChats, chatIds }
}
function planOf(raw) {
  keys(raw, ['requestId', 'hash', 'payload'])
  identity(raw.requestId); hashOf(raw.hash)
  const kind = raw.payload?.kind
  const input = { ...raw.payload }
  delete input.kind
  if (kind === 'resource.cardOrganize') raw.payload = organizePayloadOf(input)
  else if (kind === 'resource.cardRename') raw.payload = renamePayloadOf(input)
  else if (kind === 'resource.cardDelete') raw.payload = deletePayloadOf(input)
  else invalid()
  return structuredClone({ requestId: raw.requestId, hash: raw.hash, kind: raw.payload.kind, payload: raw.payload })
}
export function parseMobileCardManagementPayload(kind, raw) {
  if (kind === 'resource.cardOrganize') return organizePayloadOf(raw)
  if (kind === 'resource.cardRename') return renamePayloadOf(raw)
  if (kind === 'resource.cardDelete') return deletePayloadOf(raw)
  invalid()
}
const sortedIds = values => [...values].sort((left, right) => left.localeCompare(right))
function sameIdSet(left, right) {
  const a = sortedIds(left), b = sortedIds(right)
  return a.length === b.length && a.every((value, index) => value === b[index])
}

/** Phone-only card library management. The caller owns the durable request journal. */
export function createMobileCardManagement(options) {
  for (const name of ['readOrganization', 'updateOrganization', 'listCards', 'readCard', 'renameCard', 'deleteCard', 'listPlayChats', 'deleteChat', 'readOperationReceipt']) {
    if (typeof options?.[name] !== 'function') throw Object.assign(new Error('手机人物卡管理依赖缺失: ' + name), { code: 'MOBILE_RESOURCE_DEPS' })
  }
  const deps = { finalizeCardDeletion: async () => {}, ...options }
  async function stateOf() {
    const organization = normalizeOrganization(await deps.readOrganization())
    const listed = await deps.listCards()
    if (!Array.isArray(listed) || listed.length > 2000) throw error('MOBILE_RESOURCE_RECORD')
    const cards = []
    for (const summary of listed) {
      const path = pathOf(summary?.path)
      const detail = await deps.readCard(path).catch(() => undefined)
      const digest = digestOfCard(detail, summary)
      cards.push({ ...summary, path, digest, starred: summary?.starred === true, group: summary?.group || '' })
    }
    return {
      organization, cards,
      organizationDigest: digestOf(organization),
      libraryDigest: digestOf(cards.map(card => ({ path: card.path, name: card.name || '', digest: card.digest })))
    }
  }
  function resultOf(state) {
    return { groups: structuredClone(state.organization.groups), organizationDigest: state.organizationDigest, libraryDigest: state.libraryDigest }
  }
  async function organize(plan) {
    const proof = await proofOf(plan, 'resource.cardOrganize', 'card-organization.json')
    if (proof) return resultOf(await stateOf())
    const current = await stateOf()
    if (current.organizationDigest !== plan.payload.expectedOrganizationDigest || current.libraryDigest !== plan.payload.expectedLibraryDigest) throw error('MOBILE_RESOURCE_STALE')
    await deps.updateOrganization(plan.payload.operation, current.cards.map(card => card.path), { requestId: plan.requestId, hash: plan.hash, kind: plan.kind, expectedOrganizationDigest: plan.payload.expectedOrganizationDigest })
    return resultOf(await stateOf())
  }
  async function proofOf(plan, kind, expectedPath = '') {
    const proof = await deps.readOperationReceipt(plan.requestId)
    if (!proof) return null
    if (!object(proof) || proof.schema !== 1 || proof.requestId !== plan.requestId || proof.hash !== plan.hash || proof.kind !== kind) throw error('MOBILE_RESOURCE_CONFLICT')
    if (expectedPath && proof.path !== expectedPath) throw error('MOBILE_RESOURCE_CONFLICT')
    return proof
  }
  async function rename(plan) {
    const proof = await proofOf(plan, 'resource.cardRename')
    if (proof) {
      const card = await deps.readCard(proof.path).catch(() => undefined)
      if (!card) throw error('MOBILE_RESOURCE_TARGET')
      return { path: proof.path, oldPath: plan.payload.path, name: card.name || plan.payload.name }
    }
    const source = await deps.readCard(plan.payload.path).catch(() => undefined)
    if (!source) throw error('MOBILE_RESOURCE_TARGET')
    if (digestOfCard(source) !== plan.payload.expectedDigest) throw error('MOBILE_RESOURCE_STALE')
    const renamed = await deps.renameCard(plan.payload.path, plan.payload.name)
    if (!renamed?.path) throw error('MOBILE_RESOURCE_FAILED')
    return { path: renamed.path, oldPath: plan.payload.path, name: renamed.name || plan.payload.name }
  }
  async function removeChats(path, chatIds) {
    const current = await deps.listPlayChats([path])
    if (current.some(chat => !chatIds.includes(chat.chatId))) throw error('MOBILE_RESOURCE_STALE')
    for (const id of sortedIds(chatIds)) {
      const result = await deps.deleteChat(id, path)
      if (!object(result) || (result.removed !== true && result.removed !== false)) throw error('MOBILE_CARD_CHAT_DELETE_FAILED')
    }
    return sortedIds(chatIds)
  }
  async function removeCard(plan) {
    const proof = await proofOf(plan, 'resource.cardDelete', plan.payload.path)
    if (proof) {
      // Never project deletion onto a subsequently imported same-path card.
      if (await deps.readCard(plan.payload.path)) throw error('MOBILE_RESOURCE_CONFLICT')
      await deps.finalizeCardDeletion(plan.payload.path)
      const chatsRemoved = plan.payload.deleteChats ? await removeChats(plan.payload.path, plan.payload.chatIds) : []
      return { deleted: true, path: plan.payload.path, chatsRemoved }
    }
    const source = await deps.readCard(plan.payload.path).catch(() => undefined)
    if (!source) throw error('MOBILE_RESOURCE_TARGET')
    if (digestOfCard(source) !== plan.payload.expectedDigest) throw error('MOBILE_RESOURCE_STALE')
    if (plan.payload.deleteChats) {
      const chats = await deps.listPlayChats([plan.payload.path])
      if (!sameIdSet(chats.map(chat => chat.chatId), plan.payload.chatIds)) throw error('MOBILE_RESOURCE_STALE')
    }
    const result = await deps.deleteCard(plan.payload.path)
    if (result?.deleted !== true) throw error('MOBILE_RESOURCE_FAILED')
    await deps.finalizeCardDeletion(plan.payload.path)
    const chatsRemoved = plan.payload.deleteChats ? await removeChats(plan.payload.path, plan.payload.chatIds) : []
    return { deleted: true, path: plan.payload.path, chatsRemoved }
  }
  async function run(plan) {
    if (plan.kind === 'resource.cardOrganize') return organize(plan)
    if (plan.kind === 'resource.cardRename') return rename(plan)
    return removeCard(plan)
  }
  return Object.freeze({
    view: async () => {
      const state = await stateOf()
      return { groups: state.organization.groups, cards: state.cards, organizationDigest: state.organizationDigest, libraryDigest: state.libraryDigest }
    },
    previewDelete: async paths => {
      if (!Array.isArray(paths) || !paths.length || paths.length > 100) throw error('MOBILE_RESOURCE_INVALID')
      const wanted = [...new Set(paths.map(pathOf))]
      if (wanted.length !== paths.length) throw error('MOBILE_RESOURCE_INVALID')
      const state = await stateOf()
      const chats = await deps.listPlayChats(wanted)
      const cards = wanted.map(path => {
        const card = state.cards.find(item => item.path === path)
        if (!card) throw error('MOBILE_RESOURCE_TARGET')
        const own = chats.filter(chat => chat.cardPath === path)
        return {
          path, name: card.name, digest: card.digest, chatIds: sortedIds(own.map(chat => chat.chatId)),
          deleteChatsAvailable: own.length <= 200, deleteChatsLimit: 200,
          chats: own.map(chat => ({ chatId: chat.chatId, sessionId: chat.sessionId, title: chat.title, cardPath: chat.cardPath, cardName: chat.cardName }))
        }
      })
      return { cards, organizationDigest: state.organizationDigest, libraryDigest: state.libraryDigest }
    },
    execute: async raw => run(planOf(raw)),
    recover: async raw => {
      const plan = planOf(raw)
      // A planned request is not authority to execute it. Only a receipt
      // committed with the resource effect permits projection recovery.
      const proof = await proofOf(plan, plan.kind, plan.kind === 'resource.cardOrganize' ? 'card-organization.json' : plan.kind === 'resource.cardDelete' ? plan.payload.path : '')
      return proof ? run(plan) : null
    }
  })
}

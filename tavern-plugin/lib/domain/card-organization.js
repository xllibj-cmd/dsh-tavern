import { createHash } from 'node:crypto'

const FILE = 'card-organization.json'
// Same canonical JSON as the mobile domain; version and receipts are not state.
const stable = value => Array.isArray(value)
  ? '[' + value.map(stable).join(',') + ']'
  : value && typeof value === 'object'
    ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}'
    : JSON.stringify(value ?? null)

function normalize(value) {
  const groups = [...new Set((Array.isArray(value?.groups) ? value.groups : []).filter(name => typeof name === 'string' && name.trim()))]
  const cards = Object.fromEntries(Object.entries(value?.cards || {}).map(([path, item]) => [path, {
    starred: item?.starred === true,
    group: groups.includes(item?.group) ? item.group : ''
  }]))
  return { version: 1, groups, cards }
}

/** Local library organization, kept separate from exported author content. */
export function createCardOrganization(store) {
  const read = async () => normalize(await store.readJson(FILE))
  async function readOperationReceipt(id) {
    const current = await store.readJson(FILE)
    return Object.hasOwn(current?.operationReceipts || {}, id) ? structuredClone(current.operationReceipts[id]) : null
  }
  async function update(input, availablePaths, operationIdentity) {
    if (operationIdentity && (typeof operationIdentity.requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(operationIdentity.requestId) || operationIdentity.requestId === 'prototype' || Object.hasOwn(Object.prototype, operationIdentity.requestId) || !/^[a-f0-9]{64}$/.test(operationIdentity.hash) || typeof operationIdentity.kind !== 'string' || !operationIdentity.kind)) throw new Error('整理操作身份无效')
    const identity = operationIdentity && structuredClone(operationIdentity)
    return normalize(await store.updateJson(FILE, current => {
      if (identity && Object.hasOwn(current?.operationReceipts || {}, identity.requestId)) {
        const receipt = current.operationReceipts[identity.requestId]
        if (receipt.schema !== 1 || receipt.requestId !== identity.requestId || receipt.hash !== identity.hash || receipt.kind !== identity.kind || receipt.path !== FILE) throw Object.assign(new Error('资源操作身份冲突'), { code: 'MOBILE_RESOURCE_CONFLICT' })
        return current
      }
      const state = normalize(current)
      if (identity?.expectedOrganizationDigest !== undefined) {
        const digest = createHash('sha256').update(stable({ groups: state.groups, cards: state.cards })).digest('hex')
        if (digest !== identity.expectedOrganizationDigest) throw Object.assign(new Error('人物卡整理已变化'), { code: 'MOBILE_RESOURCE_STALE' })
      }
      const name = String(input.name || '').trim()
      const requireName = () => {
        if (!name || name.length > 80) throw new Error('分组名称请填写 1–80 个字符')
        if (state.groups.includes(name)) throw new Error('已有同名分组')
      }
      if (input.action === 'create') {
        requireName()
        state.groups.push(name)
      } else if (input.action === 'rename' || input.action === 'delete') {
        if (!state.groups.includes(input.group)) throw new Error('分组不存在，请刷新列表')
        if (input.action === 'rename') requireName()
        state.groups = state.groups.flatMap(group => group !== input.group ? [group] : input.action === 'rename' ? [name] : [])
        for (const card of Object.values(state.cards)) {
          if (card.group === input.group) card.group = input.action === 'rename' ? name : ''
        }
      } else if (input.action === 'cards') {
        if (!Array.isArray(input.paths) || !input.paths.length || input.paths.some(path => !availablePaths.includes(path))) throw new Error('请选择有效的人物卡')
        if (input.group !== undefined && input.group !== '' && !state.groups.includes(input.group)) throw new Error('分组不存在，请刷新列表')
        if (input.starred !== undefined && typeof input.starred !== 'boolean') throw new Error('星标状态无效')
        for (const path of input.paths) state.cards[path] = {
          ...(state.cards[path] || { starred: false, group: '' }),
          ...(input.group !== undefined ? { group: input.group } : {}),
          ...(input.starred !== undefined ? { starred: input.starred } : {})
        }
      } else throw new Error('未知的人物卡整理操作')
      return { ...state, ...(current?.operationReceipts || identity ? { operationReceipts: {
        ...current?.operationReceipts,
        ...(identity ? { [identity.requestId]: { schema: 1, requestId: identity.requestId, hash: identity.hash, kind: identity.kind, path: FILE } } : {})
      } } : {}) }
    }))
  }
  async function movePath(from, to) {
    if (from === to) return
    await store.updateJson(FILE, current => {
      const state = normalize(current)
      if (state.cards[from]) {
        if (to) state.cards[to] = state.cards[from]
        delete state.cards[from]
      }
      return { ...state, ...(current?.operationReceipts ? { operationReceipts: current.operationReceipts } : {}) }
    })
  }
  async function project(cards) {
    const state = await read()
    return cards.map(card => ({ ...card, ...(state.cards[card.path] || { starred: false, group: '' }) }))
      .sort((a, b) => Number(b.starred) - Number(a.starred))
  }
  return { read, update, movePath, project, readOperationReceipt }
}

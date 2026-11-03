import test from 'node:test'
import assert from 'node:assert/strict'
import { createMobileCardManagement } from '../tavern-plugin/lib/domain/mobile-card-management.js'

function fixture() {
  const cards = new Map([
    ['cards/a.json', { path: 'cards/a.json', name: '甲', description: 'A' }],
    ['cards/b.json', { path: 'cards/b.json', name: '乙', description: 'B' }]
  ])
  const organization = { version: 1, groups: ['旧组'], cards: { 'cards/a.json': { starred: true, group: '旧组' } } }
  const chats = [
    { chatId: 'chat-a1', sessionId: 'session-a1', title: '甲一', cardPath: 'cards/a.json', cardName: '甲', mode: 'story' },
    { chatId: 'chat-a2', sessionId: 'session-a2', title: '甲二', cardPath: 'cards/a.json', cardName: '甲', mode: 'play' },
    { chatId: 'chat-b', sessionId: 'session-b', title: '乙', cardPath: 'cards/b.json', cardName: '乙', mode: 'story' }
  ]
  const effects = []
  const receipts = new Map()
  const api = createMobileCardManagement({
    readOrganization: async () => structuredClone(organization),
    updateOrganization: async (operation, availablePaths) => {
      effects.push(['organize', structuredClone(operation)])
      if (operation.action === 'create') {
        if (organization.groups.includes(operation.name)) throw new Error('已有同名分组')
        organization.groups.push(operation.name)
      } else if (operation.action === 'rename') {
        if (!organization.groups.includes(operation.group)) throw new Error('分组不存在')
        organization.groups = organization.groups.map(group => group === operation.group ? operation.name : group)
        for (const value of Object.values(organization.cards)) if (value.group === operation.group) value.group = operation.name
      } else if (operation.action === 'delete') {
        if (!organization.groups.includes(operation.group)) throw new Error('分组不存在')
        organization.groups = organization.groups.filter(group => group !== operation.group)
        for (const value of Object.values(organization.cards)) if (value.group === operation.group) value.group = ''
      } else if (operation.action === 'cards') {
        if (!Array.isArray(operation.paths) || operation.paths.some(path => !availablePaths.includes(path))) throw new Error('请选择有效的人物卡')
        for (const path of operation.paths) {
          organization.cards[path] = {
            ...(organization.cards[path] || { starred: false, group: '' }),
            ...(operation.group !== undefined ? { group: operation.group } : {}),
            ...(operation.starred !== undefined ? { starred: operation.starred } : {})
          }
        }
      } else throw new Error('未知操作')
      return structuredClone(organization)
    },
    listCards: async () => [...cards.keys()].map(path => ({
      path, name: cards.get(path)?.name || path, hasImage: false,
      starred: organization.cards[path]?.starred === true,
      group: organization.cards[path]?.group || ''
    })),
    readCard: async path => cards.has(path) ? structuredClone(cards.get(path)) : undefined,
    renameCard: async (path, name) => {
      effects.push(['rename', path, name])
      const next = 'cards/' + name.replace(/\.json$/, '') + '.json'
      cards.set(next, { ...cards.get(path), path: next })
      cards.delete(path)
      organization.cards[next] = organization.cards[path] || { starred: false, group: '' }
      delete organization.cards[path]
      return { path: next }
    },
    deleteCard: async path => {
      effects.push(['delete-card', path])
      cards.delete(path)
      delete organization.cards[path]
      return { deleted: true, cardPath: path }
    },
    listPlayChats: async paths => structuredClone(chats.filter(chat => paths.includes(chat.cardPath) && ['story', 'play'].includes(chat.mode))),
    deleteChat: async chatId => {
      effects.push(['delete-chat', chatId])
      const found = chats.findIndex(chat => chat.chatId === chatId)
      if (found < 0) return { removed: false }
      chats.splice(found, 1)
      return { removed: true }
    },
    readOperationReceipt: async requestId => receipts.get(requestId) || null
  })
  return { api, cards, organization, chats, effects, receipts }
}

const requestOf = (payload, requestId = 'request', hash = 'a'.repeat(64)) => {
  const kind = payload.operation ? 'resource.cardOrganize' : payload.deleteChats !== undefined ? 'resource.cardDelete' : 'resource.cardRename'
  return { requestId, hash, payload: { kind, ...payload } }
}

test('管理视图与删除预览绑定卡摘要和完整可见游玩记录集合', async () => {
  const h = fixture()
  const view = await h.api.view()
  assert.deepEqual(view.groups, ['旧组'])
  assert.equal(view.cards.length, 2)
  assert.ok(view.cards.every(card => /^[a-f0-9]{64}$/.test(card.digest)))
  assert.equal(view.organizationDigest.length, 64)
  assert.equal(view.libraryDigest.length, 64)
  const preview = await h.api.previewDelete(['cards/a.json'])
  assert.equal(preview.cards.length, 1)
  assert.equal(preview.cards[0].path, 'cards/a.json')
  assert.deepEqual(preview.cards[0].chatIds, ['chat-a1', 'chat-a2'])
  assert.equal(preview.cards[0].chats.length, 2)
  assert.deepEqual(h.effects, [])
})

test('组织操作检查库和组织摘要；已应用操作可幂等恢复', async () => {
  const h = fixture()
  const before = await h.api.view()
  const created = await h.api.execute(requestOf({
    operation: { action: 'create', name: '常用' },
    expectedOrganizationDigest: before.organizationDigest,
    expectedLibraryDigest: before.libraryDigest
  }))
  assert.deepEqual(created.groups, ['旧组', '常用'])
  const moved = await h.api.execute(requestOf({
    operation: { action: 'cards', paths: ['cards/a.json', 'cards/b.json'], group: '常用' },
    expectedOrganizationDigest: created.organizationDigest,
    expectedLibraryDigest: created.libraryDigest
  }, 'move'))
  assert.equal(h.organization.cards['cards/b.json'].group, '常用')
  const repeated = await h.api.recover(requestOf({
    operation: { action: 'cards', paths: ['cards/a.json', 'cards/b.json'], group: '常用' },
    expectedOrganizationDigest: created.organizationDigest,
    expectedLibraryDigest: created.libraryDigest
  }, 'move', 'b'.repeat(64)))
  assert.deepEqual(repeated.groups, moved.groups)
  const stale = await h.api.execute(requestOf({
    operation: { action: 'cards', paths: ['cards/a.json'], group: '旧组' },
    expectedOrganizationDigest: before.organizationDigest,
    expectedLibraryDigest: before.libraryDigest
  }, 'stale')).then(() => null, error => error)
  assert.equal(stale.code, 'MOBILE_RESOURCE_STALE')
  assert.equal(h.effects.filter(effect => effect[0] === 'organize').length, 2)
})

test('重命名绑定卡摘要，操作证明后可按新身份恢复', async () => {
  const h = fixture()
  const view = await h.api.view()
  const card = view.cards.find(item => item.path === 'cards/a.json')
  const renamed = await h.api.execute(requestOf({ path: card.path, expectedDigest: card.digest, name: '新甲' }))
  assert.equal(renamed.path, 'cards/新甲.json')
  assert.equal(h.cards.has('cards/a.json'), false)
  h.receipts.set('rename-recover', { schema: 1, requestId: 'rename-recover', hash: 'c'.repeat(64), kind: 'resource.cardRename', path: 'cards/新甲.json' })
  const recovered = await h.api.recover(requestOf({ path: 'cards/a.json', expectedDigest: card.digest, name: '新甲' }, 'rename-recover', 'c'.repeat(64)))
  assert.equal(recovered.path, 'cards/新甲.json')
  assert.equal(h.effects.filter(effect => effect[0] === 'rename').length, 1)
})

test('删除前绑定完整游玩记录集合，集合变化拒绝且不删卡', async () => {
  const h = fixture()
  const view = await h.api.view()
  const card = view.cards.find(item => item.path === 'cards/a.json')
  const stale = await h.api.execute(requestOf({
    path: card.path, expectedDigest: card.digest, deleteChats: true, chatIds: ['chat-a1']
  })).then(() => null, error => error)
  assert.equal(stale.code, 'MOBILE_RESOURCE_STALE')
  assert.deepEqual(h.effects, [])
  assert.equal(h.cards.has(card.path), true)
  await assert.rejects(h.api.execute(requestOf({ path: card.path, expectedDigest: card.digest, deleteChats: true, chatIds: ['chat-a1', 'chat-b'] })),
    { code: 'MOBILE_RESOURCE_STALE' })
})

test('删除卡后按确认集合同删游玩记录；中断后凭证明补删且幂等', async () => {
  const h = fixture()
  const view = await h.api.view()
  const card = view.cards.find(item => item.path === 'cards/a.json')
  const request = requestOf({ path: card.path, expectedDigest: card.digest, deleteChats: true, chatIds: ['chat-a1', 'chat-a2'] }, 'delete')
  const deleted = await h.api.execute(request)
  assert.equal(deleted.deleted, true)
  assert.deepEqual(deleted.chatsRemoved.sort(), ['chat-a1', 'chat-a2'])
  assert.equal(h.cards.has(card.path), false)
  assert.equal(h.chats.length, 1)

  const second = fixture()
  const secondView = await second.api.view()
  const secondCard = secondView.cards.find(item => item.path === 'cards/a.json')
  second.receipts.set('interrupted', { schema: 1, requestId: 'interrupted', hash: 'd'.repeat(64), kind: 'resource.cardDelete', path: secondCard.path })
  second.cards.delete(secondCard.path)
  const recovered = await second.api.recover(requestOf({
    path: secondCard.path, expectedDigest: secondCard.digest, deleteChats: true, chatIds: ['chat-a1', 'chat-a2']
  }, 'interrupted', 'd'.repeat(64)))
  assert.equal(recovered.deleted, true)
  assert.deepEqual(recovered.chatsRemoved.sort(), ['chat-a1', 'chat-a2'])
  assert.equal(second.chats.length, 1)
  assert.deepEqual(second.effects.filter(effect => effect[0] === 'delete-card'), [])
})

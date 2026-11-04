import test from 'node:test'
import assert from 'node:assert/strict'
import { createMobileResourceEdits } from '../tavern-plugin/lib/domain/mobile-resource-edits.js'

function fixture(options = {}) {
  const files = new Map()
  const store = {
    async readJson(path) { return files.has(path) ? structuredClone(files.get(path)) : undefined },
    async writeJson(path, value) { files.set(path, structuredClone(value)) },
    async updateJson(path, mutate) {
      const next = await mutate(files.has(path) ? structuredClone(files.get(path)) : undefined)
      if (next !== undefined) files.set(path, structuredClone(next))
      if (options.cutPlanned && Object.values(next?.plans || {}).some(plan => plan.status === 'planned')) { options.cutPlanned = false; throw new Error('cut after planned commit') }
      return files.has(path) ? structuredClone(files.get(path)) : undefined
    }
  }
  const calls = []
  const view = { groups: ['常用'], cards: [{ path: 'cards/a.json', name: '甲', digest: 'a'.repeat(64), starred: false, group: '' }], organizationDigest: 'b'.repeat(64), libraryDigest: 'c'.repeat(64) }
  const cardManagement = {
    view: async () => { calls.push(['view']); return structuredClone(view) },
    previewDelete: async paths => { calls.push(['preview', paths]); return { cards: [{ path: 'cards/a.json', name: '甲', digest: 'a'.repeat(64), chatIds: [], chats: [] }], organizationDigest: view.organizationDigest, libraryDigest: view.libraryDigest } },
    execute: async plan => { calls.push(['execute', plan]); return { groups: ['常用'], organizationDigest: 'd'.repeat(64), libraryDigest: view.libraryDigest } },
    recover: async plan => { calls.push(['recover', plan]); return { groups: ['常用'], organizationDigest: 'd'.repeat(64), libraryDigest: view.libraryDigest } }
  }
  const service = createMobileResourceEdits({
    store, cardManagement,
    readCard: async () => ({}), updateCard: async () => ({}), importCard: async () => ({}),
    readWorldBook: async () => ({}), updateWorldBook: async () => ({}), importWorldBook: async () => ({}),
    chatForSession: async () => null, updateChat: async () => ({}), applyCardReplacement: async () => ({})
  })
  return { service, files, calls }
}

const organizeRequest = (requestId, digest = 'b'.repeat(64), different = false) => ({
  requestId, sessionId: 'resources', kind: 'resource.cardOrganize', target: { version: 0 },
  payload: {
    operation: { action: 'cards', paths: ['cards/a.json'], group: '常用', ...(different ? { starred: true } : {}) },
    expectedOrganizationDigest: digest,
    expectedLibraryDigest: 'c'.repeat(64)
  }
})

test('手机资源事务暴露管理视图与删除预览并带持久版本', async () => {
  const h = fixture()
  const management = await h.service.cardManagementView()
  assert.equal(management.version, 0)
  assert.deepEqual(management.groups, ['常用'])
  const preview = await h.service.previewCardDelete(['cards/a.json'])
  assert.equal(preview.version, 0)
  assert.deepEqual(preview.cards[0].chatIds, [])
  assert.deepEqual(h.calls.map(call => call[0]), ['view', 'preview'])
})

test('人物卡组织操作走持久请求，重复身份幂等且异参拒绝', async () => {
  const h = fixture()
  const first = await h.service.commit(organizeRequest('organize-1'))
  assert.equal(first.status, 'completed')
  assert.deepEqual(first.result.groups, ['常用'])
  assert.deepEqual((await h.service.commit(organizeRequest('organize-1'))).result, first.result)
  await assert.rejects(h.service.commit(organizeRequest('organize-1', 'b'.repeat(64), true)), { code: 'MOBILE_RESOURCE_CONFLICT' })
  assert.equal(h.calls.filter(call => call[0] === 'execute').length, 1)
  assert.equal(h.files.get('mobile-resource-commands/resources.json').version, 1)
})

test('人物卡重命名和删除请求使用同一事务边界与目标版本', async () => {
  const h = fixture()
  const rename = await h.service.commit({
    requestId: 'rename-1', sessionId: 'resources', kind: 'resource.cardRename', target: { version: 0 },
    payload: { path: 'cards/a.json', expectedDigest: 'a'.repeat(64), name: '新甲' }
  })
  assert.equal(rename.status, 'completed')
  const deleted = await h.service.commit({
    requestId: 'delete-1', sessionId: 'resources', kind: 'resource.cardDelete', target: { version: 1 },
    payload: { path: 'cards/a.json', expectedDigest: 'a'.repeat(64), deleteChats: false, chatIds: [] }
  })
  assert.equal(deleted.status, 'completed')
  assert.deepEqual(h.calls.filter(call => call[0] === 'execute').map(call => call[1].payload.kind), ['resource.cardRename', 'resource.cardDelete'])
  await assert.rejects(h.service.commit({ requestId: 'bad', sessionId: 'resources', kind: 'resource.cardDelete', target: { version: 2 }, payload: { path: '../a.json', expectedDigest: 'a'.repeat(64), deleteChats: false, chatIds: [] } }), { code: 'MOBILE_RESOURCE_INVALID' })
})

test('planned 持久化后进程退出，查询收敛为 interrupted 且不执行副作用', async () => {
  const h = fixture({ cutPlanned: true })
  await assert.rejects(h.service.commit(organizeRequest('planned-cut')), /cut after planned commit/)
  const queried = await h.service.query('resources', 'planned-cut')
  assert.equal(queried.status, 'interrupted')
  assert.equal(queried.errorCode, 'MOBILE_RESOURCE_INTERRUPTED')
  assert.equal(h.calls.some(call => call[0] === 'execute'), false)
})

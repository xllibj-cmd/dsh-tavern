import assert from 'node:assert/strict'
import test from 'node:test'

import { createResourceGraph } from '../tavern-plugin/lib/domain/resource-graph.js'

function harness(fault) {
  const resourcePaths = new Set(['cards/old.json'])
  let operation = null
  let index = { chats: [{ id: 'chat-1', cardPath: 'cards/old.json' }] }
  let chat = {
    id: 'chat-1',
    cardPath: 'cards/old.json',
    workspace: {
      sourcePaths: ['cards/old.json'],
      mountedResources: [{ kind: 'card', path: 'cards/old.json', label: 'old' }]
    }
  }
  const organizationMoves = []
  const options = {
    cardOrganization: { async movePath(from, to) { organizationMoves.push([from, to]) } },
    resources: {
      async rename(oldPath) {
        const next = 'cards/new.json'
        if (resourcePaths.has(oldPath)) { resourcePaths.delete(oldPath); resourcePaths.add(next) }
        else if (!resourcePaths.has(next)) throw new Error('missing resource')
        return { oldPath, path: next }
      },
      async remove(target) { resourcePaths.delete(target) }
    },
    presets: { async rename() {}, async remove() {} },
    chats: {
      async readIndex() { return structuredClone(index) },
      async updateIndex(updater) { const next = await updater(await this.readIndex()); if (next !== undefined) await this.writeIndex(next); return next },
      async writeIndex(value) { index = structuredClone(value) },
      async readChat() { return structuredClone(chat) },
      async writeChat(value) { chat = structuredClone(value) }
    },
    operations: {
      async read() { return structuredClone(operation) },
      async write(value) { operation = structuredClone(value) },
      async remove() { operation = null }
    },
    fault
  }
  return {
    options, organizationMoves,
    graph: createResourceGraph(options),
    snapshot() { return { resourcePaths: [...resourcePaths], operation: structuredClone(operation), index: structuredClone(index), chat: structuredClone(chat) } }
  }
}

test('资源已改名但 Chat 投影前崩溃时，重启完成整个资源图', async function () {
  const app = harness(async function ({ stage }) { if (stage === 'resource-renamed') throw new Error('process died') })
  await assert.rejects(app.graph.rename('cards/old.json', 'new.json'), /process died/)
  assert.deepEqual(app.snapshot().resourcePaths, ['cards/new.json'])
  assert.equal(app.snapshot().chat.cardPath, 'cards/old.json')
  assert.equal(app.snapshot().operation.stage, 'resource-renamed')

  await createResourceGraph(Object.assign({}, app.options, { fault: undefined })).recover()

  assert.equal(app.snapshot().operation, null)
  assert.deepEqual(app.organizationMoves, [['cards/old.json', 'cards/new.json']])
  assert.equal(app.snapshot().chat.cardPath, 'cards/new.json')
  assert.equal(app.snapshot().chat.workspace.sourcePaths[0], 'cards/new.json')
  assert.equal(app.snapshot().chat.workspace.mountedResources[0].path, 'cards/new.json')
  assert.equal(app.snapshot().index.chats[0].cardPath, 'cards/new.json')
})

test('资源删除后崩溃时，重启清理 Chat 中的旧引用', async function () {
  const app = harness(async function ({ stage }) { if (stage === 'resource-removed') throw new Error('process died') })
  await assert.rejects(app.graph.remove('cards/old.json', 'card'), /process died/)

  await createResourceGraph(Object.assign({}, app.options, { fault: undefined })).recover()

  assert.deepEqual(app.snapshot().resourcePaths, [])
  assert.deepEqual(app.organizationMoves, [['cards/old.json', null]])
  assert.deepEqual(app.snapshot().chat.workspace.sourcePaths, [])
  assert.deepEqual(app.snapshot().chat.workspace.mountedResources, [])
})

// Real resource and profile stores: recovery proof must cross both durable journals.
async function durableHarness(t, { fault, mutationFault } = {}) {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { default: os } = await import('node:os')
  const { default: path } = await import('node:path')
  const { createFileResourceStore } = await import('../tavern-plugin/lib/domain/file-resources.js')
  const { createProfileDataStore } = await import('../tavern-plugin/lib/profile-data-store.js')
  const { createCardOrganization } = await import('../tavern-plugin/lib/domain/card-organization.js')
  const root = await mkdtemp(path.join(os.tmpdir(), 'graph-proof-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createProfileDataStore({ dataRoot: root })
  const organization = createCardOrganization(store)
  const base = createFileResourceStore({ dataRoot: root })
  await base.importCard({ name: 'old.json' }, { name: 'old' })
  await organization.update({ action: 'cards', paths: ['cards/old.json'], starred: true }, ['cards/old.json'])
  await store.writeJson('index.json', { chats: [{ id: 'one', cardPath: 'cards/old.json' }] })
  await store.writeJson('chat.json', { id: 'one', cardPath: 'cards/old.json', workspace: { mountedResources: [{ path: 'cards/old.json' }] } })
  const options = {
    cardOrganization: organization,
    chats: {
      readIndex: () => store.readJson('index.json'),
      updateIndex: updater => store.updateJson('index.json', updater),
      readChat: () => store.readJson('chat.json'),
      writeChat: chat => store.writeJson('chat.json', chat)
    },
    operations: { read: () => store.readJson('graph.json'), write: operation => store.writeJson('graph.json', operation), remove: () => store.remove('graph.json') }
  }
  const resources = createFileResourceStore({ dataRoot: root, mutationFault })
  return { store, organization, resources, options, graph: createResourceGraph({ ...options, resources, fault }),
    restart() { return createResourceGraph({ ...options, resources: createFileResourceStore({ dataRoot: root }) }) } }
}

for (const window of ['physical-commit', 'resource-renamed']) test(`读取改名凭据先恢复图投影：${window}`, async t => {
  let died = false
  const app = await durableHarness(t, {
    fault({ stage }) { if (window === stage) throw new Error('lost graph response') },
    mutationFault({ journal, side, index }) {
      if (window === 'physical-commit' && !died && journal.label.startsWith('rename-resource:') && side === 'after' && index === 1) {
        died = true
        throw Object.assign(new Error('power loss'), { code: 'DSH_TAVERN_SIMULATED_CRASH' })
      }
    }
  })
  const identity = { requestId: 'graph-rename', hash: 'a'.repeat(64), kind: 'resource.cardRename', expectedOrganizationDigest: 'not receipt data' }
  await assert.rejects(app.resources.withOperationReceipt(identity, () => app.graph.rename('cards/old.json', 'new')))
  assert.equal((await app.store.readJson('chat.json')).cardPath, 'cards/old.json')
  const proof = await app.restart().readOperationReceipt(identity.requestId)
  assert.deepEqual(proof, { schema: 1, requestId: identity.requestId, hash: identity.hash, kind: identity.kind, path: 'cards/new.json' })
  assert.equal((await app.store.readJson('chat.json')).cardPath, proof.path)
  assert.equal((await app.store.readJson('index.json')).chats[0].cardPath, proof.path)
  assert.equal((await app.organization.read()).cards[proof.path].starred, true)
  assert.equal(await app.store.readJson('graph.json'), undefined)
})

test('图投影恢复失败不返回物理改名凭据', async t => {
  const app = await durableHarness(t, { fault({ stage }) { if (stage === 'resource-renamed') throw new Error('projection blocked') } })
  const identity = { requestId: 'blocked-proof', hash: 'b'.repeat(64), kind: 'resource.cardRename' }
  await assert.rejects(app.resources.withOperationReceipt(identity, () => app.graph.rename('cards/old.json', 'new')), /projection blocked/)
  await assert.rejects(app.graph.readOperationReceipt(identity.requestId), /projection blocked/)
  assert.equal((await app.store.readJson('chat.json')).cardPath, 'cards/old.json')
})

const mobileIdentity = { requestId: 'prepared-mobile', hash: 'c'.repeat(64), kind: 'resource.cardRename' }
const mobilePrepared = () => ({ schemaVersion: 1, kind: 'rename', path: 'cards/old.json', name: 'not-the-proof-name', stage: 'prepared', operationIdentity: { ...mobileIdentity } })

for (const boundary of ['query', 'startup']) test(`手机 prepared 无物理证明：${boundary} 不执行改名且释放槽位而不改原卡`, async () => {
  const app = harness()
  await app.options.operations.write(mobilePrepared())
  let renameCalls = 0
  const resources = { ...app.options.resources, readOperationReceipt: async () => null,
    async rename(...args) { renameCalls++; return app.options.resources.rename(...args) } }
  const graph = createResourceGraph({ ...app.options, resources })
  assert.equal(await (boundary === 'query' ? graph.readOperationReceipt(mobileIdentity.requestId) : graph.recover()), null)
  assert.equal(renameCalls, 0)
  assert.equal(app.snapshot().operation, null)
  assert.deepEqual(app.snapshot().resourcePaths, ['cards/old.json'])
  assert.equal(app.snapshot().chat.cardPath, 'cards/old.json')
  // A new, explicit desktop command can use the slot; no abandoned intent runs.
  await graph.rename('cards/old.json', 'new')
  assert.equal(renameCalls, 1)
})

test('查询只为 requestId/hash/kind 全部匹配的物理凭据恢复图投影', async () => {
  for (const mismatch of ['requestId', 'hash', 'kind']) {
    const app = harness()
    await app.options.operations.write(mobilePrepared())
    const receipt = { schema: 1, ...mobileIdentity, path: 'cards/proven.json', [mismatch]: mismatch === 'hash' ? 'd'.repeat(64) : 'other' }
    let renameCalls = 0
    const graph = createResourceGraph({ ...app.options, resources: { ...app.options.resources,
      readOperationReceipt: async () => receipt,
      rename: async () => { renameCalls++; throw new Error('must not rename') }
    } })
    await assert.rejects(graph.readOperationReceipt(mobileIdentity.requestId), { code: 'MOBILE_RESOURCE_CONFLICT' })
    assert.equal(renameCalls, 0)
    assert.equal(app.snapshot().operation.stage, 'prepared')
    assert.equal(app.snapshot().chat.cardPath, 'cards/old.json')
  }
})

test('查询其他请求凭据不恢复无关 prepared 意图', async () => {
  const app = harness()
  await app.options.operations.write(mobilePrepared())
  const receipt = { schema: 1, ...mobileIdentity, requestId: 'other', path: 'cards/proven.json' }
  let renameCalls = 0
  const graph = createResourceGraph({ ...app.options, resources: { ...app.options.resources,
    readOperationReceipt: async () => receipt,
    rename: async () => { renameCalls++; throw new Error('must not rename') }
  } })
  assert.deepEqual(await graph.readOperationReceipt('other'), receipt)
  assert.equal(renameCalls, 0)
  assert.equal(app.snapshot().operation.operationIdentity.requestId, mobileIdentity.requestId)
})


for (const boundary of ['query', 'startup']) test(`物理证明加 prepared 无 result：${boundary} 仅按证明路径投影且保留重建的旧路径`, async t => {
  const app = await durableHarness(t)
  await app.store.writeJson('graph.json', mobilePrepared())
  await app.store.writeJson('request-history.json', { requestId: mobileIdentity.requestId, status: 'running', keep: 'original request' })
  await app.resources.withOperationReceipt(mobileIdentity, () => app.resources.rename('cards/old.json', 'proven'))
  await app.resources.importCard({ name: 'old.json' }, { name: 'replacement', description: 'do not move' })
  let renameCalls = 0
  const graph = createResourceGraph({ ...app.options, resources: { ...app.resources,
    rename: async () => { renameCalls++; throw new Error('physical rename replay forbidden') }
  } })
  const result = await (boundary === 'query' ? graph.readOperationReceipt(mobileIdentity.requestId) : graph.recover())
  assert.equal(result.path, 'cards/proven.json', 'use receipt.path, not the prepared requested name')
  assert.equal(renameCalls, 0)
  assert.equal((await app.resources.readCard('cards/old.json')).description, 'do not move')
  assert.equal((await app.resources.readCard('cards/proven.json')).name, 'old')
  assert.equal((await app.store.readJson('chat.json')).cardPath, 'cards/proven.json')
  assert.equal((await app.store.readJson('index.json')).chats[0].cardPath, 'cards/proven.json')
  assert.equal(await app.store.readJson('graph.json'), undefined)
  assert.deepEqual(await app.store.readJson('request-history.json'), { requestId: mobileIdentity.requestId, status: 'running', keep: 'original request' })
})

test('同进程物理 journal 第一项后中断：先恢复物理回执再投影，不重调 rename', async t => {
  let fired = false
  const app = await durableHarness(t, { mutationFault({ journal, side, index }) {
    if (!fired && journal.label.startsWith('rename-resource:') && side === 'after' && index === 1) {
      fired = true
      throw Object.assign(new Error('power loss'), { code: 'DSH_TAVERN_SIMULATED_CRASH' })
    }
  } })
  await app.resources.ensure()
  await assert.rejects(app.resources.withOperationReceipt(mobileIdentity, () => app.graph.rename('cards/old.json', 'new')), /power loss/)
  assert.equal((await app.store.readJson('graph.json')).stage, 'prepared')
  let renameCalls = 0
  // Keep the same file store: an initialized store still must recover its journal.
  const graph = createResourceGraph({ ...app.options, resources: { ...app.resources,
    rename: async () => { renameCalls++; throw new Error('physical rename replay forbidden') }
  } })
  const receipt = await graph.readOperationReceipt(mobileIdentity.requestId)
  assert.equal(receipt.path, 'cards/new.json')
  assert.equal(renameCalls, 0)
  assert.equal((await app.store.readJson('chat.json')).cardPath, receipt.path)
  assert.equal(await app.resources.readCard('cards/old.json'), undefined)
  assert.equal((await app.resources.readCard(receipt.path)).name, 'old')
})

test('手机无物理证明的 prepared 删除只释放槽位；不删除卡或请求历史', async t => {
  const app = await durableHarness(t)
  const identity = { ...mobileIdentity, kind: 'resource.cardDelete' }
  const prepared = { schemaVersion: 1, kind: 'remove', path: 'cards/old.json', expectedKind: 'card', stage: 'prepared', operationIdentity: identity }
  await app.store.writeJson('graph.json', prepared)
  await app.store.writeJson('request-history.json', { keep: true })
  let removeCalls = 0
  const graph = createResourceGraph({ ...app.options, resources: { ...app.resources,
    remove: async () => { removeCalls++; throw new Error('must not delete') }
  } })
  assert.equal(await graph.recover(), null)
  assert.equal(removeCalls, 0)
  assert.equal(await app.store.readJson('graph.json'), undefined)
  assert.deepEqual(await app.store.readJson('request-history.json'), { keep: true })
  assert.equal((await app.resources.readCard('cards/old.json')).name, 'old')
  await app.resources.withOperationReceipt({ ...identity, requestId: 'new-explicit-request' }, () => graph.rename('cards/old.json', 'later'))
  assert.equal((await app.resources.readCard('cards/later.json')).name, 'old')
})

for (const kind of ['rename', 'remove']) test(`桌面无 operationIdentity 的 prepared ${kind} 保留启动重放兼容`, async () => {
  const app = harness()
  await app.options.operations.write({ schemaVersion: 1, kind, path: 'cards/old.json', name: 'new', expectedKind: 'card', stage: 'prepared' })
  const result = await app.graph.recover()
  assert.equal(result.kind, 'card')
  assert.deepEqual(app.snapshot().resourcePaths, kind === 'rename' ? ['cards/new.json'] : [])
  assert.equal(app.snapshot().operation, null)
})

test('手机非 prepared 状态缺证明时保留证据并拒绝恢复，不重做物理效果', async () => {
  const app = harness()
  await app.options.operations.write({ ...mobilePrepared(), stage: 'resource-renamed', result: { oldPath: 'cards/old.json', path: 'cards/new.json' } })
  let renameCalls = 0
  const graph = createResourceGraph({ ...app.options, resources: { ...app.options.resources,
    readOperationReceipt: async () => null,
    rename: async () => { renameCalls++; throw new Error('must not rename') }
  } })
  await assert.rejects(graph.recover(), { code: 'MOBILE_RESOURCE_CONFLICT' })
  assert.equal(renameCalls, 0)
  assert.equal(app.snapshot().operation.stage, 'resource-renamed')
})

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
  return { store, organization, resources, graph: createResourceGraph({ ...options, resources, fault }),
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

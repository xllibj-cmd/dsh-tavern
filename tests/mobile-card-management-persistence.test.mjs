import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createProfileDataStore } from '../tavern-plugin/lib/profile-data-store.js'
import { createFileResourceStore } from '../tavern-plugin/lib/domain/file-resources.js'
import { createCardOrganization } from '../tavern-plugin/lib/domain/card-organization.js'
import { createMobileCardManagement } from '../tavern-plugin/lib/domain/mobile-card-management.js'
import { createMobileResourceEdits } from '../tavern-plugin/lib/domain/mobile-resource-edits.js'

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'v36-management-persistence-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let cut = '', stopped = false
  const effects = []
  const store = createProfileDataStore({ dataRoot: root })
  const files = createFileResourceStore({ dataRoot: root })
  const organization = createCardOrganization(store)
  await files.ensure()
  for (const name of ['test', 'keep']) await files.writeWorking('cards/' + name + '.json', JSON.stringify({ name, description: name + '-content' }))
  await store.writeJson('synthetic-chats.json', [
    { chatId: 'chat-test', sessionId: 'session-test', cardPath: 'cards/test.json', title: 'synthetic' },
    { chatId: 'chat-keep', sessionId: 'session-keep', cardPath: 'cards/keep.json', title: 'preserve' }
  ])
  await store.writeJson('user-data-marker.json', { keep: 'untouched' })
  const checkpoint = stage => { if (cut === stage) { stopped = true; throw new Error('injected crash at ' + stage) } }
  function make() {
    const management = createMobileCardManagement({
      readOrganization: organization.read, updateOrganization: organization.update,
      listCards: async () => organization.project(await Promise.all((await files.list('card')).map(async cardPath => ({ path: cardPath, name: (await files.readCard(cardPath)).name })))),
      readCard: async cardPath => { const card = await files.readCard(cardPath); return card && { ...card, path: cardPath } },
      renameCard: async (cardPath, name) => { effects.push('rename'); return files.rename(cardPath, name) },
      deleteCard: async cardPath => { effects.push('delete-card'); await files.remove(cardPath); checkpoint('card-deleted'); return { deleted: true } },
      finalizeCardDeletion: async cardPath => organization.movePath(cardPath, null),
      listPlayChats: async paths => (await store.readJson('synthetic-chats.json')).filter(chat => paths.includes(chat.cardPath)),
      deleteChat: async (id, expectedPath) => {
        const chats = await store.readJson('synthetic-chats.json')
        const chat = chats.find(chat => chat.chatId === id)
        if (!chat) return { removed: false }
        assert.equal(chat.cardPath, expectedPath)
        effects.push('delete-chat:' + id)
        await store.writeJson('synthetic-chats.json', chats.filter(chat => chat.chatId !== id))
        checkpoint('chat-deleted')
        return { removed: true }
      },
      readOperationReceipt: async id => {
        if (stopped) throw new Error('process stopped')
        const orgProof = await organization.readOperationReceipt(id)
        return orgProof ? { ...orgProof, path: 'card-organization.json' } : files.readOperationReceipt(id)
      }
    })
    return createMobileResourceEdits({
      store, cardManagement: management,
      readCard: files.readCard, updateCard: async () => {}, importCard: async () => {},
      readWorldBook: async () => {}, updateWorldBook: async () => {}, importWorldBook: async () => {},
      chatForSession: async () => null, updateChat: async () => {}, applyCardReplacement: async () => {},
      libraryEffect: ({ request, hash }, work) => files.withOperationReceipt({ requestId: request.requestId, hash, kind: request.kind }, work),
      recoverLibraryEffect: ({ request, hash }) => management.recover({ requestId: request.requestId, hash, payload: request.payload })
    })
  }
  const api = make()
  t.after(() => store.close())
  return { api, make, store, files, effects, setCut: stage => { cut = stage; stopped = false } }
}

for (const stage of ['card-deleted', 'chat-deleted']) test('持久重启恢复 ' + stage + ' 不重复删卡、不扩大历史范围且保留旧数据', async t => {
  const h = await fixture(t)
  const preview = await h.api.previewCardDelete(['cards/test.json'])
  const request = { requestId: 'cut-' + stage, kind: 'resource.cardDelete', target: { version: preview.version },
    payload: { path: 'cards/test.json', expectedDigest: preview.cards[0].digest, deleteChats: true, chatIds: preview.cards[0].chatIds } }
  h.setCut(stage)
  await assert.rejects(h.api.commit(request))
  await h.api.close()
  h.setCut('')
  const restarted = h.make()
  const recovered = await restarted.query('resources', request.requestId)
  assert.equal(recovered.status, 'completed')
  assert.deepEqual(recovered.result.chatsRemoved, ['chat-test'])
  assert.deepEqual(await restarted.query('resources', request.requestId), recovered)
  assert.equal(h.effects.filter(value => value === 'delete-card').length, 1)
  assert.equal(h.effects.filter(value => value === 'delete-chat:chat-test').length, 1)
  assert.equal(await h.files.readCard('cards/test.json'), undefined)
  assert.equal((await h.files.readCard('cards/keep.json')).description, 'keep-content')
  assert.deepEqual(await h.store.readJson('user-data-marker.json'), { keep: 'untouched' })
  assert.deepEqual((await h.store.readJson('synthetic-chats.json')).map(chat => chat.chatId), ['chat-keep'])
  await restarted.close()
})

test('永久删卡默认保留关联历史；原型身份拒绝后无副作用', async t => {
  const h = await fixture(t)
  const preview = await h.api.previewCardDelete(['cards/test.json'])
  const request = { requestId: 'keep-history', kind: 'resource.cardDelete', target: { version: preview.version },
    payload: { path: 'cards/test.json', expectedDigest: preview.cards[0].digest, deleteChats: false, chatIds: [] } }
  for (const requestId of ['constructor', 'toString', '__proto__']) {
    await assert.rejects(h.api.commit({ ...request, requestId }), { code: 'MOBILE_RESOURCE_INVALID' })
    await assert.rejects(h.api.query('resources', requestId), { code: 'MOBILE_RESOURCE_INVALID' })
  }
  assert.deepEqual(h.effects, [])
  const result = await h.api.commit(request)
  assert.equal(result.status, 'completed')
  assert.deepEqual(result.result.chatsRemoved, [])
  assert.equal((await h.store.readJson('synthetic-chats.json')).length, 2)
  assert.deepEqual(await h.api.commit(request), result)
  assert.equal(h.effects.length, 1)
  await h.api.close()
})

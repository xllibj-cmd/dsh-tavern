import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createMobileResourceEdits } from '../tavern-plugin/lib/domain/mobile-resource-edits.js'
import { inspectWorldBookDocument, updateWorldBookDocument } from '../tavern-plugin/lib/domain/worldbook-resource.js'

const clone = value => structuredClone(value)
const hashOf = value => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex')

function bookRecord(path, document) {
  return { source: { kind: 'standalone', path }, view: inspectWorldBookDocument(clone(document)), globalEnabled: false }
}

async function fixture(t, options = {}) {
  const files = new Map()
  const store = {
    async readJson(path) { return files.has(path) ? clone(files.get(path)) : undefined },
    async writeJson(path, doc) { files.set(path, clone(doc)) },
    async updateJson(path, mutate) {
      const next = await mutate(files.has(path) ? clone(files.get(path)) : undefined)
      if (next !== undefined) files.set(path, clone(next))
      return files.has(path) ? clone(files.get(path)) : undefined
    },
  }
  const card = {
    path: 'cards/lin.json', name: '林澈', description: '湖畔守灯人', personality: '克制', scenario: '雨夜',
    first_mes: '灯又亮了。', mes_example: '', system_prompt: '', post_history_instructions: '', creator_notes: '原作',
    alternate_greetings: ['第二句开场白'], tags: ['东方'], character_book: null,
    avatar: { file: 'lin.png', kept: true }, extensions: { talkativeness: 0.4, fav: false },
  }
  const cards = new Map([['cards/lin.json', card]])
  const lore = { name: '湖底设定', entries: { '0': { uid: 0, key: ['龙'], keysecondary: [], comment: '龙', content: '龙居于湖底。', disable: false, constant: false, selective: true, order: 100, position: 0, extensions: { position: 0 } } } }
  const worldbooks = new Map([['worldbooks/lore.json', bookRecord('worldbooks/lore.json', lore)]])
  const chat = {
    id: 'chat-1', sessionId: 'game', mode: 'story', _storageRevision: 7, cardContextRevision: 2,
    cardPath: 'cards/lin.json', cardName: '林澈', cardContextSnapshot: '旧快照', cardDefinitionSnapshot: clone(card),
    cardContentDigest: 'old', worldbookLibraryDigest: 'old', tavernHelperLifecycleRevision: 1,
    openingWorldbookSnapshot: { version: 1, libraryDigest: 'old', source: { kind: 'standalone', path: 'worldbooks/lore.json' }, document: clone(lore) },
    guides: [{ id: 'g1', text: '保持慢热' }], userProfileEnabled: true, userProfileId: 'default', userProfileRevision: 3,
    userProfileContextSnapshot: '用户偏好', messages: [{ id: 'm1', role: 'assistant', text: '灯又亮了。', turn: 1, swipeId: 0 }],
    timeline: { branchId: 'b1', revision: 4 }, inputDraft: '继续往前',
  }
  const chats = {
    forSession: async id => id === chat.sessionId ? clone(chat) : null,
    update: async (id, mutate, metadata) => {
      assert.equal(id, chat.id)
      if (options.failChatWrites > 0) { options.failChatWrites -= 1; throw new Error('chat store write failed') }
      const next = await mutate(clone(chat))
      if (next !== undefined) { Object.assign(chat, next); chat._storageRevision = (chat._storageRevision || 0) + 1 }
      return clone(chat)
    },
  }
  const bookKey = source => source?.kind === 'card' ? 'card:' + source.cardPath : source?.path || ''
  const bookFor = cardPath => {
    const owner = cards.get(cardPath)
    if (owner?.character_book) return { source: { kind: 'card', cardPath, cardName: owner.name }, document: owner.character_book }
    return { source: { kind: 'standalone', path: 'worldbooks/lore.json' }, document: worldbooks.get('worldbooks/lore.json').view.raw }
  }
  const deps = {
    store,
    readCard: async path => cards.has(path) ? clone(cards.get(path)) : undefined,
    updateCard: async (path, patch) => {
      const next = clone(cards.get(path))
      Object.assign(next, patch)
      cards.set(path, next)
      return { card: clone(next), changed: Object.keys(patch || {}).length > 0 }
    },
    importCard: async ({ kind, sourcePath, name, patch }) => {
      assert.equal(kind, 'copy')
      const target = 'cards/' + name + '.json'
      if (cards.has(target)) throw Object.assign(new Error('人物卡已存在: ' + target), { code: 'EEXIST' })
      const next = clone(cards.get(sourcePath))
      Object.assign(next, patch || {})
      next.path = target
      cards.set(target, next)
      return { path: target, name: next.name, card: clone(next) }
    },
    readWorldBook: async source => {
      const key = bookKey(source)
      return worldbooks.has(key) ? clone(worldbooks.get(key)) : undefined
    },
    readWorldBookForReview: async source => {
      const record = await deps.readWorldBook(source)
      const document = record.view.raw
      return { ...record, document, workingDigest: hashOf(document) }
    },
    saveReviewedWorldBook: async (source, document, workingDigest) => {
      const record = await deps.readWorldBook(source)
      if (hashOf(record.view.raw) !== workingDigest) throw Object.assign(new Error('工作文件已变化'), { code: 'MOBILE_RESOURCE_STALE' })
      const saved = { ...record, view: inspectWorldBookDocument(document) }
      worldbooks.set(source.kind === 'card' ? 'card:' + source.cardPath : source.path, saved)
      return saved
    },
    updateWorldBook: async (source, update) => {
      const key = bookKey(source)
      const record = worldbooks.get(key)
      const changed = updateWorldBookDocument(clone(record.view.raw), update)
      worldbooks.set(key, { ...record, view: changed.view })
      return { source: record.source, view: clone(changed.view), globalEnabled: false }
    },
    importWorldBook: async ({ name, text }) => {
      const path = 'worldbooks/' + name + '.json'
      if (worldbooks.has(path)) throw Object.assign(new Error('世界书已存在: ' + path), { code: 'EEXIST' })
      const document = JSON.parse(text)
      worldbooks.set(path, bookRecord(path, document))
      return { worldBook: { kind: 'standalone', path, name: document.name, entryCount: Object.keys(document.entries || {}).length } }
    },
    chatForSession: chats.forSession,
    updateChat: chats.update,
    exclusive: async (_owner, work) => work(),
    applyCardReplacement: async ({ chat: header, card, sources, expectedDigest }) => {
      const book = sources && sources.length ? { source: { kind: 'merged', sources }, document: clone(worldbooks.get('worldbooks/lore.json').view.raw) } : bookFor(header.cardPath)
      const digest = hashOf({ card: hashOf(card), book: hashOf(book.document) })
      if (expectedDigest !== undefined && expectedDigest !== digest) throw new Error('人物卡或世界书已再次修改，请刷新后确认')
      return {
        patch: {
          cardContextSnapshot: '快照:' + card.name, cardDefinitionSnapshot: clone(card), cardContentDigest: hashOf(card),
          worldbookLibraryDigest: hashOf(book.document), cardName: card.name,
          openingWorldbookSnapshot: { version: 1, libraryDigest: hashOf(book.document), source: clone(book.source), document: clone(book.document) },
          userProfileEnabled: header.userProfileEnabled, userProfileId: header.userProfileId,
          userProfileRevision: header.userProfileRevision, userProfileContextSnapshot: header.userProfileContextSnapshot,
          cardContextRevision: (Number(header.cardContextRevision) || 0) + 1,
        },
        digest,
      }
    },
  }
  const make = () => createMobileResourceEdits(deps)
  const service = make()
  t.after(async () => { await service.close() })
  return { files, cards, worldbooks, chat, chats, deps, service, make }
}

const cardRequest = (requestId, payload, version = 0) => ({ requestId, kind: 'resource.cardSave', target: { version }, payload })
const bookRequest = (requestId, payload, version = 0) => ({ requestId, kind: 'resource.worldbookSave', target: { version }, payload })

test('cardSave copy 建立新身份、不覆盖同名、保留头像与静态元数据；同身份幂等', async t => {
  const h = await fixture(t)
  const version = await h.service.cardVersion('cards/lin.json')
  const request = cardRequest('copy-1', { mode: 'copy', sourcePath: 'cards/lin.json', expectedDigest: version.digest,
    patch: { description: '湖畔守灯人（改）' } })
  const first = await h.service.commit(request)
  assert.equal(first.status, 'completed')
  assert.equal(first.result.created, true)
  assert.equal(first.result.path, 'cards/林澈 副本.json')
  const original = h.cards.get('cards/lin.json')
  assert.equal(original.description, '湖畔守灯人')
  const copy = h.cards.get('cards/林澈 副本.json')
  assert.equal(copy.description, '湖畔守灯人（改）')
  assert.deepEqual(copy.avatar, { file: 'lin.png', kept: true })
  assert.deepEqual(copy.extensions, { talkativeness: 0.4, fav: false })
  assert.deepEqual(copy.alternate_greetings, ['第二句开场白'])
  assert.deepEqual(await h.service.commit(request), first)
  assert.equal(h.cards.size, 2)
  await assert.rejects(h.service.commit({ ...request, payload: { ...request.payload, patch: { description: '不同' } } }), { code: 'MOBILE_RESOURCE_CONFLICT' })
  await assert.rejects(h.service.commit(cardRequest('copy-name', { mode: 'copy', sourcePath: 'cards/lin.json', expectedDigest: (await h.service.cardVersion('cards/lin.json')).digest,
    patch: { name: '林澈 副本' } }, (await h.service.cardVersion('cards/lin.json')).version)), { code: 'MOBILE_RESOURCE_NAME_TAKEN' })
  assert.equal(h.cards.size, 2)
})

test('cardSave original 要求 digest 一致，冲突时不写原件', async t => {
  const h = await fixture(t)
  const stale = await h.service.cardVersion('cards/lin.json')
  await h.deps.updateCard('cards/lin.json', { creator_notes: '别处先改了' })
  await assert.rejects(h.service.commit(cardRequest('orig-1', { mode: 'original', sourcePath: 'cards/lin.json', expectedDigest: stale.digest,
    patch: { description: '草稿内容' } })), { code: 'MOBILE_RESOURCE_STALE' })
  assert.equal(h.cards.get('cards/lin.json').description, '湖畔守灯人')
  const fresh = await h.service.cardVersion('cards/lin.json')
  assert.equal(fresh.version, 0)
  const saved = await h.service.commit(cardRequest('orig-2', { mode: 'original', sourcePath: 'cards/lin.json', expectedDigest: fresh.digest,
    patch: { description: '确认后的新描述' } }))
  assert.equal(saved.result.changed, true)
  assert.equal(h.cards.get('cards/lin.json').description, '确认后的新描述')
  assert.equal((await h.service.cardVersion('cards/lin.json')).version, 1)
})

test('未知人物卡字段与世界书字段在任何写入前被拒绝', async t => {
  const h = await fixture(t)
  const version = await h.service.cardVersion('cards/lin.json')
  await assert.rejects(h.service.commit(cardRequest('bad-card', { mode: 'original', sourcePath: 'cards/lin.json', expectedDigest: version.digest,
    patch: { description: 'x', character_book: { entries: {} } } })), { code: 'MOBILE_RESOURCE_INVALID' })
  assert.equal(h.cards.get('cards/lin.json').description, '湖畔守灯人')
  const book = await h.service.worldbookVersion({ kind: 'standalone', path: 'worldbooks/lore.json' })
  await assert.rejects(h.service.commit(bookRequest('bad-book', { mode: 'original', source: { kind: 'standalone', path: 'worldbooks/lore.json' },
    expectedDigest: book.digest, update: { operations: [{ op: 'update', ref: 'entry:0', patch: { content: 'x', regex_scripts: [] } }] } })), { code: 'MOBILE_RESOURCE_INVALID' })
  assert.equal(h.worldbooks.get('worldbooks/lore.json').view.raw.entries[0].content, '龙居于湖底。')
  assert.equal((await h.files.get('mobile-resource-commands/resources.json'))?.plans?.['bad-card'], undefined)
})

test('worldbookSave 静态增删改与改名可用；副本不碰原件', async t => {
  const h = await fixture(t)
  const source = { kind: 'standalone', path: 'worldbooks/lore.json' }
  const book = await h.service.worldbookVersion(source)
  const update = { name: '湖底设定（改）', operations: [
    { op: 'update', ref: 'entry:0', patch: { content: '龙居于湖底，怕光。' } },
    { op: 'add', entry: { comment: '灯', content: '灯是封印。', primaryKeys: ['灯'], constant: true } },
  ] }
  const saved = await h.service.commit(bookRequest('book-copy', { mode: 'copy', source, expectedDigest: book.digest, update }))
  assert.equal(saved.result.created, true)
  assert.equal(saved.result.source.path, 'worldbooks/湖底设定（改）.json')
  const originalRaw = h.worldbooks.get('worldbooks/lore.json').view.raw
  assert.equal(originalRaw.entries[0].content, '龙居于湖底。')
  assert.equal(Object.keys(originalRaw.entries).length, 1)
  const copyRaw = h.worldbooks.get('worldbooks/湖底设定（改）.json').view.raw
  assert.equal(copyRaw.entries[0].content, '龙居于湖底，怕光。')
  assert.equal(Object.keys(copyRaw.entries).length, 2)
  assert.equal(copyRaw.entries[1].constant, true)
  const again = await h.service.worldbookVersion(source)
  const removal = { operations: [{ op: 'delete', ref: 'entry:0' }] }
  await assert.rejects(h.service.commit(bookRequest('missing-review', { mode: 'original', source, expectedDigest: again.digest, update: removal }, again.version)),
    { code: 'MOBILE_RESOURCE_WORLDBOOK_REVIEW_REQUIRED' })
  const review = await h.service.previewWorldbookEdit({ source, expectedDigest: again.digest, update: removal })
  assert.equal(review.changes.entries[0].fields.find(field => field.field === 'content').before.value, '龙居于湖底。')
  const deleted = await h.service.commit(bookRequest('book-del', { mode: 'original', source, expectedDigest: again.digest,
    update: removal, reviewTicket: review.reviewTicket }, again.version))
  assert.equal(deleted.status, 'completed')
  assert.equal(Object.keys(h.worldbooks.get('worldbooks/lore.json').view.raw.entries).length, 0)
})

test('含动态执行扩展的世界书被拒绝且原件保持可读', async t => {
  const h = await fixture(t)
  const source = { kind: 'standalone', path: 'worldbooks/dynamic.json' }
  const dynamic = { name: '动态书', entries: { '0': { uid: 0, key: [], keysecondary: [], comment: '动态', content: 'x', disable: false, constant: false, selective: true, order: 100, position: 0,
    extensions: { regex_scripts: [{ script: 'evil' }] } } } }
  h.worldbooks.set('worldbooks/dynamic.json', bookRecord('worldbooks/dynamic.json', dynamic))
  const book = await h.service.worldbookVersion(source)
  const cause = await h.service.commit(bookRequest('book-dyn', { mode: 'original', source, expectedDigest: book.digest,
    update: { operations: [{ op: 'update', ref: 'entry:0', patch: { content: '新内容' } }] } })).then(() => null, error => error)
  assert.equal(cause.code, 'MOBILE_RESOURCE_CAPABILITY')
  assert.match(cause.message, /动态或未知扩展/)
  assert.equal(h.worldbooks.get('worldbooks/dynamic.json').view.raw.entries[0].content, 'x')
  const after = await h.service.worldbookVersion(source)
  assert.equal(after.digest, book.digest)
})

test('applyToGame 预览后应用到当前游戏：快照/版本/下一轮生效，保留Guide、偏好与历史', async t => {
  const h = await fixture(t)
  const edited = 'cards/林澈 副本.json'
  await h.deps.importCard({ kind: 'copy', sourcePath: 'cards/lin.json', name: '林澈 副本', patch: { description: '更克制的守灯人' } })
  const preview = await h.service.previewApplyToGame({ sessionId: 'game', mode: 'card', targetPath: edited })
  assert.equal(preview.target.chatId, 'chat-1')
  assert.equal(preview.target.version, 7)
  assert.ok(preview.gameDigest)
  assert.ok(preview.resourceDigest)
  assert.equal(preview.summary.effect, 'next-turn-only')
  assert.ok(preview.summary.card.fields.some(field => field.field === 'description'))
  assert.equal(preview.summary.card.identityChange.to, edited)
  const applied = await h.service.commit({ requestId: 'apply-1', kind: 'resource.applyToGame', target: preview.target,
    payload: { sessionId: 'game', mode: 'card', targetPath: edited, expectedGameDigest: preview.gameDigest, expectedResourceDigest: preview.resourceDigest } })
  assert.equal(applied.status, 'completed')
  assert.equal(applied.result.nextTurnOnly, true)
  const chat = h.chat
  assert.equal(chat.cardPath, edited)
  assert.equal(chat.cardContextRevision, 3)
  assert.equal(chat.tavernHelperLifecycleRevision, 2)
  assert.equal(chat.cardContextSnapshot, '快照:林澈')
  assert.equal(chat.cardDefinitionSnapshot.description, '更克制的守灯人')
  assert.equal(chat.openingWorldbookSnapshot.document.entries[0].content, '龙居于湖底。')
  assert.deepEqual(chat.guides, [{ id: 'g1', text: '保持慢热' }])
  assert.equal(chat.userProfileEnabled, true)
  assert.equal(chat.userProfileContextSnapshot, '用户偏好')
  assert.deepEqual(chat.messages.map(message => message.id), ['m1'])
  assert.equal(chat.inputDraft, '继续往前')
  assert.ok(chat.mobileResourceReceipts['apply-1'].response.result)
  const retry = await h.service.commit({ requestId: 'apply-1', kind: 'resource.applyToGame', target: preview.target,
    payload: { sessionId: 'game', mode: 'card', targetPath: edited, expectedGameDigest: preview.gameDigest, expectedResourceDigest: preview.resourceDigest } })
  assert.deepEqual(retry, applied)
  assert.equal(chat._storageRevision, 9) // Effect then durable native-projection acknowledgement.
  assert.deepEqual(await h.service.query('game', 'apply-1'), applied)
})

test('applyToGame 拒绝预览后的资源变化与游戏目标变化', async t => {
  const h = await fixture(t)
  const preview = await h.service.previewApplyToGame({ sessionId: 'game', mode: 'worldbook', sources: [{ kind: 'standalone', path: 'worldbooks/lore.json' }] })
  const request = extra => ({ requestId: 'apply-stale', kind: 'resource.applyToGame', target: preview.target,
    payload: { sessionId: 'game', mode: 'worldbook', sources: [{ kind: 'standalone', path: 'worldbooks/lore.json' }],
      expectedGameDigest: preview.gameDigest, expectedResourceDigest: preview.resourceDigest, ...extra } })
  await h.deps.updateWorldBook({ kind: 'standalone', path: 'worldbooks/lore.json' }, { operations: [{ op: 'update', ref: 'entry:0', patch: { content: '别处改了' } }] })
  await assert.rejects(h.service.commit(request()), { code: 'MOBILE_RESOURCE_STALE' })
  assert.equal(h.chat.cardContextRevision, 2)
  const fresh = await h.service.previewApplyToGame({ sessionId: 'game', mode: 'worldbook', sources: [{ kind: 'standalone', path: 'worldbooks/lore.json' }] })
  await h.chats.update('chat-1', current => ({ ...current, inputDraft: '新草稿' }))
  await assert.rejects(h.service.commit({ requestId: 'apply-stale-game', kind: 'resource.applyToGame', target: fresh.target,
    payload: { sessionId: 'game', mode: 'worldbook', sources: [{ kind: 'standalone', path: 'worldbooks/lore.json' }],
      expectedGameDigest: fresh.gameDigest, expectedResourceDigest: fresh.resourceDigest } }), { code: 'MOBILE_RESOURCE_STALE' })
  const next = await h.service.previewApplyToGame({ sessionId: 'game', mode: 'worldbook', sources: [{ kind: 'standalone', path: 'worldbooks/lore.json' }] })
  // 直接改消息而不经过存储写入：模拟同一存储版本下剧情目标已变化。
  h.chat.messages.push({ id: 'm2', role: 'user', text: '继续', turn: 2, swipeId: 0 })
  await assert.rejects(h.service.commit({ requestId: 'apply-stale-turn', kind: 'resource.applyToGame', target: next.target,
    payload: { sessionId: 'game', mode: 'worldbook', sources: [{ kind: 'standalone', path: 'worldbooks/lore.json' }],
      expectedGameDigest: next.gameDigest, expectedResourceDigest: next.resourceDigest } }), { code: 'MOBILE_RESOURCE_TARGET' })
  assert.equal(h.chat.cardContextRevision, 2)
  assert.equal(h.chat.cardContextSnapshot, '旧快照')
})

test('applyToGame 的效果与回执在同一聊天写入中提交；存储写失败不留下半套状态', async t => {
  const h = await fixture(t, { failChatWrites: 1 })
  const preview = await h.service.previewApplyToGame({ sessionId: 'game', mode: 'card', targetPath: 'cards/lin.json' })
  const payload = { sessionId: 'game', mode: 'card', targetPath: 'cards/lin.json', expectedGameDigest: preview.gameDigest, expectedResourceDigest: preview.resourceDigest }
  await assert.rejects(h.service.commit({ requestId: 'apply-crash', kind: 'resource.applyToGame', target: preview.target, payload }),
    error => /chat store write failed/.test(String(error.cause?.message || error.message)))
  assert.equal(h.chat.cardContextRevision, 2)
  assert.equal(h.chat.cardContextSnapshot, '旧快照')
  assert.equal(h.chat.mobileResourceReceipts, undefined)
  const journal = h.files.get('mobile-resource-commands/game.json')
  assert.equal(journal.plans['apply-crash'].status, 'failed')
  const failed = await h.service.query('game', 'apply-crash')
  assert.equal(failed.status, 'failed')
  const fresh = await h.service.previewApplyToGame({ sessionId: 'game', mode: 'card', targetPath: 'cards/lin.json' })
  const applied = await h.service.commit({ requestId: 'apply-retry', kind: 'resource.applyToGame', target: fresh.target,
    payload: { sessionId: 'game', mode: 'card', targetPath: 'cards/lin.json', expectedGameDigest: fresh.gameDigest, expectedResourceDigest: fresh.resourceDigest } })
  assert.equal(applied.status, 'completed')
  assert.equal(h.chat.cardContextRevision, 3)
})

test('库保存在回执写入失败时报告失败且不伪造完成；同身份重放被 digest 拦截', async t => {
  const h = await fixture(t)
  const version = await h.service.cardVersion('cards/lin.json')
  const originalUpdateJson = h.deps.store.updateJson
  let failReceiptWrite = true
  h.deps.store.updateJson = async (path, mutate) => {
    const doc = await mutate(h.files.has(path) ? clone(h.files.get(path)) : undefined)
    if (failReceiptWrite && doc?.receipts && Object.keys(doc.receipts).length) throw new Error('journal write failed')
    if (doc !== undefined) h.files.set(path, clone(doc))
    return h.files.has(path) ? clone(h.files.get(path)) : undefined
  }
  t.after(() => { h.deps.store.updateJson = originalUpdateJson })
  const request = cardRequest('orig-crash', { mode: 'original', sourcePath: 'cards/lin.json', expectedDigest: version.digest, patch: { description: '第一次写入' } })
  await assert.rejects(h.service.commit(request), error => /journal write failed|MOBILE_RESOURCE_FAILED/.test(String(error.cause?.message || error.message || error.code)))
  failReceiptWrite = false
  assert.equal(h.cards.get('cards/lin.json').description, '第一次写入')
  const status = await h.service.query('resources', 'orig-crash')
  assert.ok(['failed', 'interrupted', null].includes(status === null ? null : status.status), '丢失回执不得报告 completed')
  await assert.rejects(h.service.commit(request), { code: 'MOBILE_RESOURCE_FAILED' })
})

test('聊天侧回执可恢复丢失的 journal 写入；查询未知身份返回 null', async t => {
  const h = await fixture(t)
  const preview = await h.service.previewApplyToGame({ sessionId: 'game', mode: 'card', targetPath: 'cards/lin.json' })
  const payload = { sessionId: 'game', mode: 'card', targetPath: 'cards/lin.json', expectedGameDigest: preview.gameDigest, expectedResourceDigest: preview.resourceDigest }
  const applied = await h.service.commit({ requestId: 'apply-lost', kind: 'resource.applyToGame', target: preview.target, payload })
  const journal = clone(h.files.get('mobile-resource-commands/game.json'))
  h.files.set('mobile-resource-commands/game.json', { schema: 1, owner: 'game', version: journal.version, plans: {}, receipts: {} })
  assert.deepEqual(await h.service.query('game', 'apply-lost'), applied)
  assert.ok(h.files.get('mobile-resource-commands/game.json').receipts['apply-lost'])
  assert.equal(await h.service.query('game', 'unknown-request'), null)
  const second = await h.service.commit({ requestId: 'apply-lost-2', kind: 'resource.applyToGame', target: (await h.service.previewApplyToGame({ sessionId: 'game', mode: 'card', targetPath: 'cards/lin.json' })).target,
    payload: { sessionId: 'game', mode: 'card', targetPath: 'cards/lin.json', expectedGameDigest: preview.gameDigest, expectedResourceDigest: preview.resourceDigest } })
  assert.equal(second.status, 'completed')
  assert.equal(h.chat.cardContextRevision, 4)
})

test('原生投影失败不报告完成；重启查询只补投影，禁止重复应用', async t => {
  const h = await fixture(t)
  let syncs = 0
  h.deps.synchronize = async () => { if (++syncs === 1) throw new Error('projection interrupted') }
  const service = h.make()
  t.after(() => service.close())
  const preview = await service.previewApplyToGame({ sessionId: 'game', mode: 'card', targetPath: 'cards/lin.json' })
  const request = { requestId: 'pending-projection', kind: 'resource.applyToGame', target: preview.target,
    payload: { sessionId: 'game', mode: 'card', targetPath: 'cards/lin.json', expectedGameDigest: preview.gameDigest, expectedResourceDigest: preview.resourceDigest } }
  await assert.rejects(service.commit(request), { code: 'MOBILE_RESOURCE_PROJECTION_PENDING' })
  assert.equal(h.chat.mobileResourceReceipts[request.requestId].response.status, 'projecting')
  const revision = h.chat.cardContextRevision
  await service.close()
  const resumed = h.make()
  t.after(() => resumed.close())
  assert.equal((await resumed.query('game', request.requestId)).status, 'completed')
  assert.equal(h.chat.cardContextRevision, revision)
  assert.equal(syncs, 2)
  assert.equal((await resumed.commit(request)).status, 'completed')
  assert.equal(syncs, 2)
})

test('资源目标跨会话绑定在写入前被拒绝', async t => {
  const h = await fixture(t)
  const preview = await h.service.previewApplyToGame({ sessionId: 'game', mode: 'card', targetPath: 'cards/lin.json' })
  await assert.rejects(h.service.commit({ requestId: 'cross-game', kind: 'resource.applyToGame', target: { ...preview.target, sessionId: 'other' },
    payload: { sessionId: 'game', mode: 'card', targetPath: 'cards/lin.json', expectedGameDigest: preview.gameDigest, expectedResourceDigest: preview.resourceDigest } }), { code: 'MOBILE_RESOURCE_TARGET' })
})

test('长期资源请求身份不裁剪，旧请求不会因新保存而再次执行', async t => {
  const h = await fixture(t)
  let first, firstResult
  for (let index = 0; index < 70; index++) {
    const version = await h.service.cardVersion('cards/lin.json')
    const request = cardRequest('retained-' + index, { mode: 'original', sourcePath: 'cards/lin.json', expectedDigest: version.digest, patch: { description: 'edit-' + index } }, version.version)
    const result = await h.service.commit(request)
    if (index === 0) { first = request; firstResult = result }
  }
  assert.deepEqual(await h.service.query('resources', first.requestId), firstResult)
  assert.deepEqual(await h.service.commit(first), firstResult)
  assert.equal(h.cards.get('cards/lin.json').description, 'edit-69')
})

test('手机空白制卡仅提交已审阅的静态字段，重复请求不再创建', async t => {
  const h = await fixture(t)
  let writes = 0
  h.deps.createCard = async fields => {
    writes++
    return { path: 'cards/渡口.json', card: fields }
  }
  const service = h.make()
  t.after(() => service.close())
  const request = { requestId: 'create-card-1', kind: 'resource.cardCreate', target: { version: 0 },
    payload: { fields: { name: '渡口', description: '河上的守灯人', first_mes: '有客到了。' } } }
  const saved = await service.commit(request)
  assert.equal(saved.result.path, 'cards/渡口.json')
  assert.deepEqual(await service.query('resources', request.requestId), saved)
  assert.deepEqual(await service.commit(request), saved)
  assert.equal(writes, 1)
  await assert.rejects(service.commit({ ...request, requestId: 'too-late' }), { code: 'MOBILE_RESOURCE_STALE' })
  await assert.rejects(service.commit({ ...request, requestId: 'dynamic', target: { version: 1 },
    payload: { fields: { name: '另一张卡', first_mes: '<% template %>' } } }), { code: 'MOBILE_RESOURCE_INVALID' })
  assert.equal(writes, 1)
})

test('世界书预演区分同名内嵌条目，且票据只能提交核对过的变更', async t => {
  const h = await fixture(t)
  const source = { kind: 'card', cardPath: 'cards/lin.json' }
  const document = { name: '内嵌书', entries: [
    { id: 0, comment: '同名', content: '删除这一条', keys: ['前'] },
    { id: 1, comment: '同名', content: '保留这一条', keys: ['后'] }
  ] }
  h.worldbooks.set('card:' + source.cardPath, { source, view: inspectWorldBookDocument(document) })
  const { digest, view } = await h.service.worldbookVersion(source, true)
  assert.equal(view.entries.length, 2)
  const update = { operations: [
    { op: 'delete', ref: 'entry:0' },
    { op: 'update', ref: 'entry:1', patch: { primaryKeys: ['触发词二'] } }
  ] }
  const preview = await h.service.previewWorldbookEdit({ source, expectedDigest: digest, update })
  const changed = preview.changes.entries.find(entry => entry.op === 'update')
  const deleted = preview.changes.entries.find(entry => entry.op === 'delete')
  assert.equal(changed.ref, 'entry:1')
  assert.deepEqual(changed.fields.find(field => field.field === 'keys').after.value, ['触发词二'])
  assert.equal(deleted.fields.find(field => field.field === 'content').before.value, '删除这一条')
  await assert.rejects(h.service.commit(bookRequest('wrong-patch', { mode: 'original', source, expectedDigest: digest, update: { name: '不同更新' }, reviewTicket: preview.reviewTicket })),
    { code: 'MOBILE_RESOURCE_WORLDBOOK_REVIEW_REQUIRED' })
  const request = bookRequest('right-patch', { mode: 'original', source, expectedDigest: digest, update, reviewTicket: preview.reviewTicket })
  const receipt = await h.service.commit(request)
  assert.deepEqual(await h.service.commit(request), receipt)
  assert.deepEqual(h.worldbooks.get('card:' + source.cardPath).view.entries.map(entry => [entry.content, entry.primaryKeys]),
    [['保留这一条', ['触发词二']]])
})

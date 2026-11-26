import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createFileResourceStore, normalizeResourcePath, safeResourceName, stripPngTextChunks } from '../tavern-plugin/lib/domain/file-resources.js'

function pngCardBuffer(card) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const payload = Buffer.from('chara\0' + Buffer.from(JSON.stringify(card), 'utf8').toString('base64'), 'latin1')
  const chunk = Buffer.alloc(12 + payload.length)
  chunk.writeUInt32BE(payload.length, 0)
  chunk.write('tEXt', 4, 4, 'ascii')
  payload.copy(chunk, 8)
  chunk.writeUInt32BE(0, 8 + payload.length)
  const end = Buffer.alloc(12)
  end.writeUInt32BE(0, 0)
  end.write('IEND', 4, 4, 'ascii')
  return Buffer.concat([signature, chunk, end])
}

test('资源相对路径就是身份，并拒绝目录逃逸', () => {
  assert.equal(normalizeResourcePath('cards/阿芙拉.json', 'card'), 'cards/阿芙拉.json')
  assert.equal(normalizeResourcePath('materials/长篇 小说.md', 'source'), 'materials/长篇 小说.md')
  assert.throws(() => normalizeResourcePath('../cards/x.json'), /路径不合法/)
  assert.throws(() => normalizeResourcePath('materials/x.md', 'card'), /类型不匹配/)
  assert.throws(() => safeResourceName('CON.txt'), /文件名不合法/)
})

test('剧本目录拒绝链接，过滤后再计入候选上限', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-tavern-script-catalog-'))
  try {
    const outside = path.join(root, 'outside')
    const library = path.join(root, 'library')
    await mkdir(path.join(outside, 'materials'), { recursive: true })
    await mkdir(library)
    await writeFile(path.join(outside, 'materials', 'not-in-library.txt'), '不应列出这个文件')
    await symlink(outside, path.join(library, 'resources'))
    const store = createFileResourceStore({ dataRoot:library })
    assert.deepEqual(await store.mobileTextScriptPaths(), { paths:[], truncated:false })
    await rm(path.join(library, 'resources'))
    const dir = path.join(library, 'resources', 'materials')
    await mkdir(dir, { recursive:true })
    await Promise.all(Array.from({length:201},(_,i)=>writeFile(path.join(dir,i+'.txt'),'素材')))
    assert.equal((await store.mobileTextScriptPaths()).paths.length,200)
    assert.deepEqual(await store.mobileTextScriptPaths(path=>path==='materials/200.txt'),
      {paths:['materials/200.txt'],truncated:false})
  } finally { await rm(root, { recursive:true, force:true }) }
})

test('人物卡或世界书重命名与删除会同步绑定关系', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-tavern-worldbook-binding-moves-'))
  try {
    const store = createFileResourceStore({ dataRoot: root })
    const cardPath = await store.importCard({ name: '角色.json', text: '{}' }, { name: '角色' })
    const worldBookPath = await store.importWorldBook({ name: '旧世界书.json', originalText: '{"entries":{}}' }, { name: '旧世界书', entries: {} })
    await store.bindWorldBook(cardPath, worldBookPath)

    const renamedCard = (await store.rename(cardPath, '新角色')).path
    const renamedWorldBook = (await store.rename(worldBookPath, '新世界书')).path
    assert.deepEqual(await store.worldBookBindingForCard(renamedCard), { kind: 'standalone', path: renamedWorldBook, available: true })

    await store.remove(renamedWorldBook)
    assert.deepEqual(await store.worldBookBindingForCard(renamedCard), { kind: 'none' })
    await store.bindWorldBook(renamedCard, null)
    await store.remove(renamedCard)
    assert.deepEqual(JSON.parse(await readFile(path.join(root, '.worldbook-bindings.json'), 'utf8')), {})
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('标准酒馆预设从资料库迁移到预设库并同步对话引用', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-tavern-files-'))
  try {
    const store = createFileResourceStore({ dataRoot: root })
    const presetText = JSON.stringify({ prompts: [{ identifier: 'main', name: '主提示词', role: 'system', content: '正文' }], prompt_order: [{ order: [{ identifier: 'main', enabled: true }] }] })
    const oldPath = await store.importText('source', { name: '旧预设.json', text: presetText })
    await store.importText('source', { name: '普通数据.json', text: '{"items":[1,2]}' })
    await writeFile(path.join(root, '.file-resources-v1.json'), JSON.stringify({ schemaVersion: 3 }))
    const chat = { id: 'chat-1', workspace: { sourcePaths: [oldPath], mountedResources: [{ kind: 'source', path: oldPath, label: '旧预设' }] } }

    const marker = await store.migrateLegacy({ chats: [{ id: chat.id }] }, async function () {}, async function () {}, async function () { return chat }, async function (next) { Object.assign(chat, next) })

    assert.equal(marker.schemaVersion, 4)
    assert.equal(await store.readText('presets/旧预设.json'), presetText)
    assert.equal(await store.readText('materials/旧预设.json'), undefined)
    assert.equal(await store.readText('materials/普通数据.json'), '{"items":[1,2]}')
    assert.deepEqual(chat.workspace.sourcePaths, [])
    assert.deepEqual(chat.workspace.mountedResources, [{ kind: 'preset', path: 'presets/旧预设.json', label: '旧预设' }])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('旧 scripts 副本迁移为资料引用，同名资料优先且旧副本可恢复', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-tavern-files-'))
  try {
    const store = createFileResourceStore({ dataRoot: root })
    const cardPath = await store.importCard({ name: '角色.json', text: '{"name":"角色"}' }, { name: '角色' })
    const materialPath = await store.importText('source', { name: '故事.txt', text: '资料正文' })
    const legacyPath = await store.importText('script', { name: '故事.txt', text: '旧副本正文' }, cardPath)
    await writeFile(path.join(root, '.file-resources-v1.json'), JSON.stringify({ schemaVersion: 2 }))

    const marker = await store.migrateLegacy({ chats: [] }, async function () {}, async function () {}, async function () {}, async function () {})
    assert.equal(marker.schemaVersion, 4)
    assert.equal(await store.scriptForCard(cardPath), materialPath)
    assert.equal(await store.readText(materialPath), '资料正文')
    await assert.rejects(readFile(path.join(root, 'resources', legacyPath)), /ENOENT/)
    assert.equal(await readFile(path.join(root, 'legacy-id-storage/script-copies/角色/故事.txt'), 'utf8'), '旧副本正文')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('人物卡副本保留当前工作数据和大写 PNG，独立 ID 且重名不覆盖', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'card-copy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createFileResourceStore({ dataRoot: root })
  await store.ensure()
  const card = { kind: 'tavern-card-workspace', version: 1, meta: { id: 'source-id' }, raw: { name: 'source', data: { name: 'source', description: 'current edits', extensions: { preserved: true } } } }
  await store.writeWorking('cards/source.json', JSON.stringify(card))
  const image = pngCardBuffer({ name: 'old original' })
  await writeFile(path.join(root, 'originals/cards/source.PNG'), image)
  const copied = await store.copyCard('cards/source.json', 'copy')
  assert.equal(copied.imageCopied, true)
  assert.deepEqual(await store.readCardImage(copied.path), image)
  const preview = await store.cardImagePreview(copied.path)
  assert.match(preview.revision, /^"[0-9a-z]+-[0-9a-z]+"$/)
  const thumbnail = await preview.read()
  assert.deepEqual(thumbnail, stripPngTextChunks(image))
  assert.ok(thumbnail.length < image.length)
  assert.equal(thumbnail.includes(Buffer.from('chara')), false)
  assert.equal(thumbnail.subarray(-8, -4).toString('ascii'), 'IEND')
  const saved = await store.readCard(copied.path)
  assert.notEqual(saved.meta.id, card.meta.id)
  assert.equal(saved.raw.data.name, 'copy')
  assert.equal(saved.raw.data.description, 'current edits')
  assert.deepEqual(await store.readCard('cards/source.json'), card)
  await assert.rejects(store.copyCard('cards/source.json', 'copy'), /已存在/)
  assert.deepEqual(await store.readCard(copied.path), saved)
  const results = await Promise.allSettled([store.copyCard('cards/source.json', 'race'), store.copyCard('cards/source.json', 'race')])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
})

test('无图人物卡复制不伪造图片，孤立原版也阻止覆盖', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'card-copy-json-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createFileResourceStore({ dataRoot: root })
  await store.importCard({ name: 'source.json' }, { name: 'source', description: 'text' })
  const copied = await store.copyCard('cards/source.json', 'copy')
  assert.equal(copied.imageCopied, false)
  assert.equal(await store.hasCardImage(copied.path), false)
  await writeFile(path.join(root, 'originals/cards/occupied.PNG'), 'existing')
  await assert.rejects(store.copyCard('cards/source.json', 'occupied'), /已存在/)
  assert.equal(await readFile(path.join(root, 'originals/cards/occupied.PNG'), 'utf8'), 'existing')
  await assert.rejects(store.copyCard('../source.json', 'escape'), /路径不合法/)
})

for (const kind of ['worldbook', 'json', 'png']) {
  test('重命名保留导入和更新时间：' + kind, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'tavern-rename-time-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const store = createFileResourceStore({ dataRoot: root })
    const resource = kind === 'worldbook'
      ? await store.importWorldBook({ name: 'old.json' }, { entries: {} })
      : await store.importCard({ name: 'old.' + kind, kind, fileB64: Buffer.from('image').toString('base64') }, { name: 'old', character_book: { entries: [] } })
    const original = kind === 'png' ? 'cards/old.png' : resource
    await utimes(path.join(root, 'originals', original), 1600000000, 1600000000)
    await utimes(path.join(root, 'resources', resource), 1600000100, 1600000100)
    const before = await store.metadata(resource)
    const renamed = await store.rename(resource, 'new')
    assert.deepEqual(await store.metadata(renamed.path), before)
    await rm(path.join(root, 'originals', kind === 'png' ? 'cards/new.png' : renamed.path))
    const fallback = await store.metadata(renamed.path)
    const again = await store.rename(renamed.path, 'again')
    assert.deepEqual(await store.metadata(again.path), fallback)
  })
}

test('全局世界书选择持久化，重命名跟随、删除清理并保留人物卡绑定', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tavern-global-books-'))
  try {
    let store = createFileResourceStore({ dataRoot: root })
    const book = await store.importWorldBook({ name: '通用.json', originalText: '{"entries":{}}' }, { name: '通用', entries: {} })
    const card = await store.importCard({ name: '人物.json', text: '{}' }, { name: '人物' })
    await Promise.all([store.bindWorldBook(card, book), store.setGlobalWorldBook(book, true)])
    assert.equal((await store.worldBookBindingForCard(card)).path, book)
    await store.setGlobalWorldBook(book, true)
    store = createFileResourceStore({ dataRoot: root })
    assert.deepEqual(await store.globalWorldBookSources(), [{ kind: 'standalone', path: book }])
    const renamed = (await store.rename(book, '新通用')).path
    assert.deepEqual(await store.globalWorldBookSources(), [{ kind: 'standalone', path: renamed }])
    await store.setGlobalWorldBook(renamed, false)
    assert.equal((await store.worldBookBindingForCard(card)).path, renamed)
    await store.setGlobalWorldBook(renamed, true)
    await store.remove(renamed)
    assert.deepEqual(await store.globalWorldBookSources(), [])
    await assert.rejects(store.setGlobalWorldBook(renamed, true), /世界书不存在/)
    await assert.rejects(store.setGlobalWorldBook('../bad', true), /路径/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('并发剧本绑定和解绑不覆盖其他卡，独占约束在提交时检查', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'material-bindings-'))
  try {
    const store = createFileResourceStore({ dataRoot: root })
    const a = await store.importCard({ name: 'a.json', text: '{}' }, {})
    const b = await store.importCard({ name: 'b.json', text: '{}' }, {})
    const x = await store.importText('source', { name: 'x.txt', text: 'X' })
    const y = await store.importText('source', { name: 'y.txt', text: 'Y' })
    await Promise.all([store.bindMaterial(a, x), store.bindMaterial(b, y)])
    assert.equal(await store.scriptForCard(a), x)
    assert.equal(await store.scriptForCard(b), y)
    await Promise.all([store.unbindMaterial(a), store.bindMaterial(b, y)])
    assert.equal(await store.scriptForCard(a), undefined)
    assert.equal(await store.scriptForCard(b), y)
    await store.unbindMaterial(b)
    const attempts = await Promise.allSettled([store.bindMaterial(a, x), store.bindMaterial(b, x)])
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1)
    assert.equal((await store.cardsForMaterial(x)).length, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('同名剧本按内容导入，相同内容跨卡也保持独立绑定', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'script-import-'))
  try {
    const store = createFileResourceStore({ dataRoot: root })
    const a = await store.importCard({ name: 'a.json', text: '{}' }, {})
    const b = await store.importCard({ name: 'b.json', text: '{}' }, {})
    const old = await store.importText('source', { name: 'story.txt', text: 'OLD' })
    const current = await store.importBoundScript(a, { name: 'story.txt', text: 'NEW' })
    assert.notEqual(current, old)
    assert.equal(await store.readText(current), 'NEW')
    assert.equal(await store.readText(old), 'OLD')
    assert.equal(await store.importBoundScript(a, { name: 'story.txt', text: 'OLD' }), old)
    const copy = await store.importBoundScript(b, { name: 'story.txt', text: 'OLD' })
    assert.notEqual(copy, old)
    assert.equal(await store.scriptForCard(a), old)
    assert.equal(await store.scriptForCard(b), copy)
    await assert.rejects(store.importBoundScript('cards/missing.json', { name: 'lost.txt', text: 'lost' }))
    assert.equal((await store.list('source')).some(path => path.includes('lost')), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('副本编辑先准备再发布，准备失败不创建文件；发布中断恢复完整副本', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'card-copy-publish-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const base = createFileResourceStore({ dataRoot: root })
  await base.importCard({ name: 'source.json' }, { name: 'source', description: 'before' })
  await assert.rejects(base.copyCard('cards/source.json', 'bad', { prepare() { throw new Error('invalid draft') } }), /invalid draft/)
  assert.equal(await base.readCard('cards/bad.json'), undefined)
  let injected = false
  const store = createFileResourceStore({ dataRoot: root, mutationFault({ journal, index }) {
    if (!injected && journal.label === 'copy-card:cards/copy.json' && index === 1) {
      injected = true
      throw Object.assign(new Error('power loss'), { code: 'DSH_TAVERN_SIMULATED_CRASH' })
    }
  } })
  await assert.rejects(store.copyCard('cards/source.json', 'copy', { prepare(card) { card.description = 'after'; return card } }), /power loss/)
  const resumed = createFileResourceStore({ dataRoot: root })
  await resumed.ensure()
  assert.equal((await resumed.readCard('cards/copy.json')).description, 'after')
  assert.equal((await resumed.readCard('cards/source.json')).description, 'before')
})

test('资源内容与操作证明同一mutation提交，中断后不靠猜内容认定成功', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'resource-effect-proof-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createFileResourceStore({ dataRoot: root })
  await store.importCard({ name: 'source.json' }, { name: 'source', description: 'old' })
  const operation = { requestId: 'proof-test', hash: 'a'.repeat(64), kind: 'resource.cardSave' }
  let fired = false
  const interrupted = createFileResourceStore({ dataRoot: root, mutationFault({ journal, index }) {
    if (!fired && journal.label === 'copy-card:cards/copy.json' && index === 1) {
      fired = true
      throw Object.assign(new Error('power loss'), { code: 'DSH_TAVERN_SIMULATED_CRASH' })
    }
  } })
  await assert.rejects(interrupted.withOperationReceipt(operation, () => interrupted.copyCard('cards/source.json', 'copy')), /power loss/)
  const restarted = createFileResourceStore({ dataRoot: root })
  const proof = await restarted.readOperationReceipt(operation.requestId)
  assert.equal(proof.hash, operation.hash)
  assert.equal(proof.path, 'cards/copy.json')
  assert.equal((await restarted.readCard(proof.path)).name, 'copy')
  assert.equal(await restarted.readOperationReceipt('unknown'), null)
  assert.equal((await restarted.readCard('cards/source.json')).description, 'old')
})

for (const action of ['rename', 'remove']) {
  for (const crash of [true, false]) test(`${action} 物理效果与回执一起${crash ? '崩溃恢复提交' : '失败回滚'}`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'physical-effect-proof-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const base = createFileResourceStore({ dataRoot: root })
    const source = await base.importCard({ name: 'old.json', text: '{"original":true}' }, { name: 'old' })
    const identity = { requestId: 'physical-' + action, hash: 'c'.repeat(64), kind: action === 'rename' ? 'resource.cardRename' : 'resource.cardDelete' }
    let fired = false
    const interrupted = createFileResourceStore({ dataRoot: root, mutationFault({ journal, side, index }) {
      if (!fired && journal.label.startsWith(action + '-resource:') && side === 'after' && index === 1) {
        fired = true
        throw Object.assign(new Error('interrupted'), crash ? { code: 'DSH_TAVERN_SIMULATED_CRASH' } : {})
      }
    } })
    const run = store => store.withOperationReceipt(identity, () => action === 'rename' ? store.rename(source, 'new') : store.remove(source))
    await assert.rejects(run(interrupted), /interrupted/)
    const restarted = createFileResourceStore({ dataRoot: root })
    const proof = await restarted.readOperationReceipt(identity.requestId)
    if (!crash) {
      assert.equal(proof, null)
      assert.equal((await restarted.readCard(source)).name, 'old')
      assert.equal(await readFile(path.join(root, 'originals', source), 'utf8'), '{"original":true}')
      return
    }
    assert.equal(proof.hash, identity.hash)
    assert.equal(proof.path, action === 'rename' ? 'cards/new.json' : source)
    assert.equal(await restarted.readCard(source), undefined)
    if (action === 'rename') {
      assert.equal((await restarted.readCard(proof.path)).name, 'old')
      assert.equal(await readFile(path.join(root, 'originals', proof.path), 'utf8'), '{"original":true}')
    }
    await run(restarted)
    await assert.rejects(restarted.withOperationReceipt({ ...identity, hash: 'd'.repeat(64) }, () => restarted[action](source, 'other')), { code: 'MOBILE_RESOURCE_CONFLICT' })
    assert.equal((await restarted.readOperationReceipt(identity.requestId)).hash, identity.hash)
  })
}

test('移动改名或删除不凭路径状态伪造操作证明', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'no-inferred-proof-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createFileResourceStore({ dataRoot: root })
  await store.importCard({ name: 'new.json' }, { name: 'unrelated' })
  for (const action of ['rename', 'remove']) {
    const identity = { requestId: 'missing-' + action, hash: 'e'.repeat(64), kind: 'resource.card' + action }
    await assert.rejects(store.withOperationReceipt(identity, () => action === 'rename' ? store.rename('cards/missing.json', 'new') : store.remove('cards/missing.json')))
    assert.equal(await store.readOperationReceipt(identity.requestId), null)
  }
  assert.equal((await store.readCard('cards/new.json')).name, 'unrelated')
})

test('物理改名凭据重放不再次移动同路径新文件，也拒绝原型身份', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rename-replay-proof-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createFileResourceStore({ dataRoot: root })
  const source = await store.importCard({ name: 'old.json' }, { name: 'old' })
  const identity = { requestId: 'rename-replay', hash: 'a'.repeat(64), kind: 'resource.cardRename' }
  await store.withOperationReceipt(identity, () => store.rename(source, 'new'))
  await store.importCard({ name: 'old.json' }, { name: 'replacement' })
  assert.equal((await store.withOperationReceipt(identity, () => store.rename(source, 'new'))).path, 'cards/new.json')
  assert.equal((await store.readCard(source)).name, 'replacement')
  for (const requestId of ['__proto__', 'constructor', 'prototype', 'toString']) {
    await assert.rejects(store.withOperationReceipt({ ...identity, requestId }, () => store.rename(source, 'another')))
  }
})

test('空白制卡中断后，原件、工作卡和同一证明一起恢复，重名不覆盖', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-create-card-proof-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const operation = { requestId: 'phone-create', hash: 'b'.repeat(64), kind: 'resource.cardCreate' }
  let injected = false
  const store = createFileResourceStore({ dataRoot: root, mutationFault({ journal, index }) {
    if (!injected && journal.label === 'create-card:cards/test.json' && index === 1) {
      injected = true
      throw Object.assign(new Error('power loss'), { code: 'DSH_TAVERN_SIMULATED_CRASH' })
    }
  } })
  await assert.rejects(store.withOperationReceipt(operation, () =>
    store.importCard({ name: 'test.json', text: '{"name":"test"}' }, { name: 'test', description: 'working' }, { creationName: 'test' })), /power loss/)
  const restarted = createFileResourceStore({ dataRoot: root })
  const proof = await restarted.readOperationReceipt(operation.requestId)
  assert.deepEqual(proof, { schema: 1, ...operation, path: 'cards/test.json', result: { mode: 'create', path: 'cards/test.json', name: 'test', created: true } })
  assert.equal((await restarted.originalCardPayload(proof.path)).text, '{"name":"test"}')
  assert.equal((await restarted.readCard(proof.path)).description, 'working')
  await assert.rejects(restarted.withOperationReceipt({ ...operation, requestId: 'another-create' }, () =>
    restarted.importCard({ name: 'test.json' }, { name: 'test', description: 'overwrite' }, { creationName: 'test' })), { code: 'MOBILE_RESOURCE_NAME_TAKEN' })
  assert.equal((await restarted.readCard(proof.path)).description, 'working')
})

test('导入并绑剧本中断后恢复原件、工作版、绑定与原操作证明', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-script-binding-crash-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const base = createFileResourceStore({ dataRoot:root })
  const cardPath = await base.importCard({ name:'card.json' }, { name:'card' })
  const request = { requestId:'script-import-crash', hash:'e'.repeat(64), kind:'resource.scriptChange' }
  const broken = createFileResourceStore({ dataRoot:root, mutationFault({ journal, index }) {
    if (journal.label.startsWith('mobile-script:') && index === 2) throw Object.assign(new Error('power loss'), { code:'DSH_TAVERN_SIMULATED_CRASH' })
  } })
  const payload = { action:'importAndBind', cardPath, expectedPath:null, name:'chapter.md', text:'第一章\r\n入口。' }
  await assert.rejects(broken.withOperationReceipt(request, () => broken.changeMobileScript(payload)), /power loss/)
  const resumed = createFileResourceStore({ dataRoot:root })
  const proof = await resumed.readOperationReceipt(request.requestId)
  assert.deepEqual(proof.result,{ action:'importAndBind', cardPath, scriptPath:'materials/chapter.md' })
  assert.equal(await resumed.scriptForCard(cardPath),'materials/chapter.md')
  assert.equal(await resumed.readText('materials/chapter.md'),'第一章\n入口。')
  assert.equal(await readFile(path.join(root,'originals/materials/chapter.md'),'utf8'),payload.text)
  assert.deepEqual(await resumed.withOperationReceipt(request, () => resumed.changeMobileScript(payload)),proof.result)
})

test('卡包导入中断只恢复同一个另存目标，保留已存在的同名卡', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mobile-card-archive-crash-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const operation={requestId:'static-archive-once',hash:'b'.repeat(64),kind:'resource.cardArchiveImport'}
  const original=createFileResourceStore({dataRoot:root})
  const base=await original.importCard({name:'test.json',text:'{"name":"不能覆盖"}'},{name:'不能覆盖'})
  const store=createFileResourceStore({dataRoot:root,mutationFault({journal,index}) {
    if (journal.label==='create-card:cards/test (1).json' && index===1)
      throw Object.assign(new Error('power loss'),{code:'DSH_TAVERN_SIMULATED_CRASH'})
  }})
  const save=service=>service.withOperationReceipt(operation,()=>service.importCard({name:'test.json',text:'{"name":"归档"}'},
    {name:'归档'},{creationName:'归档',unique:true}))
  await assert.rejects(save(store),/power loss/)
  const restarted=createFileResourceStore({dataRoot:root})
  const proof=await restarted.readOperationReceipt(operation.requestId)
  assert.equal(proof.result.mode,'archive')
  assert.equal(proof.result.path,'cards/test (1).json')
  assert.equal(await save(restarted),proof.result.path)
  assert.equal((await restarted.readCard(base)).name,'不能覆盖')
  assert.equal((await restarted.originalCardPayload(proof.result.path)).text,'{"name":"归档"}')
  assert.equal((await restarted.list('card')).length,2)
})

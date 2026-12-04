import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createMobileCreationReferences } from '../tavern-plugin/lib/domain/mobile-creation-references.js'
import { createMobileCardArchivePreviews } from '../tavern-plugin/lib/domain/mobile-card-archive.js'
import { writeZipEntries } from '../tavern-plugin/lib/domain/zip-entries.js'
import { chromium } from 'playwright'
import { browserReactScript } from './fixtures/browser-react.mjs'
import { assembleTavernClient } from '../bin/build-tavern-client.mjs'
import { createMobileResourceEdits } from '../tavern-plugin/lib/domain/mobile-resource-edits.js'
import { createCardOrganization } from '../tavern-plugin/lib/domain/card-organization.js'
import { createMobileCardManagement } from '../tavern-plugin/lib/domain/mobile-card-management.js'
import { inspectWorldBookDocument, updateWorldBookDocument } from '../tavern-plugin/lib/domain/worldbook-resource.js'

// 从当前源码现场组装客户端（不写 lib/client.js），配合真实 mobile-resource-edits
// 域服务做 HTTP 边界测试：恢复、目标版本与 digest 校验不会对着永远说 yes 的假服务通过。
const clientSource = await assembleTavernClient()
const hashOf = value => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex')

function createServer() {
  const archivePreviews=createMobileCardArchivePreviews()
  const clone = value => structuredClone(value)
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
    alternate_greetings: [], tags: ['东方'], character_book: null, avatar: { file: 'lin.png', kept: true },
    extensions: { talkativeness: 0.4 },
  }
  const cards = new Map([['cards/lin.json', card]])
  const scriptBindings = new Map()
  const lore = { name: '湖底设定', entries: { '0': { uid: 0, key: ['龙'], keysecondary: [], comment: '龙', content: '龙居于湖底。', disable: false, constant: false, selective: true, order: 100, position: 0, extensions: { position: 0, regex_scripts: [] } } } }
  const worldbooks = new Map()
  const bookRecord = (path, document) => ({ source: { kind: 'standalone', path }, view: inspectWorldBookDocument(clone(document)), globalEnabled: false })
  worldbooks.set('worldbooks/lore.json', bookRecord('worldbooks/lore.json', lore))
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
    update: async (id, mutate) => {
      assert.equal(id, chat.id)
      const next = await mutate(clone(chat))
      if (next !== undefined) { Object.assign(chat, next); chat._storageRevision = (chat._storageRevision || 0) + 1 }
      return clone(chat)
    },
  }
  const bookFor = cardPath => {
    const owner = cards.get(cardPath)
    if (owner?.character_book) return { source: { kind: 'card', cardPath, cardName: owner.name }, document: owner.character_book }
    return { source: { kind: 'standalone', path: 'worldbooks/lore.json' }, document: worldbooks.get('worldbooks/lore.json').view.raw }
  }
  const deps = {
    store,
    readCard: async path => cards.has(path) ? clone(cards.get(path)) : undefined,
    previewCardChange: async (path,patch) => ({source:clone(cards.get(path)),after:{...clone(cards.get(path)),...patch},
      workingDigest:hashOf(cards.get(path))}),
    updateCard: async (path, patch, expectedWorkingDigest) => {
      if (expectedWorkingDigest !== undefined && hashOf(cards.get(path)) !== expectedWorkingDigest)
        throw Object.assign(new Error('卡文件已变化'),{code:'MOBILE_RESOURCE_STALE'})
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
    changeScript: async ({ action, cardPath, expectedPath, name }) => {
      if ((scriptBindings.get(cardPath)?.path || null) !== expectedPath) throw Object.assign(new Error('绑定变化'), { code:'MOBILE_RESOURCE_STALE' })
      const scriptPath = action === 'unbind' ? null : 'materials/' + name
      if (scriptPath) scriptBindings.set(cardPath, { path:scriptPath, title:name, available:true, chunkCount:1, sourceChars:6 })
      else scriptBindings.delete(cardPath)
      return { action, cardPath, scriptPath }
    },
    importCardArchive: async (payload,version) => {
      const archive=archivePreviews.resolve(payload,version)
      const path='cards/'+archive.payload.name
      assert.equal(cards.has(path),false)
      cards.set(path,{...card,path,name:archive.name})
      return {mode:'archive',path,name:archive.name,created:true}
    },
    createCard: async fields => {
      const path = 'cards/' + fields.name + '.json'
      const card = { ...fields, path }
      cards.set(path, card)
      return { mode: 'create', path, name: card.name, card, created: true }
    },
    readWorldBook: async source => {
      const key = source?.kind === 'card' ? 'card:' + source.cardPath : source?.path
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
      const key = source?.kind === 'card' ? 'card:' + source.cardPath : source.path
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
      const book = sources && sources.length
        ? { source: { kind: 'merged', sources }, document: clone(worldbooks.get('worldbooks/lore.json').view.raw) }
        : bookFor(header.cardPath)
      const digest = hashOf({ card, book: book.document, revision: header.cardContextRevision || 0 })
      if (expectedDigest !== undefined && expectedDigest !== digest) throw new Error('人物卡或世界书已再次修改，请刷新后确认')
      return {
        patch: {
          cardContextSnapshot: '快照:' + card.name, cardDefinitionSnapshot: clone(card), cardContentDigest: 'card-digest',
          worldbookLibraryDigest: 'book-digest', cardName: card.name,
          openingWorldbookSnapshot: { version: 1, libraryDigest: 'book-digest', source: clone(book.source), document: clone(book.document) },
          userProfileEnabled: header.userProfileEnabled, userProfileId: header.userProfileId,
          userProfileRevision: header.userProfileRevision, userProfileContextSnapshot: header.userProfileContextSnapshot,
          cardContextRevision: (Number(header.cardContextRevision) || 0) + 1,
        },
        digest,
      }
    },
  }
  const organization = createCardOrganization(store)
  files.set('card-organization.json', { version: 1, groups: ['测试分组'], cards: {} })
  const playChats = new Map([[chat.id, { ...clone(chat), chatId: chat.id, title: '守灯人的记录' }]])
  const failures = new Map()
  const listCards = () => organization.project([...cards.values()].map(card => ({ path: card.path, name: card.name, hasImage: false })))
  const management = createMobileCardManagement({
    readOrganization: organization.read,
    updateOrganization: organization.update,
    listCards,
    readCard: deps.readCard,
    renameCard: async (path, name) => {
      const target = 'cards/' + name.replace(/\.json$/, '') + '.json'
      if (cards.has(target)) throw Object.assign(new Error('已有同名人物卡'), { code: 'MOBILE_RESOURCE_CONFLICT' })
      cards.set(target, { ...cards.get(path), path: target })
      cards.delete(path)
      await organization.movePath(path, target)
      return { path: target, name: cards.get(target).name }
    },
    deleteCard: async path => {
      if (failures.has(path)) throw Object.assign(new Error(failures.get(path)), { code: failures.get(path) })
      cards.delete(path)
      await organization.movePath(path, null)
      return { deleted: true }
    },
    listPlayChats: async paths => [...playChats.values()].filter(chat => paths.includes(chat.cardPath)).map(clone),
    deleteChat: async id => ({ removed: playChats.delete(id) }),
    readOperationReceipt: organization.readOperationReceipt,
  })
  const service = createMobileResourceEdits({ ...deps, cardManagement: management,
    recoverLibraryEffect: async plan => ['resource.cardOrganize', 'resource.cardRename', 'resource.cardDelete'].includes(plan.request.kind)
      ? management.recover({ requestId: plan.request.requestId, hash: plan.hash, payload: plan.request.payload }) : null,
  })
  const catalog = () => ({ standalone: [...worldbooks.keys()].filter(key => !key.startsWith('card:')).map(path => {
    const record = worldbooks.get(path)
    return { kind: 'standalone', path, name: record.view.displayName, entryCount: record.view.entryCount, enabledCount: record.view.enabledCount, diagnostics: 0, importedAt: 1, updatedAt: 2, globalEnabled: false }
  }), embedded: [], diagnostics: [] })
  return { service, management, organization, playChats, failures, listCards, deps, cards, worldbooks, chat, files, catalog, bookRecord, scriptBindings , archivePreviews }
}

async function mount(t, options = {}) {
  const server = createServer()
  const scripts = new Map([['materials/夜巡.md','第一幕：渡口雾散。'+'R'.repeat(3010)+'不应发送的剧本末尾']])
  const creationReferences = createMobileCreationReferences({
    read: ({kind,path}) => kind === 'script' ? scripts.get(path) :
      kind === 'card' ? server.cards.get(path) : server.worldbooks.get(path)?.view.raw,
  })
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(12000)
  const errors = [], calls = []
  const loseKinds = options.loseKinds || new Set()
  const allowedMethods = new Set(['getMobileCapabilities', 'listCards', 'getCard', 'cardPlugins', 'getCardOrganization', 'getScriptInfo', 'getWorldBookBinding',
    'listMobileCardImports', 'getMobileScriptLibrary', 'previewMobileCardArchive', 'prepareMobileCardArchiveExport',
    'listMobileCreationReferences', 'previewMobileCreationReferences', 'generateMobileCardDraft',
    'getMobileCardVersion', 'previewMobileCardEdit', 'getMobileWorldbookVersion', 'previewMobileWorldbookEdit', 'getMobileCardManagement', 'previewMobileCardDelete', 'previewMobileResourceApply', 'submitMobileResourceEdit', 'queryMobileResourceEdit',
    'listWorldBooks', 'getWorldBook', 'getWorldBookAssociations', 'confirmSessionPatch'])
  page.on('pageerror', error => errors.push(error.message))
  await page.route('http://tavern.test/**', async route => {
    const url = new URL(route.request().url())
    if (!url.pathname.startsWith('/api/dsh-tavern/')) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' })
    const method = url.pathname.split('/').at(-1)
    const args = route.request().postDataJSON() || {}
    try {
      let result
      if (method === 'getMobileCapabilities') result = { capabilities: { mode: 'harmonyos-basic' } }
      else if (method === 'listMobileCardImports') result = { imports: [] }
      else if (method === 'listCards') result = { cards: await server.listCards() }
      else if (method === 'getCard') result = { card: server.cards.get(args.path) }
      else if (method === 'cardPlugins') result = { plugins: [] }
      else if (method === 'getCardOrganization') result = await server.organization.read()
      else if (method === 'listMobileCreationReferences') result = {items:[
        ...[...server.cards.keys()].map(path => ({kind:'card',path,label:path})),
        ...[...server.worldbooks.keys()].map(path => ({kind:'worldbook',path,label:path})),
        ...[...scripts.keys()].map(path => ({kind:'script',path,label:path.split('/').pop()})),
      ]}
      else if (method === 'previewMobileCreationReferences') result = await creationReferences.preview(args.references)
      else if (method === 'generateMobileCardDraft') {
        const items = await creationReferences.take(args.referenceTicket)
        result = {draft:{name:'新渡口守灯人',description:items.map(item => item.text).join('\n'),first_mes:'来迟了。'}}
      }
      else if (method === 'prepareMobileCardArchiveExport') result = { transfer:{ ticket:'12345678-1234-4234-8234-123456789abc' } }
      else if (method === 'previewMobileCardArchive') {
        result={preview:server.archivePreviews.create(args,await server.service.libraryVersion())}
      }
      else if (method === 'getMobileScriptLibrary') result = { binding:server.scriptBindings.get(args.cardPath) || null, scripts:[], version:await server.service.libraryVersion() }
      else if (method === 'getScriptInfo') result = { script: null }
      else if (method === 'getWorldBookBinding') result = { binding: { kind: 'none', source: null, name: '', available: true } }
      else if (method === 'getMobileCardVersion') result = await server.service.cardVersion(args.path)
      else if (method === 'previewMobileCardEdit') result = await server.service.previewCardEdit(args)
      else if (method === 'getMobileCardManagement') result = await server.service.cardManagementView()
      else if (method === 'previewMobileCardDelete') result = await server.service.previewCardDelete(args.paths)
      else if (method === 'previewMobileWorldbookEdit') result = await server.service.previewWorldbookEdit(args)
      else if (method === 'getMobileWorldbookVersion') result = await server.service.worldbookVersion(args.source, args.editor)
      else if (method === 'previewMobileResourceApply') result = await server.service.previewApplyToGame(args)
      else if (method === 'submitMobileResourceEdit') {
        if (options.dropBeforeKinds?.has(args.request.kind)) {
          options.dropBeforeKinds.delete(args.request.kind)
          calls.push({ method, args, droppedBeforeCommit: true })
          return route.abort('failed')
        }
        result = await server.service.commit(args.request)
        if (options.afterSubmit) await options.afterSubmit(args.request)
        if (args.request && loseKinds.has(args.request.kind)) {
          loseKinds.delete(args.request.kind)
          calls.push({ method, args, result })
          return route.abort('failed')
        }
      }
      else if (method === 'queryMobileResourceEdit') result = await server.service.query(args.sessionId || 'resources', args.requestId)
      else if (method === 'listWorldBooks') result = server.catalog()
      else if (method === 'getWorldBook') result = server.worldbooks.get(args.source?.path) || server.worldbooks.get('worldbooks/lore.json')
      else if (method === 'getWorldBookAssociations') result = { associations: { source: args.source, cards: [], boundCards: [], conflict: false } }
      else throw new Error('unexpected RPC ' + method)
      if (!allowedMethods.has(method)) throw new Error('unexpected RPC ' + method)
      const body = { ok: true, ...(result ?? {}) }
      calls.push({ method, args, result: body })
      return route.fulfill({ json: body })
    } catch (error) {
      calls.push({ method, args, result: { error: String(error.code || error.message) } })
      // 真实宿主把域错误序列化为 HTTP 200 + {ok:false,error,errorCode}。
      return route.fulfill({ json: { ok: false, error: String(error.message || error.code), errorCode: String(error.code || '') } })
    }
  })
  await page.goto('http://tavern.test/')
  await page.addScriptTag({ content: await browserReactScript() })
  await page.addScriptTag({ content: 'window.__DSH_HARMONY_CAPABILITIES__={mode:"harmonyos-basic"};' })
  await page.addScriptTag({ content: 'window.__ModuleLoader__={load(d){window.client=d.factory(name=>name==="react"?modules.react:{});}};' })
  await page.addScriptTag({ content: clientSource })
  if (options.tab) await page.evaluate(tab => { window.__tab = tab }, options.tab)
  if (options.tabMeta) await page.evaluate(meta => { window.__tabMeta = meta }, options.tabMeta)
  await page.evaluate(() => {
    const tabs = {}, noop = () => () => {}
    const ctx = {
      inject() { return { dispose() {} } },
      get() {},
      effect(run, label) {
        if (['dsh-tavern: Better Sidebar user profile tab', 'dsh-tavern: guide library',
          'dsh-tavern: Better Sidebar card library tab', 'dsh-tavern: Better Sidebar worldbook library tab'].includes(label)) return run()
        return () => {}
      },
      slots: { inject(_name, run) { return run() }, register() { return () => {} } },
      sessions: { subagentAddress: () => null, refresh: async () => {}, list: { getSnapshot: () => ({ current: '', byId: {} }) }, binding: () => null },
      workspaces: {},
      betterSidebar: { updateTab() {}, registerTab(spec) { tabs[spec.id] = spec; return () => {} } },
      tavernSessionSignals: { subscribe: noop },
    }
    window.client.apply(ctx)
    const React = modules.react
    const tabId = window.__tab || 'dsh-tavern:cards'
    modules['react-dom/client'].createRoot(document.querySelector('#root')).render(React.createElement(tabs[tabId].component,
      { ctx, sessionId: 'game', scope: { sessionId: 'game' }, visible: true, tab: { id: tabId, meta: window.__tabMeta || null } }))
  })
  const submits = kind => calls.filter(call => call.method === 'submitMobileResourceEdit' && call.args.request.kind === kind)
  const queries = () => calls.filter(call => call.method === 'queryMobileResourceEdit')
  const waitForSubmit = async (kind, count = 1) => {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      if (submits(kind).length >= count) return
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    throw new Error('submit ' + kind + ' x' + count + ' not observed; calls=' + JSON.stringify(calls.map(call => call.method + ':' + (call.args.request?.kind || ''))))
  }
  const waitForQueries = async (count = 1) => {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      if (queries().length >= count) return
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    throw new Error('queryMobileResourceEdit x' + count + ' not observed; calls=' + JSON.stringify(calls.map(call => call.method)))
  }
  const confirmDialog = page.locator('dialog[aria-label="确认操作"]')
  const confirmButton = () => confirmDialog.getByRole('button', { name: '确认', exact: true })
  const cardField = label => page.locator('.dsh-tavern-card-field').filter({ hasText: label }).locator('textarea')
  return { page, calls, errors, server, submits, queries, waitForSubmit, waitForQueries, confirmDialog, confirmButton, cardField,
    unexpected: () => calls.filter(call => !allowedMethods.has(call.method)) }
}

test('手机人物卡编辑：另存副本默认创建新身份，修改原件需差异确认', async t => {
  const context = await mount(t, { tab: 'dsh-tavern:cards', tabMeta: { cardPath: 'cards/lin.json' } })
  const { page, errors, submits, confirmDialog, confirmButton, cardField } = context

  await t.test('字段默认只读，编辑后可修改', async () => {
    await page.locator('.dsh-tavern-card-fields').waitFor()
    const description = cardField('角色描述')
    assert.equal(await description.isDisabled(), true)
    await page.getByRole('button', { name: '编辑', exact: true }).click()
    assert.equal(await description.isDisabled(), false)
  })

  await t.test('另存副本走持久请求并创建新卡', async () => {
    await cardField('角色描述').fill('湖畔守灯人（改）')
    await page.getByRole('button', { name: '另存副本', exact: true }).click()
    await page.getByText('已另存副本：林澈 副本').waitFor()
    const saved = submits('resource.cardSave').at(-1)
    assert.equal(saved.args.request.payload.mode, 'copy')
    assert.equal(saved.args.request.payload.sourcePath, 'cards/lin.json')
    assert.equal(saved.args.request.payload.patch.description, '湖畔守灯人（改）')
    assert.equal(saved.args.request.payload.expectedDigest.length, 64)
    assert.equal(context.server.cards.get('cards/lin.json').description, '湖畔守灯人')
    assert.equal(context.server.cards.get('cards/林澈 副本.json').description, '湖畔守灯人（改）')
    assert.deepEqual(context.server.cards.get('cards/林澈 副本.json').avatar, { file: 'lin.png', kept: true })
  })

  await t.test('修改原件显示长字段结尾，取消不写，确认后提交同一预览', async () => {
    await page.getByRole('button', { name: '编辑', exact: true }).click()
    const next = '确认后的新描述'.repeat(18)+'【新结尾】'
    await cardField('角色描述').fill(next)
    await page.getByRole('button', { name: '修改原件', exact: true }).click()
    await confirmDialog.waitFor()
    assert.match(await confirmDialog.textContent(), /角色描述/)
    assert.match(await confirmDialog.textContent(), /修改前：\s*湖畔守灯人/)
    assert.match(await confirmDialog.textContent(), /【新结尾】/)
    await confirmDialog.getByRole('button',{name:'取消',exact:true}).click()
    assert.equal(submits('resource.cardSave').filter(call=>call.args.request.payload.mode==='original').length,0)
    assert.equal(await cardField('角色描述').inputValue(),next)
    await page.getByRole('button', { name: '修改原件', exact: true }).click()
    await confirmButton().click()
    await page.getByText('已修改原件', { exact: false }).waitFor()
    const saved = submits('resource.cardSave').at(-1)
    const reviewed = context.calls.filter(call=>call.method==='previewMobileCardEdit').at(-1).result
    assert.equal(saved.args.request.payload.mode, 'original')
    assert.equal(saved.args.request.payload.expectedDigest,reviewed.digest)
    assert.deepEqual(saved.args.request.payload.patch,reviewed.patch)
    assert.equal(saved.args.request.payload.reviewTicket,reviewed.reviewTicket)
    assert.equal(context.server.cards.get('cards/lin.json').description, next)
  })

  assert.deepEqual(errors, [])
  assert.deepEqual(context.unexpected(), [])
})

test('手机人物卡编辑：预览前原件冲突保留草稿并提示刷新', async t => {
  const context = await mount(t, { tab: 'dsh-tavern:cards', tabMeta: { cardPath: 'cards/lin.json' } })
  const { page, errors, submits, confirmDialog, cardField } = context
  await page.locator('.dsh-tavern-card-fields').waitFor()
  await page.getByRole('button', { name: '编辑', exact: true }).click()
  await cardField('角色描述').fill('我的本地草稿')
  // 模拟另一端在用户读取之后修改了原件。
  await context.server.deps.updateCard('cards/lin.json', { description: '别处先改了' })
  await page.getByRole('button', { name: '修改原件', exact: true }).click()
  await page.locator('.dsh-card-error').waitFor()
  assert.equal(await confirmDialog.count(),0)
  assert.match(await page.locator('.dsh-card-error').textContent(), /已被修改/)
  assert.equal(await cardField('角色描述').inputValue(), '我的本地草稿')
  assert.equal(submits('resource.cardSave').length, 0, '读取版本发现冲突时，写请求不出浏览器；服务端CAS仍由领域/RPC测试覆盖')
  assert.equal(context.server.cards.get('cards/lin.json').description, '别处先改了')
  assert.deepEqual(errors, [])
})

test('手机人物卡编辑：确认页打开后原件变化仍拒绝提交', async t => {
  const ctx = await mount(t,{tab:'dsh-tavern:cards',tabMeta:{cardPath:'cards/lin.json'}})
  const {page,server,confirmDialog,confirmButton,cardField}=ctx
  await page.getByRole('button',{name:'编辑',exact:true}).click()
  await cardField('角色描述').fill('用户保留的编辑')
  await page.getByRole('button',{name:'修改原件',exact:true}).click()
  await confirmDialog.waitFor()
  await server.deps.updateCard('cards/lin.json',{description:'确认期间改变'})
  await confirmButton().click()
  await page.getByText(/人物卡已被修改；请重新打开原卡核对/).waitFor()
  assert.equal(await cardField('角色描述').inputValue(),'用户保留的编辑')
  assert.equal(server.cards.get('cards/lin.json').description,'确认期间改变')
})

test('手机人物卡编辑：原件保存丢响应可独立核对，不重新预览或提交', async t => {
  const ctx = await mount(t,{tab:'dsh-tavern:cards',tabMeta:{cardPath:'cards/lin.json'},loseKinds:new Set(['resource.cardSave'])})
  const {page,calls,submits,queries,confirmButton,cardField}=ctx
  await page.getByRole('button',{name:'编辑',exact:true}).click()
  await cardField('角色描述').fill('响应丢失但成功落盘')
  await page.getByRole('button',{name:'修改原件',exact:true}).click()
  await confirmButton().click()
  await page.getByText(/网络中断.*待确认/).waitFor()
  await cardField('角色描述').fill('另一个尚未保存的草稿')
  await page.getByRole('button',{name:'核对上次保存',exact:true}).click()
  await page.getByText('已核对上次保存：已修改原件',{exact:true}).waitFor()
  assert.equal(await cardField('角色描述').inputValue(),'另一个尚未保存的草稿')
  assert.equal(submits('resource.cardSave').length,1)
  assert.equal(calls.filter(row=>row.method==='previewMobileCardEdit').length,1)
  assert.equal(queries()[0].args.requestId,submits('resource.cardSave')[0].args.request.requestId)
})

test('手机人物卡编辑：另一张卡不能领取本卡回执，未编辑的数组保持原样', async t => {
  const ctx=await mount(t,{loseKinds:new Set(['resource.cardSave'])})
  const {page,server,calls,cardField,confirmButton,queries,submits}=ctx
  const button=name=>page.getByRole('button',{name,exact:true})
  const open=name=>page.locator('button.dsh-tavern-library-card').filter({hasText:name}).click()
  await server.deps.updateCard('cards/lin.json',{alternate_greetings:['', '另一个开场'],tags:['完整,标签']})
  await server.deps.createCard({name:'乙测试卡',description:'乙保持不变',first_mes:'乙的开场'})
  await open('林澈')
  await button('编辑').click()
  await cardField('角色描述').fill('新的角色描述')
  await button('修改原件').click()
  await confirmButton().click()
  await page.getByText(/网络中断.*待确认/).waitFor()
  assert.deepEqual(submits('resource.cardSave')[0].args.request.payload.patch,{description:'新的角色描述'})
  await button('← 返回').click()
  await open('乙测试卡')
  await button('核对上次保存').click()
  await page.getByText(/待确认请求不属于这张人物卡/).waitFor()
  assert.equal(queries().length,0)
  await button('← 返回').click()
  await open('林澈')
  await button('核对上次保存').click()
  await page.getByText(/已核对上次保存/).waitFor()
  assert.equal(queries().length,1)
  assert.equal(calls.filter(call=>call.method==='previewMobileCardEdit').length,1)
  assert.deepEqual(server.cards.get('cards/lin.json').alternate_greetings,['','另一个开场'])
  assert.deepEqual(server.cards.get('cards/lin.json').tags,['完整,标签'])
})

test('手机人物卡编辑：保存期间锁定输入，切卡后迟到回执不回填错误详情', async t => {
  let entered,release
  const waiting=new Promise(resolve=>{entered=resolve})
  const gate=new Promise(resolve=>{release=resolve})
  t.after(()=>release())
  const ctx=await mount(t,{afterSubmit:async()=>{entered(); await gate}})
  const {page,server,cardField,confirmButton,waitForSubmit}=ctx
  const button=name=>page.getByRole('button',{name,exact:true})
  const open=name=>page.locator('button.dsh-tavern-library-card').filter({hasText:name}).click()
  await server.deps.createCard({name:'切卡目标',description:'目标保持不变',first_mes:'目标开场'})
  await open('林澈')
  await button('编辑').click()
  await cardField('角色描述').fill('A卡提交内容')
  await button('修改原件').click()
  await confirmButton().click()
  await waiting
  assert.equal(await cardField('角色描述').isDisabled(),true)
  await button('← 返回').click()
  await open('切卡目标')
  await cardField('角色描述').waitFor()
  release()
  await waitForSubmit('resource.cardSave')
  await page.waitForFunction(()=>!document.querySelector('dialog'))
  assert.equal(await cardField('角色描述').inputValue(),'目标保持不变')
})

test('手机世界书编辑：条目修改走持久请求，动态字段只读', async t => {
  const context = await mount(t, { tab: 'dsh-tavern:worldbooks' })
  const { page, errors, submits, confirmDialog, confirmButton } = context
  await page.getByRole('button', { name: /湖底设定/ }).click()
  await page.locator('.dsh-tavern-worldbook-editor').waitFor()
  await page.locator('.dsh-tavern-worldbook-entry').first().locator('summary').click()
  await page.getByText('动态/未知字段').waitFor()
  await page.locator('textarea[aria-label="条目内容"]').fill('龙居于湖底，怕光。')
  await page.getByRole('button', { name: '修改原件', exact: true }).click()
  const review = page.getByRole('region', { name: '世界书完整差异' })
  await review.waitFor().catch(async error => {
    throw new Error(await page.locator('.dsh-tavern-worldbook-editor').innerText(), { cause: error })
  })
  assert.match(await review.innerText(), /龙居于湖底。/)
  assert.match(await review.innerText(), /龙居于湖底，怕光。/)
  await review.getByRole('button', { name: '确认修改原件' }).click()
  await page.getByText('已修改原件世界书').waitFor()
  const saved = submits('resource.worldbookSave').at(-1)
  assert.equal(saved.args.request.payload.mode, 'original')
  assert.equal(saved.args.request.payload.source.path, 'worldbooks/lore.json')
  assert.equal(saved.args.request.payload.update.operations[0].patch.content, '龙居于湖底，怕光。')
  assert.equal(saved.args.request.payload.expectedDigest.length, 64)
  const record = context.server.worldbooks.get('worldbooks/lore.json')
  assert.equal(record.view.raw.entries[0].content, '龙居于湖底，怕光。')
  assert.deepEqual(record.view.raw.entries[0].extensions, { position: 0, regex_scripts: [] })
  assert.deepEqual(errors, [])
  assert.deepEqual(context.unexpected(), [])
})

test('手机应用资源到当前游戏：预览摘要确认后下一轮生效', async t => {
  const context = await mount(t, { tab: 'dsh-tavern:cards', tabMeta: { cardPath: 'cards/lin.json' } })
  const { page, errors, submits, calls, confirmDialog, confirmButton } = context
  await page.locator('.dsh-tavern-card-fields').waitFor()
  await page.getByRole('button', { name: '应用到当前游戏', exact: true }).click()
  await confirmDialog.waitFor()
  const summary = await confirmDialog.textContent()
  assert.match(summary, /应用到当前游戏/)
  assert.match(summary, /保留：Guide、长期偏好快照、消息历史/)
  assert.match(summary, /只影响下一轮及之后的生成/)
  await confirmButton().click()
  await page.getByText('已应用到当前游戏，下一轮生成生效').waitFor()
  const applied = submits('resource.applyToGame').at(-1)
  assert.equal(applied.args.request.target.chatId, 'chat-1')
  assert.equal(applied.args.request.target.version, 7)
  assert.equal(applied.args.request.payload.mode, 'card')
  assert.equal(applied.args.request.payload.targetPath, 'cards/lin.json')
  const preview = calls.filter(call => call.method === 'previewMobileResourceApply').at(-1)
  assert.equal(applied.args.request.payload.expectedGameDigest, preview.result.gameDigest)
  assert.equal(applied.args.request.payload.expectedResourceDigest, preview.result.resourceDigest)
  assert.equal(applied.args.request.target.chatId, preview.result.target.chatId)
  const chat = context.server.chat
  assert.equal(chat.cardContextRevision, 3)
  assert.equal(chat.tavernHelperLifecycleRevision, 2)
  assert.equal(chat.messages.length, 1)
  assert.deepEqual(chat.guides, [{ id: 'g1', text: '保持慢热' }])
  assert.deepEqual(errors, [])
  assert.deepEqual(context.unexpected(), [])
})

test('响应丢失后待确认写阻止再保存；独立核对只查询原身份', async t => {
  const loseKinds = new Set(['resource.cardSave'])
  const context = await mount(t, { tab: 'dsh-tavern:cards', tabMeta: { cardPath: 'cards/lin.json' }, loseKinds })
  const { page, errors, submits, queries, waitForQueries, cardField } = context

  await t.test('首次副本保存已提交但响应丢失', async () => {
    await page.locator('.dsh-tavern-card-fields').waitFor()
    await page.getByRole('button', { name: '编辑', exact: true }).click()
    await cardField('角色描述').fill('副本描述 A')
    await page.getByRole('button', { name: '另存副本', exact: true }).click()
    await page.getByText('网络中断，操作已提交但结果待确认').waitFor()
    assert.equal(submits('resource.cardSave').length, 1)
    assert.equal(queries().length, 0)
  })

  await t.test('挂起期间的不同内容先被拦截，不发送也不清除旧身份', async () => {
    await cardField('角色描述').fill('另一份描述')
    await page.getByRole('button', { name: '另存副本', exact: true }).click()
    await page.getByText(/请先核对上次保存/).waitFor()
    assert.equal(submits('resource.cardSave').length, 1, '同类型不同内容不得重复提交或冒用结果')
    assert.equal(queries().length, 0)
  })

  await t.test('独立核对只查询原身份，后续草稿不受影响', async () => {
    await page.getByRole('button', { name: '核对上次保存', exact: true }).click()
    await page.getByText('已另存副本：林澈 副本').waitFor()
    await waitForQueries(1)
    assert.equal(submits('resource.cardSave').length, 1)
    assert.equal(queries().length, 1)
    assert.equal(queries()[0].args.requestId,submits('resource.cardSave')[0].args.request.requestId)
    assert.equal(await cardField('角色描述').inputValue(),'另一份描述')
  })

  assert.deepEqual(errors, [])
})

test('手机人物卡管理：分组移动与重命名走持久资源事务', async t => {
  const context = await mount(t, { tab: 'dsh-tavern:cards' })
  const { page, errors, submits } = context
  await page.locator('.dsh-tavern-card-library').waitFor()
  await page.locator('details.dsh-tavern-card-row-menu').first().locator('summary').click()
  await page.getByRole('button', { name: '测试分组', exact: true }).click()
  await context.waitForSubmit('resource.cardOrganize')
  const organized = submits('resource.cardOrganize').at(-1)
  assert.equal(organized.args.request.payload.operation.action, 'cards')
  assert.deepEqual(organized.args.request.payload.operation.paths, ['cards/lin.json'])
  assert.equal(organized.args.request.payload.operation.group, '测试分组')
  assert.equal(organized.args.request.payload.expectedOrganizationDigest.length, 64)
  assert.equal((await context.server.organization.read()).cards['cards/lin.json'].group, '测试分组')
  const proof = await context.server.organization.readOperationReceipt(organized.args.request.requestId)
  assert.equal(proof.path, 'card-organization.json')
  assert.equal(proof.kind, 'resource.cardOrganize')
  assert.equal(organized.args.request.payload.expectedLibraryDigest.length, 64)
  await page.getByRole('button', { name: /林澈/ }).click()
  await page.getByRole('button', { name: '重命名', exact: true }).click()
  const prompt = page.locator('dialog[aria-label="重命名人物卡文件"]')
  await prompt.locator('input').fill('lin-new.json')
  await prompt.getByRole('button', { name: '确认', exact: true }).click()
  await context.waitForSubmit('resource.cardRename')
  const renamed = submits('resource.cardRename').at(-1)
  assert.equal(renamed.args.request.payload.path, 'cards/lin.json')
  assert.equal(renamed.args.request.payload.name, 'lin-new.json')
  assert.equal(renamed.args.request.payload.expectedDigest.length, 64)
  assert.equal(context.server.cards.has('cards/lin-new.json'), true)
  assert.equal(context.server.cards.has('cards/lin.json'), false)
  assert.equal((await context.server.organization.read()).cards['cards/lin-new.json'].group, '测试分组')
  assert.deepEqual(errors, [])
  assert.deepEqual(context.unexpected(), [])
})

test('手机人物卡批量删除：预览确认后可同删游玩记录', async t => {
  const context = await mount(t, { tab: 'dsh-tavern:cards' })
  const { page, errors, submits, confirmDialog, confirmButton } = context
  await page.locator('.dsh-tavern-card-library').waitFor()
  await page.getByRole('button', { name: '批量管理', exact: true }).click()
  await page.getByRole('checkbox', { name: '选择人物卡：林澈（cards/lin.json）' }).check()
  await page.getByRole('button', { name: '删除（1）', exact: true }).click()
  await confirmDialog.waitFor()
  assert.match(await confirmDialog.textContent(), /删除所选的 1 张人物卡/)
  await confirmButton().click()
  await confirmDialog.waitFor()
  assert.match(await confirmDialog.textContent(), /1 个游玩记录/)
  await confirmDialog.getByRole('button', { name: '一起删除', exact: true }).click()
  await context.waitForSubmit('resource.cardDelete')
  const deleted = submits('resource.cardDelete').at(-1)
  assert.equal(deleted.args.request.payload.path, 'cards/lin.json')
  assert.equal(deleted.args.request.payload.deleteChats, true)
  assert.deepEqual(deleted.args.request.payload.chatIds, ['chat-1'])
  assert.equal(deleted.args.request.payload.expectedDigest.length, 64)
  assert.equal(context.server.playChats.has('chat-1'), false)
  assert.equal(context.server.cards.has('cards/lin.json'), false)
  assert.deepEqual(errors, [])
  assert.deepEqual(context.unexpected(), [])
})

async function chooseBatchDelete(context, names = ['林澈（cards/lin.json）']) {
  const { page, confirmDialog, confirmButton } = context
  await page.getByRole('button', { name: '批量管理', exact: true }).click()
  for (const name of names) await page.getByRole('checkbox', { name: '选择人物卡：' + name, exact: true }).check()
  await page.getByRole('button', { name: '删除（' + names.length + '）', exact: true }).click()
  await confirmDialog.waitFor()
  await confirmButton().click()
  await confirmDialog.getByRole('button', { name: '保留游玩记录', exact: true }).waitFor()
}

test('手机删除保留历史；批量部分失败保留勾选与固定错误码，重试只处理失败卡', async t => {
  const context = await mount(t)
  const { page, server, submits, confirmDialog, confirmButton } = context
  server.cards.set('cards/other.json', { ...server.cards.get('cards/lin.json'), path: 'cards/other.json', name: '另一位' })
  // Reload the visible list without changing the journal or resetting browser state.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.getByRole('button', { name: /另一位/ }).waitFor()
  server.failures.set('cards/lin.json', 'MOBILE_RESOURCE_STALE')
  await chooseBatchDelete(context, ['林澈（cards/lin.json）', '另一位（cards/other.json）'])
  await confirmDialog.getByRole('button', { name: '保留游玩记录', exact: true }).click()
  await page.getByRole('status').filter({ hasText: '已删除 1 张，1 张失败' }).waitFor()
  assert.match(await page.locator('.dsh-tavern-card-batch-notice').textContent(), /林澈：MOBILE_RESOURCE_STALE/)
  assert.equal(await page.getByRole('checkbox', { name: '选择人物卡：林澈（cards/lin.json）', exact: true }).isChecked(), true)
  assert.equal(server.cards.has('cards/other.json'), false)
  assert.equal(server.playChats.has('chat-1'), true)
  server.failures.clear()
  await page.getByRole('button', { name: '删除（1）', exact: true }).click()
  await confirmDialog.waitFor()
  await confirmButton().click()
  await confirmDialog.getByRole('button', { name: '保留游玩记录', exact: true }).click()
  await page.getByRole('status').filter({ hasText: '已删除 1 张。' }).waitFor()
  assert.equal(server.cards.size, 0)
  assert.equal(server.playChats.has('chat-1'), true)
  assert.equal(submits('resource.cardDelete').length, 3)
  assert.deepEqual(context.errors, [])
})

test('手机收藏与创建/重命名/删除分组、批量移动写入真实组织状态', async t => {
  const context = await mount(t)
  const { page, server } = context
  await page.getByRole('button', { name: /林澈/ }).click()
  await page.getByRole('button', { name: '☆ 收藏', exact: true }).click()
  await page.getByRole('button', { name: '★ 已收藏', exact: true }).waitFor()
  assert.equal((await server.organization.read()).cards['cards/lin.json'].starred, true)
  await page.getByRole('button', { name: '创建分组', exact: true }).click()
  let prompt = page.locator('dialog[aria-label="创建分组"]')
  await prompt.locator('input').fill('新分组')
  await prompt.getByRole('button', { name: '确认', exact: true }).click()
  await prompt.waitFor({ state: 'hidden' })
  assert.ok((await server.organization.read()).groups.includes('新分组'))
  await page.getByRole('button', { name: '← 返回', exact: true }).click()
  // Creating a group selects its initially empty filter.
  await page.getByLabel('选择分组：新分组', { exact: true }).click()
  await page.getByRole('button', { name: '全部', exact: true }).click()
  await page.getByRole('button', { name: '批量管理', exact: true }).click()
  await page.getByRole('checkbox', { name: '选择人物卡：林澈（cards/lin.json）', exact: true }).check()
  await page.getByLabel('移动所选人物卡到分组').selectOption('group:新分组')
  await context.waitForSubmit('resource.cardOrganize', 3)
  await page.getByLabel('移动所选人物卡到分组').isEnabled()
  await page.getByRole('button', { name: '完成', exact: true }).click()
  assert.equal((await server.organization.read()).cards['cards/lin.json'].group, '新分组')
  await page.getByLabel('选择分组：全部', { exact: true }).click()
  await page.getByRole('button', { name: '管理分组', exact: true }).click()
  await page.getByRole('button', { name: '重命名分组：新分组', exact: true }).click()
  prompt = page.locator('dialog[aria-label="重命名分组"]')
  await prompt.locator('input').fill('改名分组')
  await prompt.getByRole('button', { name: '确认', exact: true }).click()
  await page.getByRole('button', { name: '删除分组：改名分组', exact: true }).click()
  await context.confirmButton().click()
  await page.getByRole('button', { name: '删除分组：改名分组', exact: true }).waitFor({ state: 'hidden' })
  const state = await server.organization.read()
  assert.equal(state.groups.includes('改名分组'), false)
  assert.equal(state.cards['cards/lin.json'].group, '')
  assert.equal(state.cards['cards/lin.json'].starred, true)
  assert.deepEqual(context.errors, [])
})

for (const kind of ['resource.cardOrganize', 'resource.cardRename', 'resource.cardDelete']) {
  test(kind + ' lost response: retry queries original before preflight, never resubmits', async t => {
    const context = await mount(t, { loseKinds: new Set([kind]) })
    const { page, server, calls, submits, confirmDialog, confirmButton } = context
    let retry
    if (kind === 'resource.cardOrganize') {
      await page.getByRole('button', { name: /林澈/ }).click()
      retry = () => page.getByRole('button', { name: '☆ 收藏', exact: true }).click()
      await retry()
    } else if (kind === 'resource.cardRename') {
      await page.getByRole('button', { name: /林澈/ }).click()
      retry = async () => {
        await page.getByRole('button', { name: '重命名', exact: true }).click()
        const prompt = page.locator('dialog[aria-label="重命名人物卡文件"]')
        await prompt.locator('input').fill('lin-new.json')
        await prompt.getByRole('button', { name: '确认', exact: true }).click()
      }
      await retry()
    } else {
      await chooseBatchDelete(context)
      await confirmDialog.getByRole('button', { name: '一起删除', exact: true }).click()
      await page.getByRole('status').filter({ hasText: '1 张失败' }).waitFor()
      // A refresh no longer finds the deleted path; it must still be selectable.
      assert.equal(await page.getByRole('checkbox', { name: '选择人物卡：林澈（cards/lin.json）', exact: true }).isChecked(), true)
      retry = () => page.getByRole('button', { name: '删除（1）', exact: true }).click()
    }
    await context.waitForSubmit(kind)
    await page.getByText(/资源操作结果待确认|MOBILE_RESOURCE_PENDING/).first().waitFor()
    const before = calls.length
    await retry()
    await context.waitForQueries()
    if (kind === 'resource.cardOrganize') await page.getByRole('button', { name: '★ 已收藏', exact: true }).waitFor()
    if (kind === 'resource.cardRename') await page.getByText('lin-new.json', { exact: true }).waitFor()
    if (kind === 'resource.cardDelete') await page.getByRole('status').filter({ hasText: '已删除 1 张。' }).waitFor()
    assert.equal(submits(kind).length, 1)
    const original = submits(kind)[0].args.request.requestId
    assert.equal(context.queries()[0].args.requestId, original)
    const freshPreflight = calls.slice(before).filter(call => ['getMobileCardManagement', 'getMobileCardVersion', 'previewMobileCardDelete'].includes(call.method))
    // Opening the recovered rename result mounts an editor, which may read the
    // NEW path's version after recovery; it is not a preflight for another write.
    assert.ok(freshPreflight.every(call => kind === 'resource.cardRename' && call.method === 'getMobileCardVersion' && call.args.path === 'cards/lin-new.json'))
    const retryCalls = calls.slice(before)
    assert.equal(retryCalls[0].method, 'queryMobileResourceEdit', 'query must precede any new resource reads')
    if (kind === 'resource.cardDelete') {
      assert.equal(server.playChats.size, 0)
      assert.match(await page.locator('.dsh-tavern-card-batch-notice').textContent(), /游玩记录删除 1 个/)
    }
    assert.deepEqual(context.errors, [])
  })
}

test('未知原请求只查询，不自动重发或创建新身份', async t => {
  const context = await mount(t, { dropBeforeKinds: new Set(['resource.cardOrganize']) })
  const { page, calls, submits } = context
  await page.getByRole('button', { name: /林澈/ }).click()
  await page.getByRole('button', { name: '☆ 收藏', exact: true }).click()
  await page.getByText(/资源操作结果待确认/).first().waitFor()
  for (let count = 1; count <= 2; count++) {
    const before = calls.length
    await page.getByRole('button', { name: '☆ 收藏', exact: true }).click()
    await context.waitForQueries(count)
    await page.getByText('上次资源操作待确认；已查询原请求。', { exact: true }).waitFor()
    assert.deepEqual(calls.slice(before).map(call => call.method), ['queryMobileResourceEdit'])
    assert.equal(submits('resource.cardOrganize').length, 1)
  }
  assert.equal((await context.server.organization.read()).cards['cards/lin.json'], undefined)
  assert.deepEqual(context.errors, [])
})

test('重命名对话框绑定打开前版本；期间同路径替换不被重命名', async t => {
  const context = await mount(t)
  const { page, server, submits } = context
  await page.getByRole('button', { name: /林澈/ }).click()
  await page.getByRole('button', { name: '重命名', exact: true }).click()
  const prompt = page.locator('dialog[aria-label="重命名人物卡文件"]')
  await prompt.waitFor()
  await server.deps.updateCard('cards/lin.json', { name: '被替换的卡' })
  await prompt.locator('input').fill('must-not-rename.json')
  await prompt.getByRole('button', { name: '确认', exact: true }).click()
  await page.getByRole('alert').filter({ hasText: 'MOBILE_RESOURCE_STALE' }).waitFor()
  assert.equal(server.cards.has('cards/must-not-rename.json'), false)
  assert.equal(server.cards.get('cards/lin.json').name, '被替换的卡')
  assert.equal(submits('resource.cardRename').length, 1)
  assert.deepEqual(context.errors, [])
})

test('超过200条完整历史：确认前显示限制，仅保留全部历史删除或取消', async t => {
  const context = await mount(t)
  const { page, server, submits, confirmDialog, confirmButton } = context
  server.playChats.clear()
  for (let index = 0; index < 201; index++) server.playChats.set('chat-' + index, {
    chatId: 'chat-' + index, sessionId: 'game-' + index, title: '历史' + index, cardPath: 'cards/lin.json', cardName: '林澈', mode: 'story',
  })
  // Also verify that stale selection labels are replaced by the reviewed name.
  await page.getByRole('button', { name: '批量管理', exact: true }).click()
  await page.getByRole('checkbox', { name: '选择人物卡：林澈（cards/lin.json）', exact: true }).check()
  await server.deps.updateCard('cards/lin.json', { name: '预览里的新人物' })
  await page.getByRole('button', { name: '删除（1）', exact: true }).click()
  await confirmDialog.waitFor()
  let text = await confirmDialog.textContent()
  assert.match(text, /200/)
  assert.match(text, /保留全部游玩记录/)
  assert.match(text, /预览里的新人物/)
  await confirmDialog.getByRole('button', { name: '取消', exact: true }).click()
  assert.equal(submits('resource.cardDelete').length, 0)
  assert.equal(server.cards.size, 1)
  await page.getByRole('button', { name: '删除（1）', exact: true }).click()
  await confirmDialog.waitFor()
  await confirmButton().click()
  await page.getByRole('status').filter({ hasText: '已删除 1 张。' }).waitFor()
  assert.equal(submits('resource.cardDelete').length, 1)
  assert.equal(submits('resource.cardDelete')[0].args.request.payload.deleteChats, false)
  assert.deepEqual(submits('resource.cardDelete')[0].args.request.payload.chatIds, [])
  assert.equal(server.playChats.size, 201)
  assert.equal(server.cards.size, 0)
  assert.equal(await confirmDialog.isVisible(), false)
  assert.deepEqual(context.errors, [])
})

test('手机空白制卡草稿可重开，取消不写，丢响应只查询原发布', async t => {
  const context = await mount(t, { loseKinds: new Set(['resource.cardCreate']) })
  const { page, server, submits, queries, confirmDialog, confirmButton } = context
  const open = () => page.getByRole('button', { name: '从空白制卡', exact: true }).click()
  const save = () => page.getByRole('button', { name: '预览并保存新卡', exact: true }).click()
  await open()
  await page.getByLabel('角色名称', { exact: true }).fill('渡口守灯人')
  await page.getByLabel('开场白', { exact: true }).fill('灯亮了。')
  await page.getByRole('button', { name: '← 返回人物卡库', exact: true }).click()
  await open()
  assert.equal(await page.getByLabel('开场白', { exact: true }).inputValue(), '灯亮了。')
  await save()
  assert.match(await confirmDialog.innerText(), /灯亮了/)
  await confirmDialog.getByRole('button', { name: '取消', exact: true }).click()
  assert.equal(submits('resource.cardCreate').length, 0)
  await save()
  await confirmButton().click()
  await page.getByRole('alert').waitFor()
  assert.equal(submits('resource.cardCreate').length, 1)
  assert.equal(server.cards.get('cards/渡口守灯人.json').first_mes, '灯亮了。')
  await page.getByRole('button', { name: '查询上次制卡发布', exact: true }).click()
  await context.waitForQueries()
  await page.getByText('已创建人物卡：渡口守灯人', { exact: true }).waitFor()
  assert.equal(submits('resource.cardCreate').length, 1)
  assert.equal(queries()[0].args.requestId, submits('resource.cardCreate')[0].args.request.requestId)
  assert.deepEqual(context.errors, [])
  assert.deepEqual(context.unexpected(), [])
})

test('手机库内参考：取消不生成，确认只提交票据，生成不写库', async t => {
  const ctx = await mount(t)
  const {page,calls,confirmDialog,confirmButton,server} = ctx
  await page.setViewportSize({width:360,height:640})
  await page.addStyleTag({content:await readFile(new URL('../tavern-plugin/lib/client-assets/tavern.css',import.meta.url),'utf8')})
  const button = name => page.getByRole('button',{name,exact:true})
  await button('从空白制卡').click()
  await page.getByText('从文本或库内参考生成草案',{exact:true}).click()
  await button('选择人物卡、世界书或纯文本剧本').click()
  for (const path of ['cards/lin.json','worldbooks/lore.json','materials/夜巡.md']) {
    await page.getByLabel('参考资源',{exact:true}).selectOption(path)
    await button('添加参考').click()
  }
  assert.equal(await button('添加参考').isDisabled(),true)
  await button('← 返回人物卡库').click()
  await button('从空白制卡').click()
  await page.getByText('从文本或库内参考生成草案',{exact:true}).click()
  await button('移除参考 夜巡.md').waitFor()
  const generate = button('发送给模型生成草案')
  const generations = () => calls.filter(call => call.method === 'generateMobileCardDraft')
  await generate.click()
  await confirmDialog.waitFor()
  assert.match(await confirmDialog.innerText(), /湖畔守灯人/)
  assert.match(await confirmDialog.innerText(), /龙居于湖底/)
  assert.match(await confirmDialog.innerText(), /纯文本剧本 · 夜巡\.md.*前 3,000 字符/s)
  assert.match(await confirmDialog.innerText(), /第一幕：渡口雾散/)
  assert.doesNotMatch(await confirmDialog.innerText(), /不应发送的剧本末尾/)
  const reviewSize = await confirmDialog.locator('[tabindex="0"]').evaluate(el=>({
    vertical:el.scrollHeight>el.clientHeight, horizontal:el.scrollWidth>el.clientWidth, top:el.scrollTop,
  }))
  assert.deepEqual(reviewSize,{vertical:true,horizontal:false,top:0})
  await confirmDialog.getByRole('button',{name:'取消',exact:true}).click()
  await confirmDialog.waitFor({state:'hidden'})
  assert.equal(generations().length,0)
  await generate.click()
  await confirmButton().click()
  await page.waitForFunction(() => document.querySelector('input[aria-label="角色名称"]')?.value === '新渡口守灯人')
  const previews = calls.filter(call => call.method === 'previewMobileCreationReferences')
  assert.equal(previews.length,2)
  assert.equal(generations().length,1)
  const args = generations()[0].args
  assert.equal(args.referenceTicket,previews[1].result.ticket)
  assert.equal(args.source,'')
  assert.equal(args.instruction,'')
  assert.doesNotMatch(JSON.stringify(args), /cards\/|worldbooks\/|materials\/|湖畔守灯人|龙居于湖底|渡口雾散/)
  assert.equal(calls.some(call => call.method === 'submitMobileResourceEdit'),false)
  assert.equal(server.cards.size,1)
  assert.deepEqual(ctx.errors,[])
  assert.deepEqual(ctx.unexpected(),[])
})

test('手机剧本导入确认后写入，丢响应只查询原身份', async t => {
  const kind = 'resource.scriptChange'
  const ctx = await mount(t, { tabMeta:{ cardPath:'cards/lin.json' }, loseKinds:new Set([kind]) })
  const { page, server, confirmDialog, confirmButton, submits, queries } = ctx
  const panel = page.locator('.dsh-tavern-script-hero')
  await panel.locator('summary').click()
  const file = { name:'夜巡.md', mimeType:'text/markdown', buffer:Buffer.from('第一幕：渡口。') }
  await panel.locator('input[type=file]').setInputFiles(file)
  await confirmDialog.getByRole('button',{name:'取消',exact:true}).click()
  assert.equal(submits(kind).length,0)
  await panel.locator('input[type=file]').setInputFiles(file)
  await confirmButton().click()
  await ctx.waitForSubmit(kind)
  assert.equal(server.scriptBindings.get('cards/lin.json').path,'materials/夜巡.md')
  await panel.getByRole('button',{name:'查询上次剧本操作'}).click()
  await ctx.waitForQueries()
  await panel.getByText('夜巡.md · 1 块 · 6 字',{exact:false}).waitFor()
  assert.equal(submits(kind).length,1)
  assert.equal(queries()[0].args.requestId,submits(kind)[0].args.request.requestId)
  assert.deepEqual(ctx.errors,[])
  assert.deepEqual(ctx.unexpected(),[])
})

test('手机静态卡包先预览，取消不写；丢响应后重选只查原请求', async t => {
  const kind='resource.cardArchiveImport'
  const ctx=await mount(t,{loseKinds:new Set([kind])})
  const {page,server,submits,queries,confirmDialog,confirmButton}=ctx
  const raw={spec:'chara_card_v3',spec_version:'3.0',data:{name:'卡包守灯人',first_mes:'开场。'}}
  const buffer=Buffer.from(writeZipEntries([
    {path:'dsh.json',content:'{"format":"dshcard","formatVersion":1}'},
    {path:'card.json',content:JSON.stringify(raw)}
  ]))
  const choose=()=>page.locator('input[type=file][accept*=".dshcard"]').setInputFiles({name:'package.dshcard',mimeType:'application/zip',buffer})
  await choose()
  assert.match(await confirmDialog.innerText(),/卡包守灯人/)
  await confirmDialog.getByRole('button',{name:'取消',exact:true}).click()
  await page.getByText('已取消导入',{exact:true}).waitFor()
  assert.equal(submits(kind).length,0)
  await choose()
  await confirmButton().click()
  await ctx.waitForSubmit(kind)
  assert.equal(server.cards.get('cards/package.json').name,'卡包守灯人')
  await page.getByText(/1 张失败/).waitFor()
  await choose()
  await confirmButton().click()
  await ctx.waitForQueries()
  await page.getByText('卡包守灯人',{exact:true}).first().waitFor()
  assert.equal(submits(kind).length,1)
  assert.equal(queries()[0].args.requestId,submits(kind)[0].args.request.requestId)
  assert.deepEqual(ctx.errors,[])
  assert.deepEqual(ctx.unexpected(),[])
})

test('手机静态卡包导出先说明范围，确认后只导航至固定原生保存路由', async t=>{
 const ctx=await mount(t,{tabMeta:{cardPath:'cards/lin.json'}})
 const {page,calls,confirmDialog,confirmButton}=ctx
 const onExport=()=>page.getByRole('button',{name:'导出静态 .dshcard',exact:true}).click()
 const route='http://tavern.test/__harmony_host__/card-archive-save/12345678-1234-4234-8234-123456789abc'
 const navigations=[]
 let noteNavigation
 const intercepted=new Promise(resolve=>{noteNavigation=resolve})
 await page.route('**/__harmony_host__/**',async request=>{
  navigations.push(request.request().url());noteNavigation();await request.abort()
 })
 await onExport()
 const scope=await confirmDialog.innerText()
 assert.match(scope,/内嵌静态世界书/)
 assert.match(scope,/不包含头像素材、外部世界书、剧本、插件或会话/)
 await confirmDialog.getByRole('button',{name:'取消',exact:true}).click()
 assert.equal(calls.some(call=>call.method==='prepareMobileCardArchiveExport'),false)
 assert.deepEqual(navigations,[])
 await onExport()
 const expectedNavigation=page.waitForRequest(route)
 await confirmButton().click()
 await Promise.all([expectedNavigation,intercepted])
 assert.deepEqual(calls.filter(call=>call.method==='prepareMobileCardArchiveExport').map(({args:{_performance,_traceId,...args}})=>args),[{path:'cards/lin.json'}])
 assert.deepEqual(navigations,[route])
 assert.deepEqual(ctx.errors,[])
 assert.deepEqual(ctx.unexpected(),[])
})

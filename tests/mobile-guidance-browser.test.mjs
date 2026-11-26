import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { chromium } from 'playwright'
import { browserReactScript } from './fixtures/browser-react.mjs'
import { createMobileGuidance } from '../tavern-plugin/lib/domain/mobile-guidance.js'

const clientSource = await readFile(new URL('../tavern-plugin/lib/client.js', import.meta.url), 'utf8')

// A real in-memory mobile-guidance domain behind the HTTP boundary. The browser
// tab sees the same request/receipt/stale rules as the phone host, so recovery
// and target-version checks cannot pass against a mock that always says yes.
function createServer() {
  const files = new Map()
  const clone = value => structuredClone(value)
  const store = {
    async readJson(path) { return files.has(path) ? clone(files.get(path)) : undefined },
    async writeJson(path, doc) { files.set(path, clone(doc)) },
    async updateJson(path, mutate) {
      const next = await mutate(files.has(path) ? clone(files.get(path)) : undefined)
      if (next !== undefined) files.set(path, clone(next))
      return files.has(path) ? clone(files.get(path)) : undefined
    },
    async close() {},
  }
  const chat = { id: 'chat-1', sessionId: 'game', mode: 'story', _storageRevision: 7, cardContextRevision: 1, cardContextSnapshot: 'CARD', messages: [] }
  const chats = {
    forSession: async id => id === chat.sessionId ? clone(chat) : null,
    update: async (id, mutate) => {
      assert.equal(id, chat.id)
      const next = await mutate(clone(chat))
      if (next !== undefined) { Object.assign(chat, next); chat._storageRevision = (chat._storageRevision || 0) + 1 }
      return clone(chat)
    },
  }
  const infer = async request => request.mode === 'questions'
    ? { questions: ['偏好的叙事节奏？'] }
    : request.purpose === 'guide'
      ? { name: '访谈Guide', guides: ['保持慢热节奏', '避免复述设定'] }
      : { name: '访谈偏好', summary: '喜欢慢热推进', injectionText: '慢热且持续推进剧情' }
  const service = createMobileGuidance({ store, chats, infer })
  return { service, chat, files }
}

async function mount(t, options = {}) {
  const server = createServer()
  if (options.script) Object.assign(server.chat, { mode:'script', guides:[{id:'guide-one',text:'旧的剧本指导'}] })
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(9000)
  const errors = [], calls = []
  const loseKinds = options.loseKinds || new Set()
  page.on('pageerror', error => errors.push(error.message))
  await page.route('http://tavern.test/**', async route => {
    const url = new URL(route.request().url())
    if (!url.pathname.startsWith('/api/dsh-tavern/')) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' })
    const method = url.pathname.split('/').at(-1)
    const args = route.request().postDataJSON() || {}
    try {
      let result
      if (method === 'getMobileCapabilities') result = { capabilities: { mode: 'harmonyos-basic' } }
      else if (options.script && method === 'getSession') result = {view:{
        chatId:server.chat.id,mode:'script',card:{name:'测试卡'},guides:server.chat.guides,scriptProgress:{cursor:1,totalChunks:4},
        mobileOpeningState:options.reviewedOpening===true
      }}
      else if (options.reviewedOpening && method === 'getMobileOpeningState') result = {
        openingState:{rows:[{path:['队伍','标记'],value:'"<b>纯文本</b>"',truncated:false}],truncated:false}
      }
      else if (options.script && method === 'getStorageMigration') result = {format:'native'}
      else if (method === 'getMobileGuidance') result = await server.service.read(args)
      else if (method === 'submitMobileGuidance') {
        result = await server.service.commit(args.request)
        if (args.request && loseKinds.has(args.request.kind)) {
          loseKinds.delete(args.request.kind)
          calls.push({ method, args, result })
          return route.abort('failed')
        }
      }
      else if (method === 'queryMobileGuidance') result = await server.service.query(args.requestId)
      else if (method === 'readMobileGuidanceInterview') result = { interview: await server.service.readInterview(args.id) }
      else throw new Error('unexpected RPC ' + method)
      // The real host serializes every RPC as { ok: true, ...result }.
      const body = { ok: true, ...(result ?? {}) }
      calls.push({ method, args, result: body })
      return route.fulfill({ json: body })
    } catch (error) {
      calls.push({ method, args, result: { error: String(error.code || error.message) } })
      return route.fulfill({ json:{ok:false,error:String(error.message || error),errorCode:String(error.code || '')} })
    }
  })
  await page.goto('http://tavern.test/')
  await page.addScriptTag({ content: await browserReactScript() })
  await page.addScriptTag({ content: 'window.__DSH_HARMONY_CAPABILITIES__={mode:"harmonyos-basic"};' })
  await page.addScriptTag({ content: 'window.__ModuleLoader__={load(d){window.client=d.factory(name=>name==="react"?modules.react:{});}};' })
  await page.addScriptTag({ content: clientSource })
  if (options.tab) await page.evaluate(tab => { window.__tab = tab }, options.tab)
  await page.evaluate(() => {
    const tabs = {}, noop = () => () => {}
    const binding = {session:{subscribe:noop,getSnapshot:() => ({running:false,chat:{messages:[]}})}}
    const ctx = {
      inject() { return { dispose() {} } },
      get() {},
      effect(run, label) {
        if (['dsh-tavern: Better Sidebar user profile tab', 'dsh-tavern: guide library', 'dsh-tavern: Better Sidebar status tab'].includes(label)) return run()
        return () => {}
      },
      slots: { inject(_name, run) { return run() }, register() { return () => {} } },
      sessions: { subagentAddress: () => null, refresh: async () => {}, list: { subscribe:noop,getSnapshot: () => ({ current: '', byId: {} }) }, binding: () => binding },
      workspaces: {},
      betterSidebar: { registerTab(spec) { tabs[spec.id] = spec; return () => {} } },
      tavernSessionSignals: { subscribe: noop },
    }
    window.client.apply(ctx)
    const React = modules.react
    const root=modules['react-dom/client'].createRoot(document.querySelector('#root'))
    window.setFixtureTabVisible = visible => root.render(React.createElement(tabs[window.__tab || 'dsh-tavern:user-profile'].component, {
      sessionId:'game',scope:{sessionId:'game'},visible,
    }))
    window.setFixtureTabVisible(true)
  })
  await page.locator(options.tab ? '#root' : 'section[aria-label="长期偏好库"]').waitFor()
  const submits = kind => calls.filter(call => call.method === 'submitMobileGuidance' && call.args.request.kind === kind)
  const queries = () => calls.filter(call => call.method === 'queryMobileGuidance')
  const waitForSubmit = async (kind, count = 1) => {
    const deadline = Date.now() + 6000
    while (Date.now() < deadline) {
      if (submits(kind).length >= count) return
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    throw new Error('submit ' + kind + ' x' + count + ' not observed; calls=' + JSON.stringify(calls.map(call => call.method + ':' + (call.args.request?.kind || ''))))
  }
  const waitForQueries = async (count = 1) => {
    const deadline = Date.now() + 6000
    while (Date.now() < deadline) {
      if (queries().length >= count) return
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    throw new Error('queryMobileGuidance x' + count + ' not observed')
  }
  const describeCalls = () => JSON.stringify(calls.map(call => call.method + ':' + (call.args.request?.kind || call.args.requestId || '')))
  const defaultShown = label => page.waitForFunction(expected => {
    const select = Array.from(document.querySelectorAll('label')).find(node => node.textContent.includes('默认长期偏好'))?.querySelector('select')
    return select && select.selectedOptions[0] && select.selectedOptions[0].textContent === expected
  }, label)
  const dialog = title => page.locator('dialog[aria-label="' + title + '"]')
  const confirmIn = locator => locator.getByRole('button', { name: '确认', exact: true })
  return { page, calls, errors, server, submits, queries, waitForSubmit, waitForQueries, describeCalls, defaultShown, dialog, confirmIn,
    unexpected: () => calls.filter(call => !['getMobileCapabilities', 'getMobileGuidance', 'submitMobileGuidance', 'queryMobileGuidance', 'readMobileGuidanceInterview', 'confirmSessionPatch',
      ...(options.script ? ['getSession','getStorageMigration'] : []),
      ...(options.reviewedOpening ? ['getMobileOpeningState'] : [])].includes(call.method)) }
}

test('手机开局状态只在展开后读取，并以只读文本显示',async t=>{
  const ctx=await mount(t,{tab:'dsh-tavern:status',script:true,reviewedOpening:true})
  const button=ctx.page.getByText('开局状态（只读）',{exact:true})
  await button.waitFor()
  assert.equal(ctx.calls.some(call=>call.method==='getMobileOpeningState'),false)
  await button.click()
  const region=ctx.page.getByRole('region',{name:'已确认的开局变量'})
  await region.getByText('队伍 › 标记',{exact:true}).waitFor()
  assert.equal(await region.locator('dd').textContent(),'"<b>纯文本</b>"')
  assert.equal(await region.locator('dd b').count(),0)
  assert.equal(await region.locator('input,textarea,[contenteditable]').count(),0)
  const calls=()=>ctx.calls.filter(call=>call.method==='getMobileOpeningState')
  assert.equal(calls().length,1)
  assert.equal(calls()[0].args.sessionId,'game')
  await ctx.page.evaluate(()=>window.setFixtureTabVisible(false))
  await region.waitFor({state:'hidden'})
  assert.equal(calls().length,1)
  await ctx.page.evaluate(()=>window.setFixtureTabVisible(true))
  await region.getByText('队伍 › 标记',{exact:true}).waitFor()
  await button.click()
  await region.waitFor({state:'hidden'})
  assert.equal(calls().length,2)
  assert.deepEqual(ctx.errors,[])
  assert.deepEqual(ctx.unexpected(),[])
})

test('手机剧本状态页编辑本局 Guide、响应丢失时核对同一请求且保留进度', async t => {
  const ctx = await mount(t,{tab:'dsh-tavern:status',script:true,loseKinds:new Set(['guide.update'])})
  const {page,server,submits,queries} = ctx
  const button = name => page.getByRole('button',{name,exact:true})
  const draft = page.getByRole('textbox',{name:'编辑 Guide 内容'})
  await button('编辑 Guide').click()
  await draft.fill('尚未提交')
  await button('取消编辑').click()
  assert.equal(submits('guide.update').length,0)
  await button('编辑 Guide').click()
  await draft.fill('新剧本指导：保留雨声。')
  await button('保存 Guide').click()
  await page.getByText(/保存结果待确认/).waitFor()
  assert.equal(await draft.inputValue(),'新剧本指导：保留雨声。')
  assert.equal(queries().length,0)
  await button('核对待确认 Guide').click()
  await page.getByText('上次 Guide 操作已完成。',{exact:true}).waitFor()
  await page.getByText('新剧本指导：保留雨声。',{exact:true}).waitFor()
  assert.equal(submits('guide.update').length,1)
  assert.equal(queries()[0].args.requestId,submits('guide.update')[0].args.request.requestId)
  await page.getByText('下一轮从第 2 / 4 块继续。',{exact:true}).waitFor()
  await button('编辑 Guide').click()
  await draft.fill('不要覆盖其他页面')
  await server.service.commit({requestId:'external-guide-write',kind:'guide.update',
    target:{scope:'conversation',sessionId:'game',chatId:server.chat.id,version:server.chat._storageRevision},
    payload:{id:'guide-one',expectedText:'新剧本指导：保留雨声。',text:'别处保存的文本'}})
  await button('保存 Guide').click()
  await page.getByText('Guide 已变化，请核对最新内容后重试。',{exact:false}).waitFor()
  assert.equal(await draft.inputValue(),'不要覆盖其他页面')
  await page.getByText('别处保存的文本',{exact:true}).waitFor()
  assert.equal(await button('保存 Guide').isDisabled(),true)
  await button('按最新原文继续编辑').click()
  assert.equal(await draft.inputValue(),'不要覆盖其他页面')
  await button('保存 Guide').click()
  await page.getByText('不要覆盖其他页面',{exact:true}).waitFor()
  assert.deepEqual(ctx.unexpected(),[])
  assert.deepEqual(ctx.errors,[])
})

async function createConfirmedProfile(context, name, content) {
  await context.page.getByRole('button', { name: '新建', exact: true }).click()
  await context.dialog('新长期偏好名称').locator('input').fill(name)
  await context.confirmIn(context.dialog('新长期偏好名称')).click()
  await context.page.getByText('已新建，请填写内容后保存。').waitFor()
  await context.page.locator('section[aria-label="编辑长期偏好"] textarea').fill(content)
  await context.page.getByRole('button', { name: '保存', exact: true }).click()
  await context.confirmIn(context.dialog('确认操作')).click()
  await context.page.getByText('已保存', { exact: true }).waitFor()
}

test('手机长期偏好页：新建、直接编辑、默认选择与本局快照走持久请求协议', async t => {
  const context = await mount(t)
  const { page, errors, submits, dialog, confirmIn } = context

  await t.test('初始读取展示库与本局区域，默认为不启用', async () => {
    assert.equal(await page.locator('section[aria-label="本局长期偏好"]').count(), 1)
    assert.equal(await page.getByLabel('默认长期偏好').inputValue(), '')
    assert.equal(submits('profile.manage').length, 0)
  })

  await t.test('新建后直接编辑保存，仅经用户确认提交', async () => {
    await createConfirmedProfile(context, '手机慢热偏好', '慢热推进，不要跳跃时间')
    const created = submits('profile.manage').at(-1)
    assert.equal(created.args.request.payload.action, 'create')
    assert.equal(created.args.request.payload.name, '手机慢热偏好')
    const saved = submits('profile.save').at(-1)
    assert.equal(saved.args.request.payload.profileId, created.result.result.userProfile.profileId)
    assert.equal(saved.args.request.payload.content, '慢热推进，不要跳跃时间')
  })

  await t.test('默认选择只影响新局，本局启停走会话快照', async () => {
    await page.getByLabel('默认长期偏好').selectOption({ label: '手机慢热偏好' })
    await context.defaultShown('手机慢热偏好')
    await context.waitForSubmit('profile.default')
    const def = submits('profile.default').at(-1)
    assert.equal(def.args.request.payload.enabled, true)
    await page.locator('section[aria-label="本局长期偏好"] select').selectOption({ label: '手机慢热偏好' })
    await context.waitForSubmit('preference.snapshot')
    const snapshot = submits('preference.snapshot').at(-1)
    assert.equal(snapshot.args.request.target.scope, 'conversation')
    assert.equal(snapshot.args.request.target.version, 7)
    assert.equal(snapshot.args.request.payload.action, 'select')
    await page.getByText('查看本局内容').click()
    await page.getByText('慢热推进，不要跳跃时间').waitFor()
  })

  await t.test('全局修改后本局保留旧快照，需显式更新', async () => {
    await page.getByRole('button', { name: '直接编辑当前偏好' }).click()
    await page.locator('section[aria-label="编辑长期偏好"] textarea').fill('全局后来修改')
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await confirmIn(dialog('确认操作')).click()
    await page.getByRole('button', { name: '更新本局偏好快照' }).waitFor()
    await page.getByRole('button', { name: '更新本局偏好快照' }).click()
    await context.waitForSubmit('preference.snapshot', 2)
    const refreshed = submits('preference.snapshot').at(-1)
    assert.equal(refreshed.args.request.payload.action, 'select')
    assert.ok(refreshed.args.request.payload.profilesVersion >= 2)
    assert.match(refreshed.result.result.currentConversation.content, /全局后来修改/)
  })

  const all = calls => calls.filter(call => call.method === 'submitMobileGuidance')
  assert.deepEqual(errors, [])
  assert.deepEqual(context.unexpected(), [])
  assert.equal(new Set(all(context.calls).map(call => call.args.request.requestId)).size, all(context.calls).length, '每次提交都是新的稳定身份')
})

test('手机长期偏好访谈：提问、回答、草案与显式确认全部经过服务端事务', async t => {
  const { page, errors, submits, dialog, confirmIn } = await mount(t)

  await page.getByRole('button', { name: '开始访谈' }).click()
  await page.getByRole('button', { name: '生成问题' }).waitFor()
  const interviewId = submits('interview.start').at(-1).result.result.interview.id

  await page.getByRole('button', { name: '生成问题' }).click()
  await page.getByLabel('偏好的叙事节奏？').fill('慢热，重视氛围')
  await page.getByRole('button', { name: '提交回答' }).click()
  await page.getByRole('button', { name: '生成草案' }).waitFor()
  const answered = submits('interview.answer').at(-1)
  assert.equal(answered.args.request.target.id, interviewId)
  assert.equal(answered.args.request.payload.answers.length, 1)

  await page.getByRole('button', { name: '生成草案' }).click()
  await page.getByText('名称：访谈偏好').waitFor()
  await page.getByRole('button', { name: '确认保存' }).click()
  await confirmIn(dialog('确认操作')).click()
  await page.getByText('访谈已保存').waitFor()
  const confirmed = submits('interview.confirm').at(-1)
  assert.equal(confirmed.args.request.payload.confirmation, '确认保存用户画像')
  assert.equal(confirmed.result.result.userProfile.profiles.at(-1).name, '访谈偏好')
  for (const kind of ['interview.start', 'interview.next', 'interview.answer', 'interview.draft', 'interview.confirm']) {
    assert.equal(submits(kind).length, 1, kind + ' 只提交一次')
  }
  assert.deepEqual(errors, [])
})

test('响应丢失后重试查询原请求，不同操作先被拦截再放行', async t => {
  const loseKinds = new Set(['profile.default'])
  const context = await mount(t, { loseKinds })
  const { page, errors, submits, queries, dialog, confirmIn, describeCalls } = context

  await t.test('首次默认选择已提交但响应丢失', async () => {
    await createConfirmedProfile(context, '手机慢热偏好', '慢热推进，不要跳跃时间')
    await page.getByLabel('默认长期偏好').selectOption({ label: '手机慢热偏好' })
    await page.locator('.dsh-card-error').waitFor()
    assert.equal(submits('profile.default').length, 1, describeCalls())
    assert.equal(queries().length, 0)
  })

  await t.test('同一操作重试只查询原身份并完成恢复', async () => {
    await page.getByLabel('默认长期偏好').selectOption({ label: '手机慢热偏好' })
    await context.defaultShown('手机慢热偏好')
    await context.waitForQueries(1)
    assert.equal(submits('profile.default').length, 1, '恢复路径不得再次提交')
    assert.equal(queries().length, 1)
    assert.equal(queries().at(-1).args.requestId, submits('profile.default').at(-1).args.request.requestId)
  })

  await t.test('挂起期间的不同操作先被拦截，不创建第二个身份', async () => {
    loseKinds.add('profile.manage')
    await page.getByRole('button', { name: '新建', exact: true }).click()
    await dialog('新长期偏好名称').locator('input').fill('第二偏好')
    await confirmIn(dialog('新长期偏好名称')).click()
    await page.locator('.dsh-card-error').waitFor()
    assert.equal(submits('profile.manage').length, 2, 'setup create + blocked create')
    await page.getByLabel('默认长期偏好').selectOption('')
    await page.getByText('已查询上次Guide/长期偏好操作').waitFor()
    await context.waitForQueries(2)
    assert.equal(submits('profile.default').length, 1)
    assert.equal(submits('profile.manage').length, 2, 'setup create + blocked create')
    assert.equal(queries().length, 2)
    assert.equal(queries().at(-1).args.requestId, submits('profile.manage').at(-1).args.request.requestId)
  })

  await t.test('核对后重试新建可以继续', async () => {
    await page.getByRole('button', { name: '新建', exact: true }).click()
    await dialog('新长期偏好名称').locator('input').fill('第二偏好副本')
    await confirmIn(dialog('新长期偏好名称')).click()
    await page.getByText('已新建，请填写内容后保存。').waitFor()
    await context.waitForSubmit('profile.manage', 3)
    assert.equal(submits('profile.manage').length, 3)
  })

  assert.deepEqual(errors, [])
})

test('同一类型但不同内容的操作不会拿到上一次的结果', async t => {
  const context = await mount(t, { loseKinds: new Set(['profile.manage']) })
  const { page, errors, submits, queries, dialog, confirmIn } = context

  await page.getByRole('button', { name: '新建', exact: true }).click()
  await dialog('新长期偏好名称').locator('input').fill('第一份偏好')
  await confirmIn(dialog('新长期偏好名称')).click()
  await page.locator('.dsh-card-error').waitFor()
  assert.equal(submits('profile.manage').length, 1)

  await page.getByRole('button', { name: '新建', exact: true }).click()
  await dialog('新长期偏好名称').locator('input').fill('另一份偏好')
  await confirmIn(dialog('新长期偏好名称')).click()
  await page.getByText('已查询上次Guide/长期偏好操作').waitFor()
  assert.equal(submits('profile.manage').length, 1, '同类型不同内容不得重复提交或冒用结果')
  assert.equal(queries().length, 1)

  await page.getByRole('button', { name: '新建', exact: true }).click()
  await dialog('新长期偏好名称').locator('input').fill('另一份偏好')
  await confirmIn(dialog('新长期偏好名称')).click()
  await page.getByText('已新建，请填写内容后保存。').waitFor()
  await context.waitForSubmit('profile.manage', 2)
  const retry = submits('profile.manage').at(-1)
  assert.equal(retry.args.request.payload.name, '另一份偏好')
  assert.equal(retry.args.request.requestId, submits('profile.manage')[0].args.request.requestId === retry.args.request.requestId ? '' : retry.args.request.requestId)
  assert.notEqual(retry.args.request.requestId, submits('profile.manage')[0].args.request.requestId)
  assert.deepEqual(errors, [])
})

test('Guide 库手机页提供受限 AI 访谈并把结果保存为新方案', async t => {
  const { page, errors, submits, dialog, confirmIn } = await mount(t, { tab: 'dsh-tavern:guide-library' })

  await page.getByText('暂无方案').waitFor()
  await page.getByRole('button', { name: '开始访谈' }).click()
  await page.getByRole('button', { name: '生成问题' }).waitFor()
  const start = submits('interview.start').at(-1)
  assert.equal(start.args.request.payload.purpose, 'guide')

  await page.getByRole('button', { name: '生成问题' }).click()
  await page.getByLabel('偏好的叙事节奏？').fill('慢热，重视氛围')
  await page.getByRole('button', { name: '提交回答' }).click()
  await page.getByRole('button', { name: '生成草案' }).waitFor()
  await page.getByRole('button', { name: '生成草案' }).click()
  await page.getByText('名称：访谈Guide').waitFor()
  await page.getByText(/1\. 保持慢热节奏/).waitFor()

  await page.getByRole('button', { name: '确认保存' }).click()
  await confirmIn(dialog('确认操作')).click()
  await page.getByText('已保存到 Guide 库。', { exact: true }).waitFor()
  const confirmed = submits('interview.confirm').at(-1)
  assert.equal(confirmed.result.result.item.guides.length, 2)
  await page.getByRole('heading', { name: '访谈Guide' }).waitFor()
  assert.deepEqual(errors, [])
})

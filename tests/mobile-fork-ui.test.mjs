import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'
import { browserReactScript } from './fixtures/browser-react.mjs'

const source = new URL('../tavern-plugin/src/client/features/mobile-fork.js', import.meta.url)
const namespace = 'dsh-tavern.mobile-fork.v1:'
const methods = ['listMobileForkTargets', 'prepareMobileFork', 'commitMobileFork', 'queryMobileFork', 'recoverMobileFork']
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

async function fixture(t, options = {}) {
 const script = await readFile(source, 'utf8')
 // The component uses the bundle's request-id helper, which has a fallback for pages without crypto.randomUUID.
 const main = await readFile(new URL('../tavern-plugin/src/client/main.js', import.meta.url), 'utf8')
const helperStart = main.indexOf('function tavernRequestId() {')
const requestIdHelper = main.slice(helperStart, main.indexOf('}', main.indexOf('\n', main.indexOf('.toString(16); });', helperStart))) + 1)
 assert.ok(helperStart >= 0 && /^function tavernRequestId\(\) \{/.test(requestIdHelper))
 const calls = [], prepared = [], ledger = new Map(), holds = new Map()
 const behavior = { commit: 'completed', loseReply: false, loseRequest: false, query: undefined, recover: 'completed', previewError: false, badReadOnly: false }
 const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) })
 t.after(() => browser.close())
 const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
 await page.exposeFunction('forkRpc', async (method, args) => {
  assert.ok(methods.includes(method), 'unexpected RPC: ' + method)
  calls.push({ method, args: structuredClone(args) })
  let result
  if (method === 'listMobileForkTargets') result = { turns: [{ turn: 2, messageCount: 4 }, { turn: 4 }], requiresInheritedHistoryReadOnly: !behavior.badReadOnly }
  if (method === 'prepareMobileFork') {
   if (behavior.previewError) throw Error(behavior.previewError === true ? 'MOBILE_FORK_BUSY' : behavior.previewError)
   result = { ticket: randomUUID(), target: { sessionId: args.sessionId, turn: args.turn }, summary: { turn: args.turn, messageCount: args.turn * 2, title: '原局 <img src=x> 故事正文不落盘', requiresInheritedHistoryReadOnly: !behavior.badReadOnly, ...options.scriptSummary } }
   prepared.push(structuredClone(result))
  }
  if (method === 'commitMobileFork') {
   if (behavior.loseRequest) throw Error('connection lost before delivery')
   const record = { requestId: args.request.requestId, phase: behavior.commit, errorCode: behavior.commit === 'failed' ? 'MOBILE_FORK_STALE' : null, ...(behavior.commit === 'completed' ? { chatId: 'new-chat', sessionId: 'new-session' } : {}) }
   ledger.set(args.request.requestId, record)
   result = { fork: record }
  }
  if (method === 'queryMobileFork') result = behavior.query === undefined ? { fork: ledger.get(args.requestId) || null } : behavior.query
  if (method === 'recoverMobileFork') {
   const record = ledger.get(args.requestId)
   if (record) ledger.set(args.requestId, { ...record, phase: behavior.recover, errorCode: null, ...(behavior.recover === 'completed' ? { chatId: 'new-chat', sessionId: 'new-session' } : {}) })
   result = { fork: ledger.get(args.requestId) || null }
  }
  const held = holds.get(method)
  if (held && held.sessionId === args.sessionId) { holds.delete(method); held.enter(); await held.gate }
  if (method === 'commitMobileFork' && behavior.loseReply) throw Error('response lost')
  return structuredClone(result)
 })
 await page.route('http://127.0.0.1:16421/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<textarea aria-label="输入草稿">保留草稿，不发送</textarea><div id="root"></div>' }))
 await page.goto('http://127.0.0.1:16421/')
 await page.addScriptTag({ content: await browserReactScript() })
 await page.addScriptTag({ content: requestIdHelper + '\n' + script })
 await page.evaluate(({ namespace, defaultStorage, noCallback }) => {
  localStorage.setItem('model-secret', 'UNRELATED_SECRET_DO_NOT_READ')
  window.storageReads = []; window.storageWrites = []; window.created = []; window.beforeCommit = []; window.rpcSettled = []
  window.failWrite = false; window.failRead = false
  window.outboxStorage = {
   get length() { throw Error('must not enumerate localStorage') },
   key() { throw Error('must not enumerate localStorage') },
   getItem(key) {
    window.storageReads.push(key)
    if (!key.startsWith(namespace)) throw Error('must not read other namespaces')
    if (window.failRead) throw Error('storage denied')
    return localStorage.getItem(key)
   },
   setItem(key, value) {
    if (!key.startsWith(namespace)) throw Error('must not write other namespaces')
    if (window.failWrite) throw Error('quota exceeded')
    window.storageWrites.push({ key, value })
    localStorage.setItem(key, value)
   },
   removeItem() { throw Error('durable request identities must remain queryable') },
  }
  window.require = name => { if (!Object.hasOwn(modules, name)) throw Error('unexpected module: ' + name); return modules[name] };
  window.MobileFork = createMobileForkComponent(modules.react, (method, args) => {
   if (method === 'commitMobileFork') window.beforeCommit.push({ args, saved: localStorage.getItem(namespace + encodeURIComponent(args.sessionId)) })
   return window.forkRpc(method, args).finally(() => window.rpcSettled.push({ method, sessionId: args.sessionId }))
  }, defaultStorage ? undefined : window.outboxStorage)
  window.root = modules['react-dom/client'].createRoot(document.querySelector('#root'))
  window.mountFork = (sessionId = 'source', extra = {}) => root.render(modules.react.createElement(MobileFork, { sessionId, ...(!noCallback ? { onCreated: result => created.push(result) } : {}), ...extra }))
  window.mountFork()
 }, { namespace, defaultStorage: !!options.defaultStorage, noCallback: !!options.noCallback })
 await page.getByRole('region', { name: '手机剧情分支', exact: true }).waitFor()
 return {
  page, calls, behavior, ledger, prepared,
  async preview(turn = 2) {
   await page.getByRole('button', { name: '选择分支轮次', exact: true }).click()
   await page.getByLabel('分支轮次', { exact: true }).selectOption(String(turn))
   await page.getByRole('button', { name: '预览分支', exact: true }).click()
   await page.getByRole('region', { name: '分支预览', exact: true }).waitFor()
  },
  async remount(sessionId = 'source') {
   await page.evaluate(() => root.render(null))
   await page.waitForFunction(() => document.querySelector('#root').childElementCount === 0)
   await page.evaluate(sessionId => mountFork(sessionId), sessionId)
   await page.getByRole('region', { name: '手机剧情分支', exact: true }).waitFor()
  },
  hold(method, sessionId = 'source') {
   let enter, release
   const entered = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
   holds.set(method, { sessionId, enter, gate }); return { entered, release }
  },
 }
}

test('手机分支先选轮次预览，确认前不提交；先持久化身份和票据，完成不切局不发送', async t => {
 const f = await fixture(t), { page, calls } = f
 assert.deepEqual(calls, [], 'mounting must not start a story or even an RPC')
 await f.preview(4)
 assert.deepEqual(calls.map(row => row.method), methods.slice(0, 2))
 assert.deepEqual(calls[1].args, { sessionId: 'source', turn: 4 })
 const preview = page.getByRole('region', { name: '分支预览', exact: true })
 for (const text of ['分支前历史只读', '不改原局', '不自动请求']) assert.ok((await preview.innerText()).includes(text))
 assert.ok((await preview.innerText()).includes('第4轮'))
 assert.ok((await preview.innerText()).includes('8条消息'))
 assert.equal(await page.locator('img').count(), 0)
 await page.getByRole('button', { name: '确认创建分支', exact: true }).click()
 await page.getByText('到会话库打开新局', { exact: true }).waitFor()
 const request = calls.find(row => row.method === 'commitMobileFork').args.request
 assert.match(request.requestId, uuid)
 assert.deepEqual(Object.keys(request).sort(), ['requestId', 'sessionId', 'ticket'])
 assert.equal(request.ticket, f.prepared[0].ticket)
 assert.deepEqual(calls[2].args, { sessionId: 'source', request })
 const before = await page.evaluate(() => beforeCommit)
 assert.deepEqual(JSON.parse(before[0].saved), [request], 'durable before commit, with no title/body/target or secret')
 assert.ok(!(await page.evaluate(() => JSON.stringify(storageWrites))).includes('故事正文'))
 assert.equal(await page.evaluate(() => created.length), 1)
 assert.equal(await page.getByLabel('输入草稿').inputValue(), '保留草稿，不发送')
 assert.ok((await page.evaluate(() => storageReads)).every(key => key === 'dsh-tavern.mobile-fork.v1:source'))
 assert.ok(calls.every(row => methods.includes(row.method)))
})

test('响应丢失与组件重建只核对原 UUID；默认 localStorage、无回调也不切局，完成身份永久保留', async t => {
 const f = await fixture(t, { defaultStorage: true, noCallback: true }), { page, calls, behavior } = f
 await f.preview(); behavior.loseReply = true
 await page.getByRole('button', { name: '确认创建分支', exact: true }).click()
 await page.getByRole('alert').waitFor()
 const request = calls.find(row => row.method === 'commitMobileFork').args.request
 assert.equal(calls.length, 3, 'lost response must not automatically query, recover or resubmit')
 await f.remount()
 assert.equal(calls.length, 3)
 await page.getByRole('button', { name: '核对原请求', exact: true }).click()
 await page.getByText('到会话库打开新局', { exact: true }).waitFor()
 assert.equal(calls.at(-1).method, 'queryMobileFork')
 assert.deepEqual(calls.at(-1).args, { sessionId: 'source', requestId: request.requestId })
 assert.equal(await page.evaluate(() => created.length), 0)
 await f.remount()
 await page.getByRole('button', { name: '核对原请求', exact: true }).click()
 await page.getByText('到会话库打开新局', { exact: true }).waitFor()
 assert.equal(calls.filter(row => row.method === 'commitMobileFork').length, 1)
 assert.equal(calls.filter(row => row.method === 'recoverMobileFork').length, 0)
 assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), namespace + 'source'), [request])
 assert.equal(await page.getByLabel('输入草稿').inputValue(), '保留草稿，不发送')
})

test('未送达的原请求 query/recover 都为 null 时仍保留身份，禁止新提交或自动重发', async t => {
 const f = await fixture(t), { page, calls, behavior } = f
 await f.preview(); behavior.loseRequest = true
 await page.getByRole('button', { name: '确认创建分支', exact: true }).click()
 await page.getByRole('alert').waitFor()
 const id = calls.at(-1).args.request.requestId
 behavior.query = null
 await page.getByRole('button', { name: '核对原请求', exact: true }).click()
 await page.getByRole('status').filter({ hasText: '尚无服务端记录' }).waitFor()
 assert.equal(await page.getByRole('button', { name: '选择分支轮次', exact: true }).isDisabled(), true)
 assert.equal(await page.getByRole('button', { name: '确认创建分支', exact: true }).count(), 0)
 assert.equal(calls.filter(row => row.method === 'recoverMobileFork').length, 0)
 await page.getByRole('button', { name: '显式恢复原请求', exact: true }).click()
 await page.getByRole('status').filter({ hasText: '尚无服务端记录' }).waitFor()
 assert.deepEqual(calls.slice(-2).map(row => row.args), [{ sessionId: 'source', requestId: id }, { sessionId: 'source', requestId: id }])
 assert.equal(calls.filter(row => row.method === 'commitMobileFork').length, 1)
 await f.remount()
 assert.equal(await page.locator('[data-fork-request]').getAttribute('data-fork-request'), id)
})

test('发布中断仅显式恢复原请求，不重复 commit；失败后必须重新预览新票据和新身份', async t => {
 const f = await fixture(t), { page, calls, behavior } = f
 await f.preview(); behavior.commit = 'publishing'
 await page.getByRole('button', { name: '确认创建分支', exact: true }).click()
 await page.getByRole('status').filter({ hasText: '原请求待确认' }).waitFor()
 await page.getByRole('button', { name: '核对原请求', exact: true }).click()
 await page.getByRole('status').filter({ hasText: '原请求待确认' }).waitFor()
 assert.equal(calls.filter(row => row.method === 'recoverMobileFork').length, 0)
 await page.getByRole('button', { name: '显式恢复原请求', exact: true }).click()
 await page.getByText('到会话库打开新局', { exact: true }).waitFor()
 assert.equal(calls.filter(row => row.method === 'commitMobileFork').length, 1)
 assert.equal(calls.filter(row => row.method === 'recoverMobileFork').length, 1)
 behavior.commit = 'failed'
 await f.preview(4)
 await page.getByRole('button', { name: '确认创建分支', exact: true }).click()
 await page.getByRole('alert').filter({ hasText: 'MOBILE_FORK_STALE' }).waitFor()
 assert.equal(await page.getByRole('button', { name: '确认创建分支', exact: true }).count(), 0)
 behavior.commit = 'completed'
 await f.preview(4)
 await page.getByRole('button', { name: '确认创建分支', exact: true }).click()
 await page.getByText('到会话库打开新局', { exact: true }).waitFor()
 const requests = calls.filter(row => row.method === 'commitMobileFork').map(row => row.args.request)
 assert.equal(new Set(requests.map(row => row.requestId)).size, 3)
 assert.equal(new Set(requests.map(row => row.ticket)).size, 3)
 assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), namespace + 'source'), requests)
 assert.equal(await page.locator('[data-fork-request]').count(), 3)
 await page.locator('[data-fork-request="' + requests[1].requestId + '"]').getByRole('button', { name: '核对原请求', exact: true }).click()
 await page.getByRole('alert').filter({ hasText: 'MOBILE_FORK_STALE' }).waitFor()
 assert.equal(calls.at(-1).args.requestId, requests[1].requestId)
})

test('更换轮次立即撤销旧预览，预览失败不复用旧 ticket，不接受缺少只读保证的预览', async t => {
 const f = await fixture(t), { page, calls, behavior } = f
 await f.preview()
 await page.getByLabel('分支轮次', { exact: true }).selectOption('4')
 assert.equal(await page.getByRole('region', { name: '分支预览', exact: true }).count(), 0)
 behavior.previewError = true
 await page.getByRole('button', { name: '预览分支', exact: true }).click()
 await page.getByRole('alert').waitFor()
 behavior.previewError = false; behavior.badReadOnly = true
 await page.getByRole('button', { name: '预览分支', exact: true }).click()
 await page.getByRole('alert').filter({ hasText: 'MOBILE_FORK_PREVIEW' }).waitFor()
 assert.equal(await page.getByRole('button', { name: '确认创建分支', exact: true }).count(), 0)
 assert.equal(calls.filter(row => row.method === 'commitMobileFork').length, 0)
 assert.deepEqual(await page.evaluate(() => storageWrites), [])
})

test('outbox 写入失败或记录损坏时 fail closed，不提交、不遍历或读取其他 localStorage', async t => {
 const f = await fixture(t), { page, calls } = f
 await f.preview()
 await page.evaluate(() => { window.failWrite = true })
 await page.getByRole('button', { name: '确认创建分支', exact: true }).click()
 await page.getByRole('alert').waitFor()
 assert.equal(calls.filter(row => row.method === 'commitMobileFork').length, 0)
 await page.evaluate(key => { window.failWrite = false; localStorage.setItem(key, '{broken') }, namespace + 'source')
 await page.getByRole('button', { name: '确认创建分支', exact: true }).click()
 await page.getByRole('alert').waitFor()
 assert.equal(calls.filter(row => row.method === 'commitMobileFork').length, 0)
 await f.remount()
 assert.equal(await page.evaluate(key => localStorage.getItem(key), namespace + 'source'), '{broken')
 assert.equal(await page.evaluate(() => storageWrites.length), 0)
 assert.ok((await page.evaluate(() => storageReads)).every(key => key === namespace + 'source'))
 assert.equal(await page.evaluate(() => localStorage.getItem('model-secret')), 'UNRELATED_SECRET_DO_NOT_READ')
})

test('双击确认只有一个持久 UUID 和一次 commit', async t => {
 const f = await fixture(t), { page, calls } = f
 await f.preview()
 const held = f.hold('commitMobileFork')
 await page.evaluate(() => {
  const button = [...document.querySelectorAll('button')].find(node => node.textContent === '确认创建分支')
  button.click(); button.click()
 })
 await held.entered
 assert.equal(calls.filter(row => row.method === 'commitMobileFork').length, 1)
 assert.equal(await page.evaluate(() => beforeCommit.length), 1)
 held.release()
 await page.getByText('到会话库打开新局', { exact: true }).waitFor()
 assert.equal(await page.evaluate(() => created.length), 1)
})

test('迟到预览不能污染后切换会话，A→B→A 也不接受旧预览', async t => {
 const f = await fixture(t), { page, calls } = f
 await page.getByRole('button', { name: '选择分支轮次', exact: true }).click()
 await page.getByLabel('分支轮次', { exact: true }).waitFor()
 const held = f.hold('prepareMobileFork')
 await page.getByRole('button', { name: '预览分支', exact: true }).click()
 await held.entered
 await page.evaluate(() => mountFork('second'))
 await page.getByRole('button', { name: '选择分支轮次', exact: true }).waitFor()
 await f.preview(4)
 assert.equal(calls.at(-1).args.sessionId, 'second')
 await page.evaluate(() => mountFork('source'))
 await page.waitForFunction(() => !document.querySelector('[aria-label="分支预览"]'))
 held.release()
 await page.waitForFunction(() => rpcSettled.some(row => row.method === 'prepareMobileFork' && row.sessionId === 'source'))
 assert.equal(await page.getByRole('region', { name: '分支预览', exact: true }).count(), 0)
 assert.equal(await page.getByRole('button', { name: '确认创建分支', exact: true }).count(), 0)
 assert.equal(calls.filter(row => row.method === 'commitMobileFork').length, 0)
})

test('迟到成功 commit 不影响新会话/通知；切回原会话仍能查原持久身份', async t => {
 const f = await fixture(t), { page, calls } = f
 await f.preview()
 const held = f.hold('commitMobileFork')
 await page.getByRole('button', { name: '确认创建分支', exact: true }).click()
 await held.entered
 const request = calls.at(-1).args.request
 await page.evaluate(() => mountFork('second'))
 await page.waitForFunction(() => !document.querySelector('[data-fork-request]'))
 held.release()
 await page.waitForFunction(() => rpcSettled.some(row => row.method === 'commitMobileFork' && row.sessionId === 'source'))
 assert.equal(await page.getByText('到会话库打开新局', { exact: true }).count(), 0)
 assert.equal(await page.evaluate(() => created.length), 0)
 await page.evaluate(() => mountFork('source'))
 await page.getByRole('button', { name: '核对原请求', exact: true }).click()
 await page.getByText('到会话库打开新局', { exact: true }).waitFor()
 assert.equal(calls.at(-1).args.requestId, request.requestId)
 assert.equal(await page.evaluate(() => created.length), 1)
 assert.equal(calls.filter(row => row.method === 'commitMobileFork').length, 1)
 assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), namespace + 'source'), [request])
})

test('query/recover 的迟到结果不泄漏到新会话，未知/错配回执不冒充完成', async t => {
 for (const method of ['queryMobileFork', 'recoverMobileFork']) await t.test(method, async t => {
  const f = await fixture(t), { page, calls, behavior } = f
  await f.preview(); behavior.commit = 'publishing'
  await page.getByRole('button', { name: '确认创建分支', exact: true }).click()
  await page.getByRole('status').filter({ hasText: '原请求待确认' }).waitFor()
  const request = calls.at(-1).args.request
  behavior.query = { fork: { requestId: 'wrong-request', phase: 'completed', errorCode: null } }
  await page.getByRole('button', { name: '核对原请求', exact: true }).click()
  await page.getByRole('alert').filter({ hasText: 'MOBILE_FORK_RESPONSE' }).waitFor()
  assert.equal(await page.evaluate(() => created.length), 0)
  behavior.query = undefined
  const settledBefore = await page.evaluate(method => rpcSettled.filter(row => row.method === method).length, method)
  const held = f.hold(method)
  await page.getByRole('button', { name: method === 'queryMobileFork' ? '核对原请求' : '显式恢复原请求', exact: true }).click()
  await held.entered
  await page.evaluate(() => mountFork('second'))
  await page.waitForFunction(() => !document.querySelector('[data-fork-request]'))
  held.release()
  await page.waitForFunction(({ method, count }) => rpcSettled.filter(row => row.method === method).length > count, { method, count: settledBefore })
  assert.equal(await page.getByText('到会话库打开新局', { exact: true }).count(), 0)
  assert.equal(await page.evaluate(() => created.length), 0)
  assert.equal(await page.getByRole('alert').count(), 0)
  await page.evaluate(() => mountFork('source'))
  await page.locator('[data-fork-request="' + request.requestId + '"]').waitFor()
  assert.equal(calls.filter(row => row.method === 'commitMobileFork').length, 1)
 })
})

test('存储访问恢复后重新读取原 outbox，不丢失先前身份；通知失败不重提交也不重复通知', async t => {
 const f = await fixture(t), { page, calls, behavior } = f
 await f.preview(); behavior.loseReply = true
 await page.getByRole('button', { name: '确认创建分支', exact: true }).click()
 await page.getByRole('alert').waitFor()
 const request = calls.at(-1).args.request
 await page.evaluate(() => { window.failRead = true })
 await f.remount()
 await page.getByRole('alert').filter({ hasText: '存储不可用或记录损坏' }).waitFor()
 assert.equal(calls.length, 3)
 await page.evaluate(() => { window.failRead = false })
 await page.getByRole('button', { name: '读取持久请求', exact: true }).click()
 await page.locator('[data-fork-request="' + request.requestId + '"]').waitFor()
 await page.evaluate(() => root.render(modules.react.createElement(MobileFork, { sessionId: 'source', onCreated: fork => { created.push(fork); throw Error('notification failure') } })))
 await page.getByRole('button', { name: '核对原请求', exact: true }).click()
 await page.getByRole('alert').filter({ hasText: '完成通知失败' }).waitFor()
 await page.getByText('到会话库打开新局', { exact: true }).waitFor()
 await page.getByRole('button', { name: '核对原请求', exact: true }).click()
 await page.getByText('到会话库打开新局', { exact: true }).waitFor()
 assert.equal(await page.evaluate(() => created.length), 1)
 assert.equal(calls.filter(row => row.method === 'commitMobileFork').length, 1)
 assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), namespace + 'source'), [request])
})

test('outbox 拒绝额外正文/其他会话记录，读写均限当前 session key，不静默覆盖损坏身份', async t => {
 const f = await fixture(t), { page, calls } = f
 for (const bad of [
  { requestId: randomUUID(), sessionId: 'source', ticket: randomUUID(), body: 'MUST_NOT_RENDER_OR_OVERWRITE' },
  { requestId: randomUUID(), sessionId: 'other', ticket: randomUUID() },
 ]) {
  const encoded = JSON.stringify([bad])
  await page.evaluate(({ key, encoded }) => localStorage.setItem(key, encoded), { key: namespace + 'source', encoded })
  await f.remount()
  await page.getByRole('alert').filter({ hasText: '存储不可用或记录损坏' }).waitFor()
  assert.equal(await page.locator('[data-fork-request]').count(), 0)
  assert.equal(await page.evaluate(key => localStorage.getItem(key), namespace + 'source'), encoded)
 }
 assert.deepEqual(calls, [])
 assert.equal(await page.evaluate(() => storageWrites.length), 0)
 assert.ok((await page.evaluate(() => storageReads)).every(key => key === namespace + 'source'))
 assert.equal(await page.getByText('MUST_NOT_RENDER_OR_OVERWRITE', { exact: true }).count(), 0)
})

test('剧本分支预览明确续读位置或已结束，未确认不提交', async t => {
 for(const [cursor,expected] of [[2,'分支将从剧本第 3 / 4 块继续'],[4,'分支中的剧本已结束']]) {
  const f=await fixture(t,{scriptSummary:{scriptCursor:cursor,scriptTotal:4}})
  await f.preview(4)
  await f.page.getByText(expected,{exact:true}).waitFor()
  assert.deepEqual(f.calls.map(row=>row.method),['listMobileForkTargets','prepareMobileFork'])
 }
})

test('缺少历史快照时提示改选轮次，不显示确认或创建请求', async t => {
 const f=await fixture(t)
 f.behavior.previewError='MOBILE_FORK_HISTORY_STATE'
 await f.page.getByRole('button',{name:'选择分支轮次',exact:true}).click()
 await f.page.getByLabel('分支轮次',{exact:true}).selectOption('2')
 await f.page.getByRole('button',{name:'预览分支',exact:true}).click()
 await f.page.getByText(/请选择其他已完成轮次/).waitFor()
 assert.equal(await f.page.getByRole('button',{name:'确认创建分支',exact:true}).count(),0)
 assert.equal(f.calls.some(row=>row.method==='commitMobileFork'),false)
 assert.equal(await f.page.evaluate(()=>window.storageWrites.length),0)
})

test('消息入口点开即预览所点回复并带上其身份：显示源对话名、轮次和继承数，确认前不建请求也不打开', async t => {
 const f =await fixture(t),{page,calls}=f
 await page.evaluate(()=>mountFork('source',{request:{turn:4,messageId:'msg-4'}}))
 await page.getByRole('region',{name:'分支预览',exact:true}).waitFor()
 assert.deepEqual(calls,[{method:'prepareMobileFork',args:{sessionId:'source',turn:4,messageId:'msg-4'}}])
 const panel=page.getByRole('region',{name:'手机剧情分支',exact:true}),text=await panel.innerText()
 for(const expected of ['从这一轮创建分支','第4轮','8条消息','原局 <img src=x> 故事正文不落盘','仍留在原局'])assert.ok(text.includes(expected),expected)
 assert.equal(await page.locator('img').count(),0)
 assert.equal(await page.getByLabel('分支轮次',{exact:true}).count(),0,'the tapped round is previewed directly')
 assert.equal(await page.getByRole('button',{name:'打开新对话',exact:true}).count(),0)
 assert.equal(await page.evaluate(()=>storageWrites.length),0)
 assert.equal(calls.some(row=>row.method==='commitMobileFork'),false)
 assert.equal(await page.getByLabel('输入草稿').inputValue(),'保留草稿，不发送')
})

test('所点回复已不是该轮当前回复时明确拒绝且不改到别的轮次；改用轮次选择后只按轮次预览', async t => {
 const f=await fixture(t),{page,calls,behavior}=f
 behavior.previewError='MOBILE_FORK_REPLY'
 await page.evaluate(()=>mountFork('source',{request:{turn:4,messageId:'old-4'}}))
 await page.getByRole('alert').filter({hasText:'没有改到其他轮次'}).waitFor()
 assert.equal(await page.getByRole('button',{name:'确认创建分支',exact:true}).count(),0)
 assert.equal(await page.evaluate(()=>storageWrites.length),0)
 behavior.previewError=false
 await page.getByRole('button',{name:'选择其他轮次',exact:true}).click()
 await page.getByLabel('分支轮次',{exact:true}).waitFor()
 assert.deepEqual(calls.at(-1).args,{sessionId:'source'})
 assert.equal(await page.getByLabel('分支轮次',{exact:true}).inputValue(),'4','the tapped round stays selected while it is still available')
 await page.getByRole('button',{name:'预览分支',exact:true}).click()
 await page.getByRole('region',{name:'分支预览',exact:true}).waitFor()
 assert.deepEqual(calls.at(-1).args,{sessionId:'source',turn:4})
 assert.deepEqual(calls.map(row=>row.method),['prepareMobileFork','listMobileForkTargets','prepareMobileFork'])
})

test('只有完成回执才提供「打开新对话」：打开由用户点击、不重新创建，连点只开一次，打开失败只重试打开', async t => {
 const f=await fixture(t),{page,calls,behavior}=f
 await page.evaluate(()=>{
  window.opens=[];window.openFails=false;window.releaseOpen=null
  mountFork('source',{request:{turn:2,messageId:'m-2'},onOpen:async fork=>{
   opens.push(fork)
   if(window.holdOpen)await new Promise(resolve=>{window.releaseOpen=resolve})
   if(window.openFails)throw Error('DSH Session 列表同步超时，请刷新页面后重试：session-mobile-fork-secret')
  }})
 })
 await page.getByRole('region',{name:'分支预览',exact:true}).waitFor()
 behavior.commit='publishing'
 await page.getByRole('button',{name:'确认创建分支',exact:true}).click()
 await page.getByRole('status').filter({hasText:'原请求待确认'}).waitFor()
 assert.equal(await page.getByRole('button',{name:'打开新对话',exact:true}).count(),0,'an unfinished request never offers opening')
 assert.deepEqual(await page.evaluate(()=>opens),[])
 await page.getByRole('button',{name:'显式恢复原请求',exact:true}).click()
 await page.getByRole('button',{name:'打开新对话',exact:true}).waitFor()
 await page.getByText('新对话已创建；仍留在原局。',{exact:true}).waitFor()
 assert.deepEqual(await page.evaluate(()=>opens),[],'a receipt alone opens nothing')
 assert.equal(await page.getByText('到会话库打开新局',{exact:true}).count(),0)
 await page.evaluate(()=>{window.holdOpen=true;window.openFails=true})
 await page.evaluate(()=>{const button=[...document.querySelectorAll('button')].find(node=>node.textContent==='打开新对话');button.click();button.click()})
 await page.waitForFunction(()=>opens.length===1)
 await page.waitForFunction(()=>typeof window.releaseOpen==='function')
 await page.evaluate(()=>{window.holdOpen=false;window.releaseOpen()})
 await page.getByRole('alert').filter({hasText:'没能打开'}).waitFor()
 assert.equal(await page.getByText(/列表同步超时/).count(),0,'the open error is not echoed')
 assert.equal(await page.evaluate(()=>opens.length),1,'a double tap opens once')
 await page.evaluate(()=>{window.openFails=false})
 await page.getByRole('button',{name:'重试打开新对话',exact:true}).click()
 await page.getByRole('status').filter({hasText:'已打开新对话'}).waitFor()
 assert.deepEqual(await page.evaluate(()=>opens.map(fork=>[fork.sessionId,fork.phase])),[['new-session','completed'],['new-session','completed']])
 assert.equal(calls.filter(row=>row.method==='commitMobileFork').length,1,'retrying the open never creates another fork')
 assert.equal(calls.filter(row=>row.method==='recoverMobileFork').length,1)
 assert.equal(await page.getByLabel('输入草稿').inputValue(),'保留草稿，不发送')
})

test('点选回复的预览在核对或恢复旧请求后保留：旧请求结清即可直接确认，提交用的仍是该回复的预览', async t => {
 const f=await fixture(t),{page,calls,ledger}=f
 // An earlier fork from the same source: one finished, one left mid-publication.
 const done=randomUUID(),stuck=randomUUID()
 ledger.set(done,{requestId:done,phase:'completed',errorCode:null,chatId:'old-chat',sessionId:'old-session'})
 ledger.set(stuck,{requestId:stuck,phase:'publishing',errorCode:null})
 await page.evaluate(({namespace,done,stuck})=>{
  root.render(null)
  localStorage.setItem(namespace+'source',JSON.stringify([{requestId:done,sessionId:'source',ticket:'old-ticket-1'},{requestId:stuck,sessionId:'source',ticket:'old-ticket-2'}]))
 }, {namespace,done,stuck})
 await page.waitForFunction(()=>document.querySelector('#root').childElementCount===0)
 await page.evaluate(()=>mountFork('source',{request:{turn:2,messageId:'m-2'},onOpen:async()=>{}}))
 const preview=page.getByRole('region',{name:'分支预览',exact:true})
 await preview.waitFor()
 const confirm=page.getByRole('button',{name:'确认创建分支',exact:true})
 assert.ok((await preview.innerText()).includes('第2轮'))
 assert.deepEqual(calls.map(row=>[row.method,row.args]),[['prepareMobileFork',{sessionId:'source',turn:2,messageId:'m-2'}]])
 // Unverified older identities hold the new one back; the sheet says so instead of only greying out.
 assert.equal(await confirm.isDisabled(),true)
 assert.equal(await page.getByRole('button',{name:'选择其他轮次',exact:true}).isDisabled(),true)
 assert.ok((await page.locator('[data-fork-pending]').innerText()).includes('核对原请求'))
 const ticket=f.prepared[0].ticket
 const row=id=>page.locator('[data-fork-request="'+id+'"]')
 // Waits for the row to show a phase; a missing row is "not yet", never an error.
 const settles=(id,phase)=>page.waitForFunction(({id,phase})=>{const p=document.querySelector('[data-fork-request="'+id+'"] p');return !!p&&p.textContent.endsWith(' · '+phase)},{id,phase},{timeout:15000})
 await row(done).getByRole('button',{name:'核对原请求',exact:true}).click()
 await settles(done,'已完成')
 assert.equal(await preview.count(),1,'checking a finished older identity keeps the tapped reply previewed')
 // Nothing was created here yet: the sheet says what was checked, not that something was created.
 await page.getByText('已核对旧请求：它创建的新对话已存在，可在该行打开。',{exact:true}).waitFor()
 assert.equal(await page.getByText('新对话已创建；仍留在原局。',{exact:true}).count(),0)
 assert.equal(await confirm.isDisabled(),true,'an identity still mid-publication still holds the new one back')
 assert.equal(await page.locator('[data-fork-pending]').count(),1)
 await row(stuck).getByRole('button',{name:'核对原请求',exact:true}).click()
 await settles(stuck,'发布中')
 assert.equal(await preview.count(),1,'a read-only check keeps the tapped reply previewed')
 assert.equal(await confirm.isDisabled(),true)
 await row(stuck).getByRole('button',{name:'显式恢复原请求',exact:true}).click()
 await settles(stuck,'已完成')
 assert.equal(await preview.count(),1,'recovering an older identity keeps the tapped reply previewed')
 await page.getByText('已核对旧请求：它创建的新对话已存在，可在该行打开。',{exact:true}).waitFor()
 assert.equal(await page.getByText('新对话已创建；仍留在原局。',{exact:true}).count(),0)
 assert.equal(await page.locator('[data-fork-pending]').count(),0)
 assert.equal(await confirm.isDisabled(),false)
 assert.equal(calls.filter(row=>row.method==='prepareMobileFork').length,1,'no second preview round trip is needed')
 assert.ok(calls.every(row=>row.method!=='commitMobileFork'),'nothing was created while an older identity was unverified')
 await confirm.click()
 await page.getByText('新对话已创建；仍留在原局。',{exact:true}).waitFor()
 const commit=calls.find(row=>row.method==='commitMobileFork')
 assert.deepEqual([commit.args.sessionId,commit.args.request.ticket],['source',ticket],'the tapped reply preview is the one committed')
 assert.ok(uuid.test(commit.args.request.requestId)&&![done,stuck].includes(commit.args.request.requestId),'a new identity, used once the older ones were settled')
 assert.equal(calls.filter(row=>row.method==='commitMobileFork').length,1)
 const ids=await page.evaluate(namespace=>JSON.parse(localStorage.getItem(namespace+'source')).map(record=>record.requestId),namespace)
 assert.deepEqual([ids.length,new Set(ids).size],[3,3])
})

test('宿主弹层独立于回复行：回复行卸载后预览与回执仍在；完成回执后显式打开；关闭后旧入口核对同一持久身份', async t => {
 const f=await fixture(t),{page,calls}=f
 await page.evaluate(()=>{
  window.opens=[]
  window.host=createMobileForkHost(modules.react,MobileFork,async fork=>{opens.push(fork);if(window.openFails)throw Error('DSH Session 列表同步超时，请刷新页面后重试：session-mobile-fork-secret')})
  // A reply row in the windowed list only hands the tapped reply to the host.
  const ReplyRow=()=>modules.react.createElement('button',{type:'button',onClick:()=>{window.firstFlow=host.open({sessionId:'source',turn:2,messageId:'m-2'})}},'从这一轮创建分支')
  root.render(modules.react.createElement(ReplyRow))
 })
 await page.getByRole('button',{name:'从这一轮创建分支',exact:true}).click()
 const dialog=page.getByRole('dialog',{name:'从这一轮创建分支',exact:true})
 await dialog.waitFor()
 assert.deepEqual(await page.evaluate(()=>[host.isOpen(),document.querySelector('dialog.dsh-tavern-mobile-fork-dialog').open,document.activeElement?.tagName]),[true,true,'BUTTON'])
 await dialog.getByRole('region',{name:'分支预览',exact:true}).waitFor()
 assert.deepEqual(calls,[{method:'prepareMobileFork',args:{sessionId:'source',turn:2,messageId:'m-2'}}])
 // One flow at a time: a further request returns the open flow and changes nothing.
 assert.deepEqual(await page.evaluate(()=>[host.open({sessionId:'source',turn:4,messageId:'m-4'})===window.firstFlow,document.querySelectorAll('dialog').length,host.isOpen()]),[true,1,true])
 await dialog.locator('[data-fork-turn="2"]').waitFor()
 assert.equal(await dialog.locator('[data-fork-turn="4"]').count(),0)
 // The reply scrolls out of the windowed list: its row is gone, the flow is not.
 await page.evaluate(()=>root.render(null))
 await page.waitForFunction(()=>document.querySelector('#root').childElementCount===0)
 await dialog.getByRole('button',{name:'确认创建分支',exact:true}).click()
 const open=dialog.getByRole('button',{name:'打开新对话',exact:true})
 await open.waitFor()
 assert.deepEqual(await page.evaluate(()=>opens),[])
 // A failed open keeps the sheet and its receipt: the only retry offered is opening again.
 await page.evaluate(()=>{window.openFails=true})
 await open.click()
 await dialog.getByRole('alert').filter({hasText:'没能打开'}).waitFor()
 assert.deepEqual(await page.evaluate(()=>[host.isOpen(),document.querySelector('dialog.dsh-tavern-mobile-fork-dialog').open]),[true,true])
 assert.equal(await page.getByText(/列表同步超时/).count(),0,'the open error is not echoed')
 // Once the new conversation opens, the sheet about the old one closes itself.
 await page.evaluate(()=>{window.openFails=false})
 const request=calls.find(row=>row.method==='commitMobileFork').args.request
 await dialog.getByRole('button',{name:'重试打开新对话',exact:true}).click()
 await page.waitForFunction(()=>!host.isOpen()&&document.querySelectorAll('dialog').length===0,'opening closes the sheet')
 assert.deepEqual(await page.evaluate(()=>opens.map(fork=>[fork.sessionId,fork.phase])),[['new-session','completed'],['new-session','completed']])
 assert.equal(calls.filter(row=>row.method==='commitMobileFork').length,1,'opening never creates another fork')
 // The old sidebar entry reads the same durable identity and never offers a second creation.
 await page.evaluate(()=>mountFork('source'))
 await page.locator('[data-fork-request="'+request.requestId+'"]').waitFor()
 await page.getByRole('button',{name:'核对原请求',exact:true}).click()
 await page.getByText('到会话库打开新局',{exact:true}).waitFor()
 assert.equal(calls.at(-1).method,'queryMobileFork');assert.deepEqual(calls.at(-1).args,{sessionId:'source',requestId:request.requestId})
 assert.equal(calls.filter(row=>row.method==='commitMobileFork').length,1)
 assert.equal(await page.getByRole('button',{name:'打开新对话',exact:true}).count(),0)
 assert.equal(await page.getByLabel('输入草稿').inputValue(),'保留草稿，不发送')
})

test('弹层在提交途中关闭也不丢身份：Esc、遮罩与关闭按钮都能关，点面板内不关，非法请求被拒', async t => {
 const f=await fixture(t),{page,calls}=f
 await page.evaluate(()=>{window.host=createMobileForkHost(modules.react,MobileFork,async()=>{})})
 assert.deepEqual(await page.evaluate(()=>[
  (()=>{try{host.open({sessionId:'source'});return 'opened'}catch(error){return error.message}})(),
  (()=>{try{host.open({sessionId:'source',turn:0,messageId:'m'});return 'opened'}catch(error){return error.message}})(),
  (()=>{try{host.open({sessionId:'source',turn:2,messageId:''});return 'opened'}catch(error){return error.message}})(),
  host.isOpen()]),['请从正文下方的分支按钮选择要分支的回复。','请从正文下方的分支按钮选择要分支的回复。','请从正文下方的分支按钮选择要分支的回复。',false])
 assert.deepEqual(calls,[],'a rejected request starts nothing')
 const open=()=>page.evaluate(()=>{host.open({sessionId:'source',turn:2,messageId:'m-2'});return true})
 const dialog=page.getByRole('dialog',{name:'从这一轮创建分支',exact:true})
 await open();await dialog.getByRole('region',{name:'分支预览',exact:true}).waitFor()
 await dialog.getByRole('heading',{name:'从这一轮创建分支',exact:true}).click()
 assert.equal(await dialog.getByRole('heading',{name:'从这一轮创建分支',exact:true}).count(),1,'one heading, not a duplicated title')
 assert.equal(await page.evaluate(()=>host.isOpen()),true,'a press on the sheet stays open')
 // A keyboard or scripted activation of a control inside is not a press on the
 // backdrop, even though its click carries no coordinates.
 await dialog.getByRole('button',{name:'读取持久请求',exact:true}).focus()
 await page.keyboard.press('Enter')
 assert.deepEqual(await page.evaluate(()=>[host.isOpen(),document.activeElement?.textContent]),[true,'读取持久请求'],'Enter on a control inside keeps the sheet open')
 await page.evaluate(()=>{[...document.querySelectorAll('dialog.dsh-tavern-mobile-fork-dialog button')].find(node=>node.textContent==='读取持久请求').click()})
 assert.equal(await page.evaluate(()=>host.isOpen()),true,'a scripted click inside keeps the sheet open')
 const box=await dialog.boundingBox()
 await page.mouse.click(2,2)
 await page.waitForFunction(()=>!host.isOpen()&&document.querySelectorAll('dialog').length===0,'backdrop closes')
 await open();await dialog.waitFor();await page.keyboard.press('Escape')
 await page.waitForFunction(()=>!host.isOpen()&&document.querySelectorAll('dialog').length===0,'Escape closes')
 // Closing while the commit is in flight keeps the durable identity for the sidebar entry.
 const held=f.hold('commitMobileFork')
 await open();await dialog.getByRole('region',{name:'分支预览',exact:true}).waitFor()
 await dialog.getByRole('button',{name:'确认创建分支',exact:true}).click();await held.entered
 await dialog.getByRole('button',{name:'关闭',exact:true}).click()
 await page.waitForFunction(()=>!host.isOpen()&&document.querySelectorAll('dialog').length===0)
 held.release()
 await page.waitForFunction(()=>rpcSettled.some(row=>row.method==='commitMobileFork'))
 const request=calls.find(row=>row.method==='commitMobileFork').args.request
 await page.evaluate(()=>mountFork('source'))
 await page.locator('[data-fork-request="'+request.requestId+'"]').waitFor()
 await page.getByRole('button',{name:'核对原请求',exact:true}).click()
 await page.getByText('到会话库打开新局',{exact:true}).waitFor()
 assert.equal(calls.filter(row=>row.method==='commitMobileFork').length,1)
 assert.deepEqual(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),namespace+'source'),[request])
})

test('页面不是安全上下文（没有 crypto.randomUUID）时，消息入口仍能落盘合法的请求身份并完成创建', async t => {
 const f=await fixture(t),{page,calls}=f
 await page.evaluate(()=>{Object.defineProperty(window.crypto,'randomUUID',{value:undefined,configurable:true})})
 assert.equal(await page.evaluate(()=>typeof globalThis.crypto.randomUUID),'undefined')
 await page.evaluate(()=>mountFork('source',{request:{turn:4,messageId:'msg-4'}}))
 await page.getByRole('region',{name:'分支预览',exact:true}).waitFor()
 await page.getByRole('button',{name:'确认创建分支',exact:true}).click()
 await page.getByText('到会话库打开新局',{exact:true}).waitFor()
 const request=calls.find(row=>row.method==='commitMobileFork').args.request
 assert.match(request.requestId,uuid)
 assert.deepEqual(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),namespace+'source'),[request])
 assert.deepEqual(await page.evaluate(()=>JSON.parse(beforeCommit[0].saved)),[request],'the identity is durable before the commit is sent')
})

import {createTemplateHistoryPipeClient,createTemplateHistoryWorkerClient} from './template-history-pipe.js'
import { readFile } from 'node:fs/promises'
import { AsyncLocalStorage } from 'node:async_hooks'
import { parentPort, workerData } from 'node:worker_threads'
import { estimateWorldBookTokens } from './worldbook-activation.js'
import { createJitlessXxhashWebAssembly } from './jitless-xxhash.js'
const jsdomEntry = parentPort && workerData?.jsdomEntry ? workerData.jsdomEntry : process.argv[2]
const { JSDOM, VirtualConsole } = await import(jsdomEntry)

let session, dom, sequence = 0
const pending = new Map()
const readOnlyProjection = new AsyncLocalStorage()
const send = parentPort
  ? message => { parentPort.postMessage(message) }
  : message => { if (process.connected) process.send(message) }
const rpc = (method, args) => {
  if (method === 'countFullTemplateTokens') return Promise.resolve({ tokens: estimateWorldBookTokens(args.text), estimator: 'unicode-estimate' })
  if (readOnlyProjection.getStore() && method !== 'getFullPromptTemplateState' && method !== 'getFullTemplateWorldbook') {
    if (method === 'saveFullPromptTemplateGlobals') return Promise.resolve({ updated: true, variables: args.variables })
    if (method === 'saveFullPromptTemplateSettings') return Promise.resolve({ updated: true, settings: args.settings })
    if (method === 'saveFullPromptTemplateState') return Promise.resolve({ updated: true, statePatch: [] })
    return Promise.reject(new Error('独立生成的世界书模板只能读取会话数据'))
  }
  return new Promise((resolve, reject) => {
    const id = ++sequence
    pending.set(id, { resolve, reject })
    send({ type: 'rpc', id, method, args })
  })
}
rpc.readHistory = parentPort && workerData?.historyPort && workerData?.historySignal
  ? createTemplateHistoryWorkerClient(workerData.historyPort, workerData.historySignal)
  : createTemplateHistoryPipeClient()
async function initialize(sessionId, readOnly = false) {
  dom = new JSDOM('<!doctype html><div id="extensions_settings"></div>', {
    url: 'https://template.invalid/', runScripts: 'outside-only', pretendToBeVisual: true,
    virtualConsole: new VirtualConsole()
  })
  const w = dom.window
  const jitless = typeof WebAssembly === 'undefined'
  if (jitless) {
    w.WebAssembly = createJitlessXxhashWebAssembly()
    Object.assign(w, { structuredClone, TextEncoder, TextDecoder, AbortController, AbortSignal })
  } else {
    Object.assign(w, { structuredClone, TextEncoder, TextDecoder, fetch, AbortController, AbortSignal })
  }
  if (readOnly) {
    const blocked = () => { throw new Error('人物卡更新预览不允许网络请求') }
    w.fetch = blocked
    w.XMLHttpRequest = class { constructor() { blocked() } }
    w.WebSocket = class { constructor() { blocked() } }
    w.navigator.sendBeacon = blocked
  }
  w.toastr = Object.fromEntries(['error', 'warning', 'info', 'success'].map(name => [name, () => {}]))
  for (const file of ['../vendor/runtime-assets/jquery/jquery.min.js', '../vendor/runtime-assets/lodash/lodash.min.js', '../vendor/st-prompt-template/server-artifact/engine.js']) {
    w.eval(await readFile(new URL(file, import.meta.url), 'utf8'))
  }
  // Card EJS often probes its own worldbook through TavernHelper (checks of whether optional
  // entries are enabled). This realm only has the template engine, so expose the read-only
  // subset backed by the bound worldbook RPC.
  let charBook = 'current'
  const readBook = async name => {
    const book = (await rpc('getFullTemplateWorldbook', { name: !name || name === charBook ? 'current' : name })).worldbook
    if (book?.name) charBook = book.name
    return book?.entries || []
  }
  const helper = { getCharWorldbookNames: () => ({ primary: charBook, additional: [] }), getWorldbook: readBook }
  w.TavernHelper = Object.assign({}, w.TavernHelper, helper)
  for (const [name, fn] of Object.entries(helper)) if (typeof w[name] !== 'function') w[name] = fn
  session = await w.DSHTemplate.createServerTemplateSession({ sessionId, rpc,
    settingsHtml: await readFile(new URL('../vendor/st-prompt-template/upstream/settings.html', import.meta.url), 'utf8') })
}
async function handleMessage(message) {
  if (message.type === 'rpc-result') {
    const item = pending.get(message.id)
    if (!item) return
    pending.delete(message.id)
    message.error ? item.reject(Object.assign(new Error(message.error), message.code ? { code: message.code } : {})) : item.resolve(message.result)
    return
  }
  try {
    let result
    if (message.type === 'initialize') await initialize(message.sessionId, message.readOnly)
    else if (message.type === 'project') result = await readOnlyProjection.run(message.readOnlyProjection === true, () => session.project(message.operation, message.input))
    else if (message.type === 'synchronize') result = await session.synchronize()
    else throw new Error('Unknown server template operation')
    send({ type: 'result', id: message.id, result })
  } catch (error) { send({ type: 'result', id: message.id, error: String(error.message || error), ...(error?.code ? { code: String(error.code) } : {}) }) }
}
if (parentPort) {
  parentPort.on('message', handleMessage)
} else {
  process.on('message', handleMessage)
  process.on('disconnect', () => process.exit(0))
}

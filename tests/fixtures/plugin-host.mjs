import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

// Host adapters only: apply(), HTTP dispatch, storage, and projections stay real.
// Call from an isolated child process with its own DSH_HOME.
export async function createPluginHost({ withTools = false, config = {}, hostServices = {} } = {}) {
  globalThis.fetch = async () => new Response('/* test asset */', { headers: { 'content-type': 'text/css' } })
  const { apply } = await import('../../tavern-plugin/lib/index.js')
  const routes = new Map(), events = new Set(), disposers = []
  const eventHandlers = new Map()
  const syntheticInterviewLlm = {
    prepareCall: async config => ({ config, stream: async function* (options) {
      const request = JSON.stringify(options.messages || [])
      const output = request.includes('提出下一轮') ? '{"questions":["节奏偏好？","叙事视角？"]}' :
        request.includes('Guide方案草案') ? '{"name":"Guide访谈","guides":["慢热但持续推进"]}' :
        '{"name":"访谈偏好","summary":"喜欢慢热持续推进","injectionText":"慢热但持续推进，避免跳跃时间。"}'
      yield { type: 'text-delta', text: output }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } })
  }
  const services = new Map([
    ['settings', { describe: () => [] }], ['llm', config.llm || (config.syntheticInterviewLlm === true ? syntheticInterviewLlm : {})],
    ['agentDefaultModel', config.agentDefaultModel || (config.syntheticInterviewLlm === true ? { currentSelection: () => ({ provider: 'synthetic', model: 'interview' }) } : undefined)],
    ['tokenMeter', { _foldEvent() {} }], ['skills', { registerProvider() {} }],
    ['agentPresets', { resolvedRoots: [] }], ['agents', new Map()], ['sessions', new Map()],
    ['webServer', { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) } }]
  ])
  // Explicit test host adapters only; never merge RPC/config input into services.
  for (const [name,service] of Object.entries(hostServices)) services.set(name,service)
  const registeredTools = new Map()
  if (withTools) services.set('tools', {
    register(tool) {
      assert.ok(!registeredTools.has(tool.name), 'duplicate tool: ' + tool.name)
      registeredTools.set(tool.name, tool)
    }
  })
  const dispose = async () => { for (const callback of disposers.splice(0).reverse()) await callback() }
  const pluginContext = {
    get: name => services.get(name),
    inject(names, callback) { if (names.every(name => services.has(name))) return callback(this) },
    llm: services.get('llm'),
    effect(callback) { const stop = callback(); if (typeof stop === 'function') disposers.push(stop) },
    on(name, handler, options) {
      events.add(name)
      const handlers = eventHandlers.get(name) || []
      if (options?.prepend) handlers.unshift(handler); else handlers.push(handler)
      eventHandlers.set(name, handlers)
    },
    provide: (name, value) => services.set(name, value)
  }
  try {
    if (config.fakeSessionPatch) {
      // The production patch only hot-swaps a real JSONL backend. This adapter gives
      // command-only RPC tests the exact readiness shape without touching user data.
      const { SessionPersistence } = await import('@deepseek-ai/dsh-session-persistence')
      const persistence = Object.create(SessionPersistence.prototype)
      persistence.tracker = { openHandles: new Map(), writers: new Map() }
      persistence.coldLogMemo = new Map()
      persistence.generationFormat = {}
      services.set('sessionPersistence', persistence)
      services.set('sessionQuery', { _observations: { cache: new Map() }, _corpus: {} })
    }
    await apply(pluginContext, config)
    await new Promise(resolve => setImmediate(resolve))
  } catch (error) { await dispose(); throw error }
  return {
    services, events, eventHandlers, registeredTools, dispose,
    async request(req, res) { return routes.get('/api/dsh-tavern')(req, res) },
    async rpc(method, args = {}) {
      const req = Readable.from([Buffer.from(JSON.stringify(args))])
      Object.assign(req, { method: 'POST', url: '/api/dsh-tavern/' + method, headers: {} })
      let status, body
      await routes.get('/api/dsh-tavern')(req, { writeHead(code) { status = code }, end(value) { body = value } })
      assert.equal(status, 200)
      const result = JSON.parse(body)
      assert.equal(result.ok, true, result.error)
      return result
    }
  }
}

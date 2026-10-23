import test from 'node:test'
import assert from 'node:assert/strict'
import { createMobileCapabilities } from '../tavern-plugin/lib/domain/mobile-capabilities.js'

test('desktop remains unrestricted; only the explicit basic profile enables restrictions', () => {
  const desktop = createMobileCapabilities()
  assert.equal(desktop.declaration.restricted, false)
  desktop.assertContent({ extensions: { anything: '<script>run()</script>' } })
  for (const mode of [null, false, '', 'harmonyos', {}, true]) {
    assert.throws(() => createMobileCapabilities(mode), { code: 'TAVERN_MOBILE_MODE_UNKNOWN' })
  }
  const basic = createMobileCapabilities('harmonyos-basic')
  assert.equal(basic.declaration.restricted, true)
  assert.equal(basic.declaration.javascript, false)
  assert.ok(Object.isFrozen(basic.declaration))
})

test('basic accepts static JSON without mutation and rejects active or unknown material even disabled', () => {
  const basic = createMobileCapabilities('harmonyos-basic')
  const plain = { spec: 'chara_card_v3', data: { name: '普通角色', first_mes: '你好，{{user}}。',
    extensions: {}, character_book: { entries: [{ keys: ['城门'], content: '日落关闭', extensions: { position: 0 } }] } } }
  const before = structuredClone(plain)
  basic.assertContent(plain)
  assert.deepEqual(plain, before)
  for (const unsafe of [
    { extensions: { regex_scripts: [] } }, { extensions: { tavern_helper: { scripts: [{ enabled: false }] } } },
    { extensions: { unknown: { nested: true } } }, { data: { extensions: { mvu: {} } } },
    { content: '<% print(1) %>' }, { content: '<script src="https://invalid/active.js"></script>' },
    { content: '<img src=x onerror = "run()">' }, { content: '[link](javascript:run())' },
    { content: '[GENERATE:BEFORE]' }, { content: '@@preprocessing' },
    { content: '```js\nrun()\n```' }, { mvu: { enabled: true } }, { regexScripts: [{ enabled: false }] }
  ]) {
    const original = structuredClone(unsafe)
    assert.throws(() => basic.assertContent(unsafe), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
    assert.deepEqual(unsafe, original)
  }
})

test('basic template facade never evaluates templates on later turns', async () => {
  const runtime = createMobileCapabilities('harmonyos-basic').createStaticTemplateRuntime()
  const session = runtime.forSession('s')
  assert.deepEqual(await session.projectRequestProjection({ messages: [{ role: 'user', content: '继续' }] }),
    { messages: [{ role: 'user', content: '继续' }] })
  const input = await session.renderInput('继续', { scopes: { global: {}, local: {} } })
  assert.equal(input.message.mes, '继续')
  const prose = '<% run() %><b>bold</b>'
  assert.equal((await session.renderInput(prose, { scopes: { global: {}, local: {} } })).message.mes, prose)
  assert.equal((await session.projectRequestProjection({ system: 'static', messages: [{ role: 'user', content: prose }] })).messages[0].content, prose)
  await assert.rejects(session.projectRequestProjection({ system: '<%= globalThis.run() %>' }), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
  await assert.rejects(session.command('/ejs run()'), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
  await assert.rejects(session.initializeVariables([]), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
})

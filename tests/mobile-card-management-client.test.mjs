import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createDialogueOutbox } from '../tavern-plugin/src/client/modules/dialogue-outbox.js'
import { deleteMobileCards, organizeMobileCards, renameMobileCard } from '../tavern-plugin/src/client/features/card-management-mobile.js'
const api = { organize: organizeMobileCards, rename: renameMobileCard, remove: deleteMobileCards }
function fixture({ failFirst = false } = {}) {
  const calls = [], submitted = [], confirms = []
  let version = 7
  const view = { version, groups: ['旧组'], organizationDigest: 'a'.repeat(64), libraryDigest: 'b'.repeat(64) }
  const preview = {
    version, organizationDigest: view.organizationDigest, libraryDigest: view.libraryDigest,
    cards: [
      { path: 'cards/a.json', name: '甲', digest: '1'.repeat(64), chatIds: ['chat-a'], chats: [{ chatId: 'chat-a', sessionId: 'session-a', title: '甲局' }] },
      { path: 'cards/b.json', name: '乙', digest: '2'.repeat(64), chatIds: [], chats: [] }
    ]
  }
  const rpc = async (method, args) => {
    calls.push([method, args])
    if (method === 'getMobileCardManagement') { version = failFirst && calls.length === 1 ? version : version; return { ...view, version } }
    if (method === 'previewMobileCardDelete') return structuredClone(preview)
    if (method === 'getMobileCardVersion') return { digest: args.path === 'cards/a.json' ? '1'.repeat(64) : '2'.repeat(64), version }
    throw new Error('unexpected rpc ' + method)
  }
  const submit = async plan => {
    submitted.push(structuredClone(plan))
    const result = plan.kind === 'resource.cardOrganize'
      ? { groups: ['新组'], organizationDigest: 'c'.repeat(64), libraryDigest: view.libraryDigest }
      : plan.kind === 'resource.cardRename'
        ? { path: 'cards/new.json', oldPath: 'cards/a.json', name: '新甲' }
        : { deleted: true, path: plan.payload.path, chatsRemoved: plan.payload.deleteChats ? ['chat-a'].filter(() => plan.payload.path === 'cards/a.json') : [] }
    if (failFirst && submitted.length === 1) throw Object.assign(new Error('stale'), { code: 'MOBILE_RESOURCE_STALE' })
    version += 1
    return { status: 'completed', targetVersion: version, result }
  }
  const askConfirm = async (message, options) => { confirms.push([message, options]); return confirms.length === 1 ? true : true }
  return { calls, submitted, confirms, rpc, submit, askConfirm }
}

const cards = [{ path: 'cards/a.json', name: '甲' }, { path: 'cards/b.json', name: '乙' }]

test('手机组织与重命名走持久资源请求并绑定当前摘要', async () => {
  const h = fixture()
  const organized = await api.organize({ action: 'cards', paths: ['cards/a.json'], group: '新组' }, h.rpc, h.submit)
  assert.deepEqual(organized.groups, ['新组'])
  assert.equal(h.submitted[0].kind, 'resource.cardOrganize')
  assert.equal(h.submitted[0].target.version, 7)
  assert.equal(h.submitted[0].payload.expectedOrganizationDigest, 'a'.repeat(64))
  assert.equal(h.submitted[0].payload.expectedLibraryDigest, 'b'.repeat(64))
  const renamed = await api.rename('cards/a.json', '新甲', h.rpc, h.submit)
  assert.equal(renamed.path, 'cards/new.json')
  assert.equal(h.submitted[1].kind, 'resource.cardRename')
  assert.equal(h.submitted[1].payload.expectedDigest, '1'.repeat(64))
})

test('手机批量删除先预览确认，可同删游玩记录且逐卡串行', async () => {
  const h = fixture()
  const outcome = await api.remove(cards, h.askConfirm, h.rpc, h.submit)
  assert.equal(outcome.results.filter(item => item.ok).length, 2)
  assert.deepEqual(outcome.chatIds, ['chat-a'])
  assert.deepEqual(outcome.sessionIds, ['session-a'])
  assert.equal(h.calls[0][0], 'previewMobileCardDelete')
  assert.equal(h.submitted.length, 2)
  assert.equal(h.submitted[0].payload.deleteChats, true)
  assert.deepEqual(h.submitted[0].payload.chatIds, ['chat-a'])
  assert.equal(h.submitted[1].payload.deleteChats, true)
  assert.deepEqual(h.submitted[1].payload.chatIds, [])
  assert.match(h.confirms[0][0], /删除所选的 2 张人物卡/)
  assert.match(h.confirms[1][0], /1 个游玩记录/)
  assert.equal(h.confirms[1][1].confirmText, '一起删除')
  assert.equal(h.confirms[1][1].cancelText, '保留游玩记录')
})

test('第二层取消表示保留游玩记录；单卡失败不阻断后续卡', async () => {
  const h = fixture({ failFirst: true })
  h.askConfirm = async (message, options) => {
    h.confirms.push([message, options])
    return h.confirms.length === 1 ? true : false
  }
  const outcome = await api.remove(cards, h.askConfirm, h.rpc, h.submit)
  assert.equal(outcome.results[0].ok, false)
  assert.equal(outcome.results[0].errorCode, 'MOBILE_RESOURCE_STALE')
  assert.equal(outcome.results[1].ok, true)
  assert.deepEqual(outcome.chatIds, [])
  assert.equal(h.submitted.length, 2)
  assert.equal(h.submitted[0].payload.deleteChats, false)
  assert.equal(h.submitted[1].payload.deleteChats, false)
})

for (const [label, invoke, intent] of [
  ['organize', h => api.organize({ action: 'create', name: '新组' }, h.rpc, h.submit), { kind: 'resource.cardOrganize', payload: { operation: { action: 'create', name: '新组' } } }],
  ['rename', h => api.rename('cards/a.json', '新甲', h.rpc, h.submit), { kind: 'resource.cardRename', payload: { path: 'cards/a.json', name: '新甲' } }],
  ['delete', h => api.remove([cards[0]], h.askConfirm, h.rpc, h.submit), { kind: 'resource.cardDelete', payload: { paths: ['cards/a.json'] } }]
]) {
  test(label + ' recovers original before reading a fresh version/preview', async () => {
    const h = fixture()
    const result = { path: label === 'delete' ? 'cards/a.json' : 'cards/new.json', deleted: true, chatsRemoved: [] }
    h.submit.recover = async candidate => {
      assert.deepEqual(candidate, { owner: 'resources', ...intent })
      return { status: 'completed', result }
    }
    await invoke(h)
    assert.deepEqual(h.calls, [], 'renamed/deleted original may no longer exist')
    assert.deepEqual(h.submitted, [])
    assert.deepEqual(h.confirms, [])
  })
  test(label + ' pending original stops fresh preflight and submission', async () => {
    const h = fixture()
    h.submit.recover = async () => { throw Object.assign(new Error('pending'), { code: 'MOBILE_RESOURCE_PENDING' }) }
    if (label === 'delete') {
      const result = await invoke(h)
      assert.equal(result.results[0].errorCode, 'MOBILE_RESOURCE_PENDING')
    } else await assert.rejects(invoke(h), { code: 'MOBILE_RESOURCE_PENDING' })
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.submitted, [])
  })
}

// Exercise the actual shared browser adapter without mounting unrelated editors.
const sharedSource = (await readFile(new URL('../tavern-plugin/src/client/features/card-library.js', import.meta.url), 'utf8')).split('async function tavernMobileCardVersion')[0]
function adapter(rpc, data = new Map()) {
  const storage = { get length() { return data.size }, key: index => [...data.keys()][index],
    getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) }
  let id = 0
  const submit = new Function('createDialogueOutbox', 'rpc', 'localStorage', 'tavernRequestId', sharedSource + ';return tavernSubmitMobileResource;')(createDialogueOutbox, rpc, storage, () => 'test-' + (++id))
  return { submit, data }
}
const organizationPlan = { owner: 'resources', kind: 'resource.cardOrganize', target: { version: 0 },
  payload: { operation: { action: 'cards', paths: ['cards/a.json'], starred: true }, expectedOrganizationDigest: 'a'.repeat(64), expectedLibraryDigest: 'b'.repeat(64) } }

test('actual adapter: received/running/unknown responses query only and retain original identity', async () => {
  for (const status of ['received', 'running']) {
    const calls = []
    const h = adapter(async (method, args) => {
      calls.push([method, args])
      return method === 'submitMobileResourceEdit' ? { requestId: args.request.requestId, status } : null
    })
    await assert.rejects(h.submit(organizationPlan), { code: 'MOBILE_RESOURCE_PENDING' })
    for (let count = 0; count < 2; count++) {
      await assert.rejects(h.submit.recover({ owner: 'resources', kind: organizationPlan.kind, payload: { operation: organizationPlan.payload.operation } }), { code: 'MOBILE_RESOURCE_PENDING' })
    }
    assert.deepEqual(calls.map(([method]) => method), ['submitMobileResourceEdit', 'queryMobileResourceEdit', 'queryMobileResourceEdit'])
    assert.equal(calls[1][1].requestId, calls[0][1].request.requestId)
    assert.equal(calls[2][1].requestId, calls[0][1].request.requestId)
    assert.equal(h.data.size, 1)
  }
})

test('actual adapter: terminal errors preserve fixed codes and release the failed outbox', async () => {
  let requestId
  const h = adapter(async (method, args) => {
    if (method === 'submitMobileResourceEdit') {
      requestId = args.request.requestId
      throw Object.assign(new Error('stale'), { code: 'MOBILE_RESOURCE_STALE' })
    }
    return { requestId, status: 'failed', errorCode: 'MOBILE_RESOURCE_STALE' }
  })
  await assert.rejects(h.submit(organizationPlan), { code: 'MOBILE_RESOURCE_STALE' })
  assert.equal(h.data.size, 0)
})

test('actual adapter: restored deletion recovers saved history notification context without preview', async () => {
  const calls = []
  let requestId
  const rpc = async (method, args) => {
    calls.push(method)
    if (method === 'submitMobileResourceEdit') { requestId = args.request.requestId; throw new TypeError('Failed to fetch') }
    return { requestId, status: 'completed', result: { path: 'cards/a.json', deleted: true, chatsRemoved: ['chat-a'] } }
  }
  const h = adapter(rpc)
  await assert.rejects(h.submit({ owner: 'resources', kind: 'resource.cardDelete', target: { version: 0 },
    payload: { path: 'cards/a.json', expectedDigest: 'a'.repeat(64), deleteChats: true, chatIds: ['chat-a'] },
    clientContext: { chats: [{ chatId: 'chat-a', sessionId: 'session-a' }] } }), { code: 'MOBILE_RESOURCE_PENDING' })
  const restored = adapter(rpc, h.data)
  const outcome = await api.remove([cards[0]], () => assert.fail('must not reconfirm'), () => assert.fail('must not preview/version missing card'), restored.submit)
  assert.deepEqual(outcome.chatIds, ['chat-a'])
  assert.deepEqual(outcome.sessionIds, ['session-a'])
  assert.equal(h.data.size, 0)
  assert.deepEqual(calls, ['submitMobileResourceEdit', 'queryMobileResourceEdit'])
})

test('delete confirms and reports the preview identity, not an outdated list name', async () => {
  const h = fixture()
  const rpc = async (method, args) => {
    const result = await h.rpc(method, args)
    if (method === 'previewMobileCardDelete') result.cards[0].name = '替换后的甲'
    return result
  }
  const outcome = await api.remove([cards[0]], h.askConfirm, rpc, h.submit)
  assert.match(h.confirms[0][0], /替换后的甲/)
  assert.doesNotMatch(h.confirms[0][0], /• 甲（/)
  assert.equal(outcome.results[0].name, '替换后的甲')
})

test('rename and group dialogs reuse reviewed CAS instead of fetching newer state', async () => {
  const h = fixture()
  await api.rename('cards/a.json', '新甲', h.rpc, h.submit, { version: 3, digest: 'c'.repeat(64) })
  await api.organize({ action: 'create', name: '新组' }, h.rpc, h.submit, { version: 3, organizationDigest: 'd'.repeat(64), libraryDigest: 'e'.repeat(64) })
  assert.deepEqual(h.calls, [])
  assert.equal(h.submitted[0].target.version, 3)
  assert.equal(h.submitted[0].payload.expectedDigest, 'c'.repeat(64))
  assert.equal(h.submitted[1].target.version, 3)
  assert.equal(h.submitted[1].payload.expectedOrganizationDigest, 'd'.repeat(64))
})

for (const confirm of [true, false]) {
  test('over-limit full-set history preview only allows preserve or cancel: ' + confirm, async () => {
    const h = fixture()
    const rpc = async (method, args) => {
      const result = await h.rpc(method, args)
      if (method === 'previewMobileCardDelete') {
        result.deleteChatsLimit = 200
        result.cards[0].deleteChatsAvailable = false
        result.cards[0].chatIds = Array.from({ length: 201 }, (_, index) => 'chat-' + index)
        result.cards[0].chats = result.cards[0].chatIds.map(chatId => ({ chatId }))
      }
      return result
    }
    const outcome = await api.remove([cards[0]], async message => { h.confirms.push([message]); return confirm }, rpc, h.submit)
    assert.equal(h.confirms.length, 1, 'never offer impossible together-delete confirmation')
    assert.match(h.confirms[0][0], /200/)
    assert.match(h.confirms[0][0], /保留全部游玩记录/)
    if (confirm) {
      assert.equal(h.submitted[0].payload.deleteChats, false)
      assert.deepEqual(h.submitted[0].payload.chatIds, [])
    } else { assert.equal(outcome, null); assert.deepEqual(h.submitted, []) }
  })
}

test('删除绑定用户确认的预览版本，只用本批成功回执推进下一卡版本', async () => {
  const h = fixture()
  const call = async (method, args) => method === 'getMobileCardManagement'
    ? { version: 99 } // Unrelated tab changed the library after preview.
    : h.rpc(method, args)
  await api.remove(cards, h.askConfirm, call, h.submit)
  assert.deepEqual(h.submitted.map(request => request.target.version), [7, 8])
})

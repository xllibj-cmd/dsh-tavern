import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createCardOrganization } from '../tavern-plugin/lib/domain/card-organization.js'
import { createProfileDataStore } from '../tavern-plugin/lib/profile-data-store.js'

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'card-organization-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createProfileDataStore({ dataRoot: root })
  return { store, library: createCardOrganization(store) }
}
const cards = ['a', 'b', 'c', 'd'].map(path => ({ path, name: path }))
const paths = cards.map(card => card.path)

test('重命名与删除分组同步卡片归属，删除分组保留星标与人物卡', async t => {
  const { library } = await fixture(t)
  await library.update({ action: 'create', name: '旧组' }, paths)
  await library.update({ action: 'cards', paths: ['a', 'b'], group: '旧组', starred: true }, paths)
  await library.update({ action: 'rename', group: '旧组', name: '新组' }, paths)
  assert.equal((await library.project(cards))[0].group, '新组')
  await library.update({ action: 'delete', group: '新组' }, paths)
  const result = await library.project(cards)
  assert.equal(result.length, 4)
  assert.equal(result[0].starred, true)
  assert.equal(result[0].group, '')
})

test('卡片改名保留整理信息，删除后同路径的新卡不继承；非法批量不部分写入', async t => {
  const { library } = await fixture(t)
  await library.update({ action: 'cards', paths: ['a'], starred: true }, paths)
  await library.movePath('a', 'renamed')
  assert.equal((await library.project([{ path: 'renamed' }]))[0].starred, true)
  await library.movePath('renamed', null)
  assert.equal((await library.project([{ path: 'renamed' }]))[0].starred, false)
  await assert.rejects(library.update({ action: 'cards', paths: ['b', 'missing'], starred: true }, paths))
  assert.equal((await library.project(cards)).find(card => card.path === 'b').starred, false)
  await library.update({ action: 'create', name: '奇幻' }, paths)
  await assert.rejects(library.update({ action: 'create', name: '奇幻' }, paths), /同名/)
})

test('整理回执与状态同一原子写入，丢失响应后按身份重试且拒绝同 ID 不同摘要', async t => {
  const { store, library } = await fixture(t)
  const identity = { requestId: 'organize-proof', hash: 'a'.repeat(64), kind: 'resource.cardOrganize' }
  let lost = true
  const interrupted = createCardOrganization({
    ...store,
    async updateJson(file, updater) {
      const result = await store.updateJson(file, updater)
      if (lost) { lost = false; throw new Error('response lost') }
      return result
    }
  })
  await assert.rejects(interrupted.update({ action: 'create', name: 'Group' }, paths, identity), /response lost/)
  assert.deepEqual(await library.readOperationReceipt(identity.requestId), { schema: 1, ...identity, path: 'card-organization.json' })
  assert.deepEqual(await library.update({ action: 'create', name: 'Group' }, paths, identity), { version: 1, groups: ['Group'], cards: {} })
  await library.movePath('a', 'new')
  await library.update({ action: 'cards', paths: ['b'], starred: true }, paths)
  assert.equal((await library.readOperationReceipt(identity.requestId)).hash, identity.hash)
  await assert.rejects(library.update({ action: 'create', name: 'Other' }, paths, { ...identity, hash: 'b'.repeat(64) }), { code: 'MOBILE_RESOURCE_CONFLICT' })
  assert.deepEqual((await library.read()).groups, ['Group'])
  assert.equal(await library.readOperationReceipt('unknown'), null)
})


test('整理在原子回调中校验规范摘要，陈旧预期不写状态或凭据', async t => {
  const { store, library } = await fixture(t)
  // Independent literal canonical representation used by the parent domain.
  const expectedOrganizationDigest = createHash('sha256').update('{"cards":{},"groups":[]}').digest('hex')
  const identity = { requestId: 'cas-organize', hash: 'f'.repeat(64), kind: 'resource.cardOrganize', expectedOrganizationDigest }
  const raced = createCardOrganization({ ...store, async updateJson(file, updater) {
    await library.update({ action: 'create', name: 'Concurrent' }, paths)
    return store.updateJson(file, updater)
  } })
  await assert.rejects(raced.update({ action: 'create', name: 'Stale' }, paths, identity), { code: 'MOBILE_RESOURCE_STALE' })
  assert.equal(await library.readOperationReceipt(identity.requestId), null)
  assert.deepEqual((await library.read()).groups, ['Concurrent'])
  const fresh = { ...identity, expectedOrganizationDigest: createHash('sha256').update('{"cards":{},"groups":["Concurrent"]}').digest('hex') }
  await library.update({ action: 'create', name: 'Fresh' }, paths, fresh)
  assert.deepEqual(await library.readOperationReceipt(identity.requestId), { schema: 1, requestId: identity.requestId, hash: identity.hash, kind: identity.kind, path: 'card-organization.json' })
  await library.update({ action: 'create', name: 'Fresh' }, paths, fresh)
})

test('原子整理保存失败没有回执，并发 CAS 只有一个提交，拒绝原型身份', async t => {
  const { store, library } = await fixture(t)
  const expectedOrganizationDigest = createHash('sha256').update('{"cards":{},"groups":[]}').digest('hex')
  const identity = { requestId: 'one', hash: 'a'.repeat(64), kind: 'resource.cardOrganize', expectedOrganizationDigest }
  const failing = createCardOrganization({ ...store, updateJson(file, updater) {
    return store.updateJson(file, current => { updater(current); throw new Error('storage failure') })
  } })
  await assert.rejects(failing.update({ action: 'create', name: 'Failed' }, paths, identity), /storage failure/)
  assert.equal(await library.readOperationReceipt('one'), null)
  assert.deepEqual((await library.read()).groups, [])
  const outcomes = await Promise.allSettled([
    library.update({ action: 'create', name: 'First' }, paths, identity),
    library.update({ action: 'create', name: 'Second' }, paths, { ...identity, requestId: 'two' })
  ])
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal(outcomes.find(item => item.status === 'rejected').reason.code, 'MOBILE_RESOURCE_STALE')
  for (const requestId of [undefined, '__proto__', 'constructor', 'prototype', 'toString']) {
    await assert.rejects(library.update({ action: 'create', name: 'Invalid' }, paths, { requestId, hash: identity.hash, kind: identity.kind }), /身份无效/)
  }
})

test('同路径图投影不丢失整理信息或已提交凭据', async t => {
  const { library } = await fixture(t)
  const identity = { requestId: 'same-path', hash: 'a'.repeat(64), kind: 'resource.cardOrganize' }
  await library.update({ action: 'cards', paths: ['a'], starred: true }, paths, identity)
  await library.movePath('a', 'a')
  assert.equal((await library.read()).cards.a.starred, true)
  assert.equal((await library.readOperationReceipt(identity.requestId)).path, 'card-organization.json')
})

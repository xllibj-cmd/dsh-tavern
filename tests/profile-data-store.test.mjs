import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, symlink, readdir } from "node:fs/promises"
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createProfileDataStore } from '../tavern-plugin/lib/profile-data-store.js'
import { resolveTavernDataRoot } from '../tavern-plugin/lib/domain/tavern-data.js'

test('并发更新同一个 JSON 文件时不会互相覆盖', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-tavern-profile-data-'))
  try {
    const store = createProfileDataStore({ dataRoot: root })
    await store.writeJson('sessions.json', { count: 0 })

    await Promise.all([
      store.updateJson('sessions.json', async (value) => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        return { count: value.count + 1 }
      }),
      store.updateJson('sessions.json', (value) => ({ count: value.count + 1 }))
    ])

    assert.deepEqual(await store.readJson('sessions.json'), { count: 2 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('仅 harmonyos-basic 对规范化 realpath 数据根拒绝第二所有者，关闭后可重开', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tavern-owner-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const actual = path.join(root, 'actual')
  const alias = path.join(root, 'alias')
  await mkdir(actual)
  await symlink(actual, alias, 'dir')
  const dataRoot = path.join(actual, 'not-yet-created', 'data')
  const options = { dataRoot, mobileCapabilities: 'harmonyos-basic' }
  const store = createProfileDataStore(options)
  t.after(() => store.close())
  // Claiming and rejecting ownership must not create files or lock markers.
  assert.deepEqual(await readdir(actual), [])
  for (const candidate of [dataRoot, path.join(alias, 'not-yet-created/data'), path.join(actual, './not-yet-created/data')]) {
    assert.throws(() => createProfileDataStore({ ...options, dataRoot: candidate }), { code: 'DSH_TAVERN_STORAGE_OWNER_CONFLICT' })
    assert.throws(() => createProfileDataStore({ dataRoot: candidate }), { code: 'DSH_TAVERN_STORAGE_OWNER_CONFLICT' })
  }
  await store.writeJson('index.json', { cards: ['phone-card'] })
  // The same registry must cover duplicate ESM module instances in this backend.
  const duplicate = await import('../tavern-plugin/lib/profile-data-store.js?owner-test')
  assert.throws(() => duplicate.createProfileDataStore(options), { code: 'DSH_TAVERN_STORAGE_OWNER_CONFLICT' })
  await store.close()
  const reopened = createProfileDataStore({ ...options, dataRoot: path.join(alias, 'not-yet-created/data') })
  t.after(() => reopened.close())
  assert.deepEqual(await reopened.readJson('index.json'), { cards: ['phone-card'] })
  await store.close() // An old idempotent close must not release the new owner.
  assert.throws(() => createProfileDataStore(options), { code: 'DSH_TAVERN_STORAGE_OWNER_CONFLICT' })
  await reopened.close()
  // Desktop storage adapters intentionally remain non-exclusive by default.
  const desktopOne = createProfileDataStore({ dataRoot })
  const desktopTwo = createProfileDataStore({ dataRoot })
  await desktopOne.writeJson('desktop.json', { ok: true })
  assert.deepEqual(await desktopTwo.readJson('desktop.json'), { ok: true })
  await Promise.all([desktopOne.close(), desktopTwo.close()])
})

test('close 等待已接收写入和排队更新，新调用拒绝，写失败后也正确释放', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tavern-owner-drain-'))
  const stores = []
  let entered, unblock = () => {}
  t.after(async () => {
    unblock()
    await Promise.all(stores.map(store => store.close()))
    await rm(root, { recursive: true, force: true })
  })
  const options = { dataRoot: root, mobileCapabilities: 'harmonyos-basic' }
  const store = createProfileDataStore(options)
  stores.push(store)
  await store.writeJson('count.json', { count: 0 })
  const ready = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  const first = store.updateJson('count.json', async value => { entered(); await gate; return { count: value.count + 1 } })
  const second = store.updateJson('count.json', value => ({ count: value.count + 1 }))
  await ready
  const closing = store.close()
  assert.equal(store.close(), closing)
  // Ownership stays reserved throughout draining, including through aliases.
  assert.throws(() => createProfileDataStore(options), { code: 'DSH_TAVERN_STORAGE_OWNER_CONFLICT' })
  for (const operation of [
    () => store.writeJson('late.json', {}), () => store.readJson('count.json'),
    () => store.version('count.json'), () => store.list('missing'),
    () => store.remove('count.json'), () => store.size('count.json'),
  ]) await assert.rejects(operation(), { code: 'DSH_TAVERN_STORAGE_CLOSED' })
  unblock()
  await Promise.all([first, second, closing])
  const reopened = createProfileDataStore(options)
  stores.push(reopened)
  assert.deepEqual(await reopened.readJson('count.json'), { count: 2 })
  assert.equal(await reopened.readJson('late.json'), undefined)
  const failed = reopened.updateJson('count.json', () => { throw new Error('updater failed') })
  const afterFailure = reopened.close()
  await assert.rejects(failed, /updater failed/)
  await afterFailure
  const third = createProfileDataStore(options)
  stores.push(third)
  assert.deepEqual(await third.readJson('count.json'), { count: 2 })
})

test('手机库通过实际存储 API 独立保存恢复，不读写旧桌面库', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'tavern-store-profile-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const desktop = createProfileDataStore({ dataRoot: resolveTavernDataRoot({ dshHome: home, env: {} }) })
  t.after(() => desktop.close())
  await desktop.writeJson('index.json', { cards: ['desktop'] })
  const options = { dataRoot: resolveTavernDataRoot({ dshHome: home, env: { DSH_TAVERN_DATA_PROFILE: 'tavern-mobile' } }), mobileCapabilities: 'harmonyos-basic' }
  const phone = createProfileDataStore(options)
  t.after(() => phone.close())
  assert.equal(await phone.readJson('index.json'), undefined)
  await phone.writeJson('index.json', { cards: ['phone'] })
  await phone.close()
  const reopened = createProfileDataStore(options)
  t.after(() => reopened.close())
  assert.deepEqual(await reopened.readJson('index.json'), { cards: ['phone'] })
  assert.deepEqual(await desktop.readJson('index.json'), { cards: ['desktop'] })
})

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createHash } from 'node:crypto'

import { createResourceMutationJournal } from '../tavern-plugin/lib/domain/resource-mutation-journal.js'

async function exists(target) {
  try { await readFile(target); return true } catch (error) { if (error?.code === 'ENOENT') return false; throw error }
}

test('资源事务用原始字节核对修改版本，失败不保存连带回执', async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'dsh-tavern-resource-cas-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const target=path.join(root,'card.json'),receipt=path.join(root,'receipt.json')
  const original='{"name":"same","meta":{"identity":"original"}}'
  const replacement='{"name":"same","meta":{"identity":"replacement"}}'
  const expectedDigest=createHash('sha256').update(original).digest('hex')
  await writeFile(target,replacement)
  const journal=createResourceMutationJournal({dataRoot:root})
  await assert.rejects(journal.run('reviewed card',async plan=>{
    await plan.write(receipt,'{}')
    await plan.write(target,'{"name":"changed"}',{expectedDigest,maxBytes:1024})
  }),{code:'MOBILE_RESOURCE_STALE'})
  assert.equal(await exists(receipt),false)
  assert.equal(await readFile(target,'utf8'),replacement)
})

for (const failAt of [1, 2, 3]) {
  test('崩溃发生在资源图第 ' + failAt + ' 次落盘后，重启完成整个新图', async function (t) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-tavern-resource-journal-'))
    t.after(async function () { await rm(root, { recursive: true, force: true }) })
    const oldPath = path.join(root, 'resources', 'cards', 'old.json')
    const newPath = path.join(root, 'resources', 'cards', 'new.json')
    const bindings = path.join(root, '.material-bindings.json')
    await mkdir(path.dirname(oldPath), { recursive: true })
    await writeFile(oldPath, '{"name":"old"}')
    await utimes(oldPath, 1600000000, 1600000000)
    await writeFile(bindings, '{"cards/old.json":"materials/story.txt"}')
    const crashing = createResourceMutationJournal({
      dataRoot: root,
      fault: async function ({ side, index }) {
        if (side === 'after' && index === failAt) {
          const error = new Error('simulated process death')
          error.code = 'DSH_TAVERN_SIMULATED_CRASH'
          throw error
        }
      }
    })

    await assert.rejects(crashing.run('rename-card', async function (plan) {
      await plan.move(oldPath, newPath)
      await plan.write(bindings, '{"cards/new.json":"materials/story.txt"}')
    }), /simulated process death/)

    await createResourceMutationJournal({ dataRoot: root }).recover()
    assert.equal(await exists(oldPath), false)
    assert.equal((await stat(newPath)).mtimeMs, 1600000000000)
    assert.equal(await readFile(newPath, 'utf8'), '{"name":"old"}')
    assert.equal(await readFile(bindings, 'utf8'), '{"cards/new.json":"materials/story.txt"}')
  })
}

test('普通写入异常回滚整个旧资源图', async function (t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-tavern-resource-journal-'))
  t.after(async function () { await rm(root, { recursive: true, force: true }) })
  const first = path.join(root, 'first.txt')
  const second = path.join(root, 'second.txt')
  await writeFile(first, 'before-a')
  await writeFile(second, 'before-b')
  await utimes(first, 1600000000, 1600000000)
  await utimes(second, 1600000001, 1600000001)
  let failed = false
  const journal = createResourceMutationJournal({
    dataRoot: root,
    fault: async function ({ side, index }) {
      if (!failed && side === 'after' && index === 2) { failed = true; throw new Error('ordinary failure') }
    }
  })

  await assert.rejects(journal.run('rewrite', async function (plan) {
    await plan.write(first, 'after-a')
    await plan.write(second, 'after-b')
  }), /ordinary failure/)

  assert.equal(await readFile(first, 'utf8'), 'before-a')
  assert.equal(await readFile(second, 'utf8'), 'before-b')
  assert.equal((await stat(first)).mtimeMs, 1600000000000)
  assert.equal((await stat(second)).mtimeMs, 1600000001000)
})

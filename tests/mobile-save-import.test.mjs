import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMobileSaveImport } from '../tavern-plugin/lib/domain/mobile-save-import.js'

const request = { requestId: 'request-1', ticket: '12345678-1234-4234-8234-123456789012', digest: 'a'.repeat(64), options: { title: 'Imported game' } }
const targets = { chatId: 'new-chat', sessionId: 'new-session', cardPath: 'cards/new-card.json' }
const code = name => ({ code: `TAVERN_MOBILE_IMPORT_${name}` })
const copy = value => JSON.parse(JSON.stringify(value))

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'mobile-import-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const journal = join(root, 'journal')
  await mkdir(journal)
  const store = {
    async read(id) { try { return JSON.parse(await readFile(join(journal, `${id}.json`), 'utf8')) } catch (e) { if (e.code === 'ENOENT') return null; throw e } },
    async write(id, record) {
      const temp = join(journal, `${id}.tmp`)
      const fd = await open(temp, 'w', 0o600)
      try { await fd.writeFile(JSON.stringify(record)); await fd.sync() } finally { await fd.close() }
      await rename(temp, join(journal, `${id}.json`))
      const dir = await open(journal, 'r')
      try { await dir.sync() } finally { await dir.close() }
    },
    async list() { return (await readdir(journal)).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)) }
  }
  const calls = []
  const options = {
    store,
    makeIds: () => { calls.push('makeIds'); return { ...targets } },
    validate: plan => { calls.push('validate'); assert.equal(plan.digest, request.digest); return { valid: true } },
    ...Object.fromEntries(['resources', 'history', 'native', 'publish'].map(stage => [stage, async plan => {
      calls.push(stage)
      const durable = await store.read(plan.requestId)
      assert.deepEqual(durable.targets, targets, 'intent must be durable before any effect')
      assert.equal(durable.phase, { resources: 'planned', history: 'resources', native: 'history', publish: 'native' }[stage])
      assert.equal(Object.isFrozen(plan.targets), true)
      await writeFile(join(root, stage), plan.requestId, { flag: 'wx' })
      return { created: stage }
    }])),
    async isPublished(plan) { calls.push('isPublished'); try { return await readFile(join(root, 'publish'), 'utf8') === plan.requestId } catch (e) { if (e.code === 'ENOENT') return false; throw e } },
    async cleanup(plan) {
      calls.push('cleanup')
      assert.deepEqual(Object.keys(plan).sort(), ['requestId', 'targets'])
      assert.deepEqual(plan.targets, targets)
      for (const stage of ['resources', 'history', 'native']) {
        try { if (await readFile(join(root, stage), 'utf8') === plan.requestId) await rm(join(root, stage)) } catch (e) { if (e.code !== 'ENOENT') throw e }
      }
      return { removedOwnTargets: true }
    }
  }
  return { root, store, calls, options, create: overrides => createMobileSaveImport({ ...options, ...overrides }) }
}

test('durable intent precedes every effect; phases and final result survive response loss/restart', async t => {
  const f = await fixture(t)
  const service = f.create()
  assert.deepEqual(f.calls, [], 'construction does not execute anything')
  const result = await service.commit(request)
  assert.equal(result.phase, 'completed')
  assert.deepEqual(result.targets, targets)
  assert.deepEqual(f.calls, ['makeIds', 'validate', 'resources', 'history', 'native', 'publish', 'isPublished'])
  assert.deepEqual(await service.query(request.requestId), result)
  const restarted = f.create()
  assert.deepEqual(await restarted.commit(copy(request)), result)
  assert.equal(f.calls.filter(call => call === 'publish').length, 1)
})

test('per-request serialization coalesces duplicates and rejects changed ticket/digest/options', async t => {
  const f = await fixture(t)
  const service = f.create()
  const first = { ...request, options: { z: 1, nested: { b: 2, a: 3 } } }
  const duplicate = { ...request, options: { nested: { a: 3, b: 2 }, z: 1 } }
  const [a, b] = await Promise.all([service.commit(first), service.commit(duplicate)])
  assert.deepEqual(a, b)
  for (const change of [{ ticket: '22345678-1234-4234-8234-123456789012' }, { digest: 'b'.repeat(64) }, { options: {} }]) {
    await assert.rejects(service.commit({ ...first, ...change }), code('CONFLICT'))
  }
  assert.equal(f.calls.filter(call => call === 'resources').length, 1)
  assert.equal(f.calls.filter(call => call === 'validate').length, 1)
})

test('validation rejection persists a tombstone, while malformed requests/targets never reserve an identity', async t => {
  const f = await fixture(t)
  await assert.rejects(f.create({ validate: () => { throw Error('private archive failure') } }).commit(request), code('VALIDATION'))
  const tombstone = await f.store.read(request.requestId)
  assert.equal(tombstone.phase, 'failed')
  assert.deepEqual(tombstone.summaries, { validate: { rejected: true } })
  assert.deepEqual(tombstone.failure, code('VALIDATION'))
  assert.deepEqual(tombstone.cleanup, { state: 'completed' })
  for (const bad of [{ path: '/old/game' }, { cardPath: 'cards/old.json' }, { requestId: '../outside' }]) {
    await assert.rejects(f.create().commit({ ...request, ...bad }), code('INVALID'))
  }
  let index = 0
  for (const cardPath of ['../old.json', '/old.json', 'cards/../old.json', 'https://host/card', 'cards\\old.json']) {
    const invalid = { ...request, requestId: 'invalid-target-' + index++ }
    await assert.rejects(f.create({ makeIds: () => ({ ...targets, cardPath }) }).commit(invalid), code('INVALID'))
    assert.equal(await f.store.read(invalid.requestId), null)
  }
  assert.deepEqual(await f.store.read(request.requestId), tombstone)
  assert.equal(f.calls.includes('resources'), false)
  assert.deepEqual(await f.store.list(), [request.requestId])
})

for (const boundary of ['resources', 'history', 'native']) {
  test(`failure after ${boundary} checks publication before cleanup and preserves old/source markers`, async t => {
    const f = await fixture(t)
    for (const name of ['old-chat', 'old-session', 'old-card', 'incoming.dshsave']) await writeFile(join(f.root, name), 'preserve')
    const service = f.create({ [boundary]: async plan => { await f.options[boundary](plan); throw Error('private callback detail') } })
    await assert.rejects(service.commit(request), code('FAILED'))
    const state = await service.query(request.requestId)
    assert.equal(state.phase, 'failed')
    assert.equal(state.failure.code, 'TAVERN_MOBILE_IMPORT_FAILED')
    assert.equal(state.cleanup.state, 'completed')
    assert.deepEqual(f.calls.slice(-2), ['isPublished', 'cleanup'])
    for (const name of ['old-chat', 'old-session', 'old-card', 'incoming.dshsave']) assert.equal(await readFile(join(f.root, name), 'utf8'), 'preserve')
    const before = [...f.calls]
    await assert.rejects(f.create().commit(request), code('FAILED'))
    assert.deepEqual(f.calls.filter(call => ['resources', 'history', 'native', 'publish'].includes(call)), before.filter(call => ['resources', 'history', 'native', 'publish'].includes(call)))
  })
}

test('publish succeeded before receipt: failed callback is reconciled to completed, never cleaned', async t => {
  const f = await fixture(t)
  const result = await f.create({ publish: async plan => { await f.options.publish(plan); throw Error('receipt lost') } }).commit(request)
  assert.equal(result.phase, 'completed')
  assert.equal(f.calls.includes('cleanup'), false)
  assert.deepEqual(await f.create().commit(request), result)
  assert.equal(f.calls.filter(call => call === 'publish').length, 1)
})

for (const boundary of ['planned', 'resources', 'history', 'native', 'published', 'completed']) {
  test(`restart recovers interruption at durable ${boundary} boundary without replaying effects`, async t => {
    const f = await fixture(t)
    let interrupted = false
    const store = { ...f.store, async write(id, record) {
      if (interrupted) throw Error('store offline after interruption')
      await f.store.write(id, record)
      if (record.phase === boundary) { interrupted = true; throw Error('receipt lost') }
    } }
    if (boundary === 'completed') assert.equal((await f.create({ store }).commit(request)).phase, 'completed')
    else await assert.rejects(f.create({ store }).commit(request), code('STORE'))
    const before = f.calls.filter(call => ['resources', 'history', 'native', 'publish'].includes(call))
    const restarted = f.create()
    const state = await restarted.recover(request.requestId)
    const published = ['published', 'completed'].includes(boundary)
    assert.equal(state.phase, published ? 'completed' : 'failed')
    if (!published) {
      assert.equal(state.failure.code, 'TAVERN_MOBILE_IMPORT_INTERRUPTED')
      assert.equal(state.cleanup.state, 'completed')
    } else assert.equal(f.calls.includes('cleanup'), false)
    assert.deepEqual(f.calls.filter(call => ['resources', 'history', 'native', 'publish'].includes(call)), before)
    assert.deepEqual(await restarted.recover(request.requestId), state)
  })
}

test('cleanup failure is durable and blocks automatic effect or cleanup retries', async t => {
  const f = await fixture(t)
  const service = f.create({ resources: () => { throw Error('failed') }, cleanup: () => { f.calls.push('cleanup-failed'); throw Error('cleanup failed') } })
  await assert.rejects(service.commit(request), code('CLEANUP'))
  const record = await service.query(request.requestId)
  assert.equal(record.phase, 'failed')
  assert.equal(record.cleanup.state, 'failed')
  const restarted = f.create()
  assert.deepEqual(await restarted.recover(request.requestId), record)
  await assert.rejects(restarted.commit(request), code('CLEANUP'))
  assert.equal(f.calls.includes('cleanup'), false)
  assert.equal(f.calls.filter(call => call === 'cleanup-failed').length, 1)
})

test('malformed persisted records are rejected without cleanup, effects, or pruning', async t => {
  const f = await fixture(t)
  const record = await f.create().commit(request)
  const badRecords = [
    { ...record, version: 999 }, { ...record, extra: 'unknown' }, { ...record, phase: 'pretend-completed' },
    { ...record, targets: { ...targets, cardPath: '../old-card' } },
    { ...record, request: { ...record.request, requestId: 'different-request' } },
    { ...record, phase: 'failed', failure: null },
    { ...record, summaries: { validate: null, native: {} } },
    { ...record, cleanup: { state: 'unknown' } }
  ]
  const before = [...f.calls]
  for (const bad of badRecords) {
    await f.store.write(request.requestId, bad)
    await assert.rejects(f.create().recover(request.requestId), code('RECORD'))
    await assert.rejects(f.create().query(request.requestId), code('RECORD'))
    await assert.rejects(f.create().commit(request), code('RECORD'))
    assert.deepEqual(await f.store.read(request.requestId), bad)
  }
  assert.deepEqual(f.calls, before)
})

test('recoverAll reads request IDs, serializes recovery, keeps all records and never reexecutes stages', async t => {
  const f = await fixture(t)
  const completed = await f.create().commit(request)
  const plannedId = 'request-2'
  await f.store.write(plannedId, { ...completed, request: { ...completed.request, requestId: plannedId },
    phase: 'planned', summaries: { validate: null } })
  const service = f.create({ cleanup: async () => ({ removed: true }) })
  const before = f.calls.filter(call => ['resources', 'history', 'native', 'publish'].includes(call))
  assert.deepEqual((await service.recoverAll()).sort(), ['request-1', 'request-2'])
  assert.equal((await service.query(plannedId)).phase, 'failed')
  assert.equal((await service.query(request.requestId)).phase, 'completed')
  assert.deepEqual(f.calls.filter(call => ['resources', 'history', 'native', 'publish'].includes(call)), before)
  assert.deepEqual((await f.store.list()).sort(), ['request-1', 'request-2'])
  assert.equal(await service.query('missing'), null)
  assert.equal(await service.recover('missing'), null)
})

test('unknown publication blocks cleanup and effects until explicit recovery can establish publication', async t => {
  const f = await fixture(t)
  const service = f.create({ isPublished: () => { throw Error('private index unavailable') } })
  await assert.rejects(service.commit(request), code('PUBLICATION_UNKNOWN'))
  const uncertain = await service.query(request.requestId)
  assert.equal(uncertain.phase, 'failed')
  assert.equal(uncertain.cleanup.state, 'blocked')
  assert.equal(f.calls.includes('cleanup'), false)
  const recovered = await f.create().recover(request.requestId)
  assert.equal(recovered.phase, 'completed')
  assert.equal(f.calls.includes('cleanup'), false)
  assert.equal(f.calls.filter(call => call === 'publish').length, 1)
})

test('a later publication-probe outage never clears the durable cleanup-failed retry block', async t => {
  const f = await fixture(t)
  const service = f.create({ resources: () => { throw Error('failed') }, cleanup: () => { throw Error('failed cleanup') } })
  await assert.rejects(service.commit(request), code('CLEANUP'))
  const failed = await service.query(request.requestId)
  await f.create({ isPublished: () => { throw Error('probe unavailable') } }).recover(request.requestId)
  assert.deepEqual(await f.create().recover(request.requestId), failed)
  assert.equal(f.calls.includes('cleanup'), false)
})

test('publication receipt alone cannot complete; nonboolean probes fail closed', async t => {
  const f = await fixture(t)
  await assert.rejects(f.create({ isPublished: () => false }).commit(request), code('NOT_PUBLISHED'))
  assert.equal((await f.create().query(request.requestId)).phase, 'failed')
  const before = f.calls.filter(call => call === 'publish').length
  const record = await f.create({ isPublished: () => ({ visible: true }) }).recover(request.requestId)
  assert.equal(record.phase, 'failed')
  assert.equal(f.calls.filter(call => call === 'publish').length, before)
})

test('exclusive side effects and ownership-aware cleanup preserve colliding preexisting data', async t => {
  const f = await fixture(t)
  await writeFile(join(f.root, 'resources'), 'old-owner')
  await assert.rejects(f.create().commit(request), code('FAILED'))
  assert.equal(await readFile(join(f.root, 'resources'), 'utf8'), 'old-owner')
  assert.equal((await f.create().query(request.requestId)).phase, 'failed')
})

for (const boundary of ['resources', 'history', 'native', 'publish']) {
  test(`restart reconciles ${boundary} side effect with no durable receipt`, async t => {
    const f = await fixture(t)
    let offline = false
    const store = { ...f.store, async write(id, record) {
      if (offline) throw Error('process storage stopped')
      await f.store.write(id, record)
    } }
    const service = f.create({ store, [boundary]: async plan => {
      await f.options[boundary](plan)
      offline = true
      throw Error('interruption after effect, before receipt')
    } })
    await assert.rejects(service.commit(request), code('STORE'))
    const durable = await f.store.read(request.requestId)
    assert.equal(durable.phase, { resources: 'planned', history: 'resources', native: 'history', publish: 'native' }[boundary])
    const before = f.calls.filter(call => ['resources', 'history', 'native', 'publish'].includes(call))
    const result = await f.create().recover(request.requestId)
    assert.equal(result.phase, boundary === 'publish' ? 'completed' : 'failed')
    assert.deepEqual(f.calls.filter(call => ['resources', 'history', 'native', 'publish'].includes(call)), before)
    if (boundary === 'publish') assert.equal(f.calls.includes('cleanup'), false)
    else assert.deepEqual(f.calls.slice(-2), ['isPublished', 'cleanup'])
  })
}

test('query/recover serialize behind an in-flight commit while unrelated IDs remain readable', async t => {
  const f = await fixture(t)
  let release, entered
  const blocked = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  const service = f.create({ resources: async plan => { const summary = await f.options.resources(plan); entered(); await blocked; return summary } })
  const committing = service.commit(request)
  await started
  let queried = false
  const querying = service.query(request.requestId).then(value => { queried = true; return value })
  const recovering = service.recover(request.requestId)
  assert.equal(await service.query('missing'), null)
  assert.equal(queried, false)
  release()
  const [committed, queriedRecord, recovered] = await Promise.all([committing, querying, recovering])
  assert.deepEqual(queriedRecord, committed)
  assert.deepEqual(recovered, committed)
  assert.equal(f.calls.includes('cleanup'), false)
})

test('parameters and summaries are bounded JSON, not accessors, sparse arrays or ignored array properties', async t => {
  const f = await fixture(t)
  const odd = ['x']; odd.extra = 'ignored by JSON.stringify'
  const sparse = new Array(2); sparse[1] = 'x'
  const getter = {}; Object.defineProperty(getter, 'path', { enumerable: true, get() { assert.fail('getter evaluated') } })
  for (const options of [{ value: odd }, { value: sparse }, getter, { title: 'x'.repeat(20000) }, { fn: () => {} }]) {
    await assert.rejects(f.create().commit({ ...request, options }), code('INVALID'))
  }
  assert.deepEqual(f.calls, [])
  assert.deepEqual(await f.store.list(), [])
  await assert.rejects(f.create({ validate: () => ({ data: 'x'.repeat(20000) }) }).commit(request), code('VALIDATION'))
  assert.deepEqual(await f.store.list(), [request.requestId])
  assert.deepEqual((await f.store.read(request.requestId)).summaries, { validate: { rejected: true } })
})

test('an oversized aggregate receipt recovers using the last valid durable plan, not invalid callback output', async t => {
  const f = await fixture(t)
  const overrides = Object.fromEntries(['resources', 'history', 'native'].map(stage => [stage, async plan => {
    await f.options[stage](plan)
    return { items: Array(1500).fill(0) }
  }]))
  const service = f.create(overrides)
  await assert.rejects(service.commit(request), code('RECORD'))
  const record = await service.query(request.requestId)
  assert.equal(record.phase, 'failed')
  assert.equal(record.cleanup.state, 'completed')
  assert.equal(f.calls.includes('publish'), false)
})

test('validation tombstone is queryable across restart, binds parameters and never probes publication or cleans foreign resources', async t => {
  const f = await fixture(t)
  await mkdir(join(f.root,'cards'))
  const foreign = join(f.root,targets.cardPath)
  await writeFile(foreign,'FOREIGN_RESOURCE')
  let validations = 0
  const service = f.create({ validate: () => { validations++; throw Error('expired ticket or conflict') } })
  const rejected = await Promise.allSettled([service.commit(request),service.commit(copy(request))])
  for (const result of rejected) { assert.equal(result.status,'rejected'); assert.equal(result.reason.code,'TAVERN_MOBILE_IMPORT_VALIDATION') }
  const record = await service.query(request.requestId)
  assert.equal(record.phase,'failed')
  assert.deepEqual(record.summaries,{validate:{rejected:true}})
  assert.equal(validations,1)
  const callsBefore = [...f.calls]
  const unexpected = () => { f.calls.push('unexpected-effect'); throw Error('must not execute') }
  const restarted = f.create({makeIds:unexpected,validate:unexpected,resources:unexpected,history:unexpected,native:unexpected,publish:unexpected,
    isPublished:unexpected,cleanup:async()=>{await rm(foreign);unexpected()}})
  assert.deepEqual(await restarted.query(request.requestId),record)
  assert.deepEqual(await restarted.recover(request.requestId),record)
  assert.deepEqual(await restarted.recoverAll(),[request.requestId])
  await assert.rejects(restarted.commit(copy(request)),code('VALIDATION'))
  for (const changes of [{digest:'b'.repeat(64)},{ticket:'22345678-1234-4234-8234-123456789012'},{options:{title:'different'}}]) {
    await assert.rejects(restarted.commit({...request,...changes}),code('CONFLICT'))
  }
  assert.deepEqual(f.calls,callsBefore)
  assert.equal(await readFile(foreign,'utf8'),'FOREIGN_RESOURCE')
})

for (const persisted of [false,true]) test(`validation tombstone store failure ${persisted?'after durable write':'before write'} remains STORE uncertainty`, async t => {
  const f=await fixture(t)
  const store={...f.store,async write(id,value){
    assert.equal(value.phase,'failed');assert.deepEqual(value.summaries,{validate:{rejected:true}})
    if(persisted)await f.store.write(id,value)
    throw Error('private storage failure')
  }}
  const service=f.create({store,validate:()=>{throw Error('validation rejected')}})
  await assert.rejects(service.commit(request),code('STORE'))
  assert.equal(f.calls.includes('resources'),false)
  assert.equal(f.calls.includes('cleanup'),false)
  assert.equal(f.calls.includes('isPublished'),false)
  const record=await service.query(request.requestId)
  if(persisted){
    assert.equal(record.phase,'failed')
    const restarted=f.create({validate:()=>assert.fail('must not validate again')})
    await assert.rejects(restarted.commit(request),code('VALIDATION'))
    assert.deepEqual(await restarted.query(request.requestId),record)
  }else assert.equal(record,null) // no fabricated durable outcome
})

test('reserved rejection marker is accepted only as an exact terminal no-effects tombstone', async t => {
  const f=await fixture(t)
  await assert.rejects(f.create({validate:()=>{throw Error('rejected')}}).commit(request),code('VALIDATION'))
  const record=await f.store.read(request.requestId)
  for(const change of [
    {phase:'completed',failure:null,cleanup:{state:'not-needed'}},
    {cleanup:{state:'pending'}},
    {failure:{code:'TAVERN_MOBILE_IMPORT_FAILED'}},
    {summaries:{validate:{rejected:true},resources:null}},
    {summaries:{validate:{rejected:true,untrusted:true}}}
  ]){
    await f.store.write(request.requestId,{...record,...change})
    await assert.rejects(f.create().query(request.requestId),code('RECORD'))
    await assert.rejects(f.create().recover(request.requestId),code('RECORD'))
  }
  assert.equal(f.calls.includes('cleanup'),false)
  assert.equal(f.calls.includes('isPublished'),false)
})

test('unreadable request state stays STORE uncertainty and does not start validation or reserve a fake result', async t => {
  const f=await fixture(t)
  const service=f.create({store:{...f.store,read:async()=>{throw Error('read unavailable')}}})
  await assert.rejects(service.commit(request),code('STORE'))
  await assert.rejects(service.query(request.requestId),code('STORE'))
  await assert.rejects(service.recover(request.requestId),code('STORE'))
  assert.deepEqual(f.calls,[])
  assert.deepEqual(await f.store.list(),[])
})

test('pure record validator accepts a detached atomic snapshot without coordinator locks or callbacks',async t=>{
 const f=await fixture(t)
 const record=await f.create().commit(request)
 const {validateMobileSaveImportRecord}=await import('../tavern-plugin/lib/domain/mobile-save-import.js')
 assert.equal(typeof validateMobileSaveImportRecord,'function')
 const calls=[...f.calls]
 const valid=validateMobileSaveImportRecord(record,request.requestId)
 assert.deepEqual(valid,record);assert.notEqual(valid,record)
 valid.targets.cardPath='cards/mutated.json'
 assert.equal(record.targets.cardPath,targets.cardPath)
 assert.throws(()=>validateMobileSaveImportRecord(record,'different'),code('RECORD'))
 assert.throws(()=>validateMobileSaveImportRecord({...record,extra:true},request.requestId),code('RECORD'))
 assert.deepEqual(f.calls,calls)
})

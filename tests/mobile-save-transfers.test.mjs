import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createMobileSaveTransfers } from '../tavern-plugin/lib/domain/mobile-save-transfers.js'

const auth = { allowed: true }
const authorize = context => context === auth
async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mobile-transfers-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, service: createMobileSaveTransfers({ root, authorize, ...options }) }
}

test('authenticated chunked upload publishes durable byte count and SHA256 without exposing a path', async t => {
  const { root, service } = await fixture(t)
  const ticket = await service.createUpload(auth)
  assert.match(ticket, /^[0-9a-f-]{36}$/)
  const result = await service.receive(ticket, Readable.from([Buffer.from('a'), Buffer.from('bc')]), auth)
  assert.equal(result.phase, 'ready')
  assert.equal(result.bytes, 3)
  assert.equal(result.total, 3)
  assert.equal(result.sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal('path' in result, false)
  const restarted = createMobileSaveTransfers({ root, authorize })
  assert.equal((await restarted.status(ticket, auth)).phase, 'ready')
  const { stream } = await restarted.openUpload(ticket, auth)
  assert.equal(await read(stream), 'abc')
})
async function read(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks).toString()
}

const code = suffix => ({ code: `TAVERN_MOBILE_TRANSFER_${suffix}` })
test('authorization fails closed before ticket lookup or reading input and never persists auth', async t => {
  const { service, root } = await fixture(t)
  const ticket = await service.createUpload(auth)
  await assert.rejects(service.createUpload({ secret: 'DO-NOT-STORE' }), code('AUTH'))
  await assert.rejects(service.status('../outside', null), code('AUTH'))
  let readInput = false
  const input = Readable.from((async function* () { readInput = true; yield Buffer.from('x') })())
  await assert.rejects(service.receive(ticket, input, null), code('AUTH'))
  input.destroy()
  assert.equal(readInput, false)
  assert.equal((await service.status(ticket, auth)).phase, 'pending')
  const { readFile, readdir } = await import('node:fs/promises')
  for (const name of await readdir(root)) assert.equal((await readFile(join(root, name), 'utf8')).includes('DO-NOT-STORE'), false)
  const denied = createMobileSaveTransfers({ root, authorize: () => { throw Error('secret') } })
  await assert.rejects(denied.status(ticket, auth), code('AUTH'))
  assert.throws(() => createMobileSaveTransfers({ root }), code('INVALID'))
})

test('tiny maxBytes seam enforces the 50MiB ceiling before writing an oversize chunk', async t => {
  const { service, root } = await fixture(t, { maxBytes: 3 })
  const exact = await service.createUpload(auth)
  await service.receive(exact, Readable.from([Buffer.from('a'), Buffer.from('bc')]), auth)
  const ticket = await service.createUpload(auth)
  await assert.rejects(service.receive(ticket, Readable.from([Buffer.from('ab'), Buffer.from('cd')]), auth), code('LIMIT'))
  const state = await service.status(ticket, auth)
  assert.equal(state.phase, 'failed')
  assert.equal(state.bytes, 2)
  assert.equal('total' in state, false)
  const { access } = await import('node:fs/promises')
  await assert.rejects(access(join(root, `${ticket}.bin`)), { code: 'ENOENT' })
  assert.throws(() => createMobileSaveTransfers({ root, authorize, maxBytes: 50 * 1024 * 1024 + 1 }), code('INVALID'))
})

test('aborted and incomplete HTTP bodies fail without retaining a partial or publishing ready', async t => {
  const { service, root } = await fixture(t)
  const ticket = await service.createUpload(auth)
  const broken = Readable.from((async function* () { yield Buffer.from('a'); throw Error('sensitive transport failure') })())
  await assert.rejects(service.receive(ticket, broken, auth), code('ABORTED'))
  assert.equal((await service.status(ticket, auth)).phase, 'failed')
  const { access } = await import('node:fs/promises')
  await assert.rejects(access(join(root, `${ticket}.bin`)), { code: 'ENOENT' })
  const incomplete = Readable.from([Buffer.from('abc')])
  incomplete.complete = false
  const next = await service.createUpload(auth)
  await assert.rejects(service.receive(next, incomplete, auth), code('ABORTED'))
})

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail('timed out waiting for observable transfer state')
}

test('cancellation interrupts a stalled upload and is durable; repeated receive cannot overwrite', async t => {
  const { service, root } = await fixture(t)
  const ticket = await service.createUpload(auth)
  const { PassThrough } = await import('node:stream')
  const request = new PassThrough()
  const receiving = service.receive(ticket, request, auth)
  const rejected = assert.rejects(receiving, code('CANCELLED'))
  request.write(Buffer.from('abc'))
  await until(async () => (await service.status(ticket, auth)).bytes === 3)
  await assert.rejects(service.cancel(ticket, null), code('AUTH'))
  await assert.rejects(service.receive(ticket, Readable.from([]), auth), code('STATE'))
  assert.equal((await service.cancel(ticket, auth)).phase, 'cancelled')
  await rejected
  assert.equal(request.destroyed, true)
  assert.equal((await service.cancel(ticket, auth)).phase, 'cancelled')
  const restarted = createMobileSaveTransfers({ root, authorize })
  assert.equal((await restarted.status(ticket, auth)).phase, 'cancelled')
  const { access } = await import('node:fs/promises')
  await assert.rejects(access(join(root, `${ticket}.bin`)), { code: 'ENOENT' })
})

test('download tickets own their files, reject paths/URLs, enforce direction and require auth', async t => {
  const { service } = await fixture(t)
  const ticket = await service.createDownload({ bytes: Buffer.from('abc'), filename: '旅程.dshsave' }, auth)
  for (const [method, args] of [['openDownload', [ticket]], ['openUpload', [ticket]], ['status', [ticket]],
    ['cancel', [ticket]], ['createDownload', [{ bytes: Buffer.from('x'), filename: 'x.dshsave' }]]]) {
    await assert.rejects(service[method](...args, null), code('AUTH'))
  }
  const download = await service.openDownload(ticket, auth)
  assert.equal(download.filename, '旅程.dshsave')
  assert.equal(download.total, 3)
  assert.equal(await read(download.stream), 'abc')
  // Storage readiness is NOT a claim that HTTP delivered or import committed.
  assert.equal((await service.status(ticket, auth)).phase, 'ready')
  await assert.rejects(service.openUpload(ticket, auth), code('DIRECTION'))
  await assert.rejects(service.receive(ticket, Readable.from([]), auth), code('DIRECTION'))
  const upload = await service.createUpload(auth)
  await assert.rejects(service.openDownload(upload, auth), code('DIRECTION'))
  for (const filename of ['../a.dshsave', '/a.dshsave', 'https://host/a.dshsave', 'a.txt', 'a\r\n.dshsave', 'C:\\a.dshsave']) {
    await assert.rejects(service.createDownload({ bytes: Buffer.from('x'), filename }, auth), code('INVALID'))
  }
  for (const value of ['../file', 'https://host/x', '/tmp/x']) await assert.rejects(service.openDownload(value, auth), code('INVALID'))
  await service.cancel(ticket, auth)
  await assert.rejects(service.openDownload(ticket, auth), code('STATE'))
})

test('expiry terminates a stalled writer, deletes its bytes, and survives restart', async t => {
  let time = 1000
  const { service, root } = await fixture(t, { now: () => time })
  const ticket = await service.createUpload(auth)
  assert.equal((await service.status(ticket, auth)).expiresAt, 901000)
  const { PassThrough } = await import('node:stream')
  const request = new PassThrough()
  const result = service.receive(ticket, request, auth)
  const rejected = assert.rejects(result, code('EXPIRED'))
  request.write(Buffer.from('abc'))
  await until(async () => (await service.status(ticket, auth)).bytes === 3)
  time = 901000
  assert.equal((await service.status(ticket, auth)).phase, 'expired')
  await rejected
  await assert.rejects(service.openUpload(ticket, auth), code('EXPIRED'))
  const restarted = createMobileSaveTransfers({ root, authorize, now: () => time })
  assert.equal((await restarted.status(ticket, auth)).phase, 'expired')
})

test('restart marks a killed upload failed and removes only its own partial', async t => {
  const { root, service } = await fixture(t)
  const { writeFile, readFile, access } = await import('node:fs/promises')
  await writeFile(join(root, 'unrelated.bin'), 'preserve')
  const pending = await service.createUpload(auth)
  const { spawn } = await import('node:child_process')
  const { once } = await import('node:events')
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createMobileSaveTransfers } from ${JSON.stringify(new URL('../tavern-plugin/lib/domain/mobile-save-transfers.js', import.meta.url).href)};
    import { PassThrough } from 'node:stream';
    const service = createMobileSaveTransfers({ root: ${JSON.stringify(root)}, authorize: () => true });
    const ticket = await service.createUpload();
    const request = new PassThrough();
    service.receive(ticket, request).catch(() => {});
    request.write(Buffer.from('partial'));
    setInterval(async () => {
      if ((await service.status(ticket)).bytes === 7) console.log(ticket);
    }, 10);
  `], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => child.kill('SIGKILL'))
  const ticket = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('child startup timeout')), 5000)
    child.stdout.once('data', data => { clearTimeout(timer); resolve(data.toString().trim().split('\n')[0]) })
    child.once('error', reject)
    child.once('exit', () => { clearTimeout(timer); reject(Error('child exited before writing')) })
  })
  const exit = once(child, 'exit')
  child.kill('SIGKILL')
  await exit
  const restarted = createMobileSaveTransfers({ root, authorize })
  const state = await restarted.status(ticket, auth)
  assert.equal(state.phase, 'failed')
  assert.equal(state.errorCode, 'TAVERN_MOBILE_TRANSFER_INTERRUPTED')
  await assert.rejects(access(join(root, `${ticket}.bin`)), { code: 'ENOENT' })
  assert.equal(await readFile(join(root, 'unrelated.bin'), 'utf8'), 'preserve')
  assert.equal((await restarted.status(pending, auth)).phase, 'pending')
})

test('ready upload remains available for retry until the caller acknowledges committed import', async t => {
  const { service, root } = await fixture(t)
  const ticket = await service.createUpload(auth)
  await service.receive(ticket, Readable.from([Buffer.from('abc')]), auth)
  for (let i = 0; i < 2; i++) assert.equal(await read((await service.openUpload(ticket, auth)).stream), 'abc')
  await assert.rejects(service.markImported(ticket, null), code('AUTH'))
  assert.equal((await service.markImported(ticket, auth)).phase, 'imported')
  assert.equal((await service.markImported(ticket, auth)).phase, 'imported')
  await assert.rejects(service.openUpload(ticket, auth), code('STATE'))
  const restarted = createMobileSaveTransfers({ root, authorize })
  assert.equal((await restarted.status(ticket, auth)).phase, 'imported')
  const { access } = await import('node:fs/promises')
  await assert.rejects(access(join(root, `${ticket}.bin`)), { code: 'ENOENT' })
})

test('restart fails a damaged ready file rather than exposing false ready metadata', async t => {
  const { service, root } = await fixture(t)
  const ticket = await service.createDownload({ bytes: Buffer.from('abc'), filename: 'x.dshsave' }, auth)
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(root, `${ticket}.bin`), 'xyz') // same size, different digest
  const restarted = createMobileSaveTransfers({ root, authorize })
  const state = await restarted.status(ticket, auth)
  assert.equal(state.phase, 'failed')
  assert.equal(state.errorCode, 'TAVERN_MOBILE_TRANSFER_IO')
  await assert.rejects(restarted.openDownload(ticket, auth), code('STATE'))
})

test('an early request error during durable setup is handled without an uncaught error or ready state', async t => {
  const { service } = await fixture(t)
  const ticket = await service.createUpload(auth)
  const { PassThrough } = await import('node:stream')
  const request = new PassThrough()
  const result = service.receive(ticket, request, auth)
  queueMicrotask(() => request.destroy(Error('private transport detail')))
  await assert.rejects(result, code('ABORTED'))
  assert.equal((await service.status(ticket, auth)).phase, 'failed')
})

test('cancel closes an open download handle and expiry removes a ready file on restart', async t => {
  let time = 10
  const { root, service } = await fixture(t, { now: () => time })
  const ticket = await service.createDownload({ bytes: Buffer.from('abc'), filename: 'x.dshsave' }, auth)
  const { stream } = await service.openDownload(ticket, auth)
  await service.cancel(ticket, auth)
  assert.equal(stream.destroyed, true)
  const expiring = await service.createDownload({ bytes: Buffer.from('xyz'), filename: 'y.dshsave' }, auth)
  time += 15 * 60 * 1000
  const restarted = createMobileSaveTransfers({ root, authorize, now: () => time })
  assert.equal((await restarted.status(expiring, auth)).phase, 'expired')
  await assert.rejects(restarted.openDownload(expiring, auth), code('EXPIRED'))
  const { access } = await import('node:fs/promises')
  await assert.rejects(access(join(root, `${expiring}.bin`)), { code: 'ENOENT' })
})

test('exclusive upload files never overwrite or delete an unexpected preexisting file', async t => {
  const { service, root } = await fixture(t)
  const ticket = await service.createUpload(auth)
  const pending = await service.status(ticket, auth)
  assert.equal(pending.bytes, 0)
  assert.equal('total' in pending, false)
  assert.equal('percent' in pending, false)
  const { writeFile, readFile } = await import('node:fs/promises')
  await writeFile(join(root, `${ticket}.bin`), 'keep')
  await assert.rejects(service.receive(ticket, Readable.from([Buffer.from('replace')]), auth), code('IO'))
  await service.cancel(ticket, auth)
  assert.equal(await readFile(join(root, `${ticket}.bin`), 'utf8'), 'keep')
  await assert.rejects(service.status('12345678-1234-4234-8234-123456789012', auth), code('NOT_FOUND'))
})

test('default bound is exactly 50MiB and authorization must return exactly true', async t => {
  const { MOBILE_SAVE_TRANSFER_MAX_BYTES, MOBILE_SAVE_TRANSFER_TTL_MS } = await import('../tavern-plugin/lib/domain/mobile-save-transfers.js')
  assert.equal(MOBILE_SAVE_TRANSFER_MAX_BYTES, 52428800)
  assert.equal(MOBILE_SAVE_TRANSFER_TTL_MS, 900000)
  const { service, root } = await fixture(t, { maxBytes: 3 })
  await assert.rejects(service.createDownload({ bytes: Buffer.from('1234'), filename: 'x.dshsave' }, auth), code('LIMIT'))
  const closed = createMobileSaveTransfers({ root, authorize: async () => ({ accepted: true }) })
  await assert.rejects(closed.createUpload(auth), code('AUTH'))
})

test('download reads only its published byte range, including empty artifacts', async t => {
  const { service, root } = await fixture(t)
  const ticket = await service.createDownload({ bytes: Buffer.from('abc'), filename: 'x.dshsave' }, auth)
  const result = await service.openDownload(ticket, auth)
  const { appendFile } = await import('node:fs/promises')
  await appendFile(join(root, `${ticket}.bin`), 'unpublished')
  assert.equal(await read(result.stream), 'abc')
  const empty = await service.createDownload({ bytes: Buffer.alloc(0), filename: 'empty.dshsave' }, auth)
  assert.equal(await read((await service.openDownload(empty, auth)).stream), '')
})

test('close is idempotent, rejects every new transfer call, and preserves ready artifacts for the next owner', async t => {
  const { service, root } = await fixture(t)
  const uploaded = await service.createUpload(auth)
  await service.receive(uploaded, Readable.from([Buffer.from('abc')]), auth)
  const downloaded = await service.createDownload({ bytes: Buffer.from('xyz'), filename: 'x.dshsave' }, auth)
  const { readFile } = await import('node:fs/promises')
  const before = await readFile(join(root, `${uploaded}.json`), 'utf8')
  const closing = service.close()
  assert.equal(service.close(), closing)
  for (const [method, args] of [
    ['createUpload', [auth]], ['createDownload', [{ bytes: Buffer.from('x'), filename: 'x.dshsave' }, auth]],
    ['receive', [uploaded, Readable.from([]), auth]], ['openUpload', [uploaded, auth]],
    ['openDownload', [downloaded, auth]], ['status', [uploaded, auth]], ['cancel', [uploaded, auth]],
    ['markImported', [uploaded, auth]], ['status', ['invalid', null]]
  ]) await assert.rejects(service[method](...args), code('CLOSED'))
  await closing
  assert.equal(await readFile(join(root, `${uploaded}.json`), 'utf8'), before)
  const restarted = createMobileSaveTransfers({ root, authorize })
  t.after(() => restarted.close())
  assert.equal(await read((await restarted.openUpload(uploaded, auth)).stream), 'abc')
  assert.equal(await read((await restarted.openDownload(downloaded, auth)).stream), 'xyz')
})

test('close waits for active request destruction and writer closure without deleting persisted bytes', async t => {
  const { service, root } = await fixture(t)
  const { PassThrough } = await import('node:stream')
  let releaseDestroy, destroyed
  const destroying = new Promise(resolve => { destroyed = resolve })
  const request = new PassThrough({ destroy(error, callback) {
    releaseDestroy = () => callback(error)
    destroyed()
  } })
  const ticket = await service.createUpload(auth)
  const outcome = service.receive(ticket, request, auth).then(() => 'ready', error => error.code)
  request.write(Buffer.from('abc'))
  await until(async () => (await service.status(ticket, auth)).bytes === 3)
  let closed = false
  const closing = service.close().then(() => { closed = true })
  await destroying
  await new Promise(resolve => setImmediate(resolve))
  const returnedBeforeWriterClosed = closed
  releaseDestroy()
  await closing
  const result = await outcome
  assert.equal(returnedBeforeWriterClosed, false)
  assert.equal(result, 'TAVERN_MOBILE_TRANSFER_CLOSED')
  assert.equal(request.closed, true)
  const { readFile } = await import('node:fs/promises')
  assert.equal(JSON.parse(await readFile(join(root, `${ticket}.json`), 'utf8')).phase, 'receiving')
  assert.equal(await readFile(join(root, `${ticket}.bin`), 'utf8'), 'abc')
  const restarted = createMobileSaveTransfers({ root, authorize })
  t.after(() => restarted.close())
  assert.equal((await restarted.status(ticket, auth)).phase, 'failed')
})

test('close destroys and closes active upload/download read handles while leaving ready records intact', async t => {
  const { service, root } = await fixture(t)
  const upload = await service.createUpload(auth)
  await service.receive(upload, Readable.from([Buffer.from('abc')]), auth)
  const download = await service.createDownload({ bytes: Buffer.from('xyz'), filename: 'x.dshsave' }, auth)
  const a = await service.openUpload(upload, auth)
  const b = await service.openDownload(download, auth)
  await service.close()
  assert.equal(a.stream.closed, true)
  assert.equal(b.stream.closed, true)
  const { readFile } = await import('node:fs/promises')
  for (const ticket of [upload, download]) assert.equal(JSON.parse(await readFile(join(root, `${ticket}.json`), 'utf8')).phase, 'ready')
})

test('closed owner cannot expire or mutate a restored backend root when its former deadline passes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let oldTime = 1000
  const { service, root } = await fixture(t, { now: () => oldTime })
  const ticket = await service.createDownload({ bytes: Buffer.from('abc'), filename: 'x.dshsave' }, auth)
  await service.close()
  const next = createMobileSaveTransfers({ root, authorize, now: () => 1000 })
  t.after(() => next.close())
  const restored = await next.status(ticket, auth)
  const { readFile } = await import('node:fs/promises')
  const before = await readFile(join(root, `${ticket}.json`), 'utf8')
  oldTime = restored.expiresAt
  t.mock.timers.tick(15 * 60 * 1000 + 1)
  // Drain callbacks and per-ticket lock continuations without a mocked timeout.
  for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(await readFile(join(root, `${ticket}.json`), 'utf8'), before)
  assert.equal(await read((await next.openDownload(ticket, auth)).stream), 'abc')
  await service.close() // an old disposer repeated AFTER handoff is inert too
  assert.equal((await next.status(ticket, auth)).phase, 'ready')
})

test('close drains calls awaiting authorization and does not let them create files after handoff', async t => {
  let release, entered
  const gate = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  const { service, root } = await fixture(t, { authorize: async () => { entered(); await gate; return true } })
  const creating = service.createDownload({ bytes: Buffer.from('abc'), filename: 'x.dshsave' }, auth)
  const rejected = assert.rejects(creating, code('CLOSED'))
  await started
  let closed = false
  const closing = service.close().then(() => { closed = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closed, false)
  release()
  await Promise.all([closing, rejected])
  const { readdir } = await import('node:fs/promises')
  assert.deepEqual(await readdir(root), [])
})

test('close during initialization is awaitable and leaves persisted ready bytes alone', async t => {
  const { service, root } = await fixture(t)
  const ticket = await service.createDownload({ bytes: Buffer.from('abc'), filename: 'x.dshsave' }, auth)
  await service.close()
  const next = createMobileSaveTransfers({ root, authorize })
  await next.close()
  const { readFile } = await import('node:fs/promises')
  assert.equal(JSON.parse(await readFile(join(root, `${ticket}.json`), 'utf8')).phase, 'ready')
  assert.equal(await readFile(join(root, `${ticket}.bin`), 'utf8'), 'abc')
})

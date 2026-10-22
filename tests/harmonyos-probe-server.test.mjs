import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import net from 'node:net';
import { runInNewContext } from 'node:vm';
import fs from 'node:fs';

const moduleURL = new URL('../harmonyos/probe/entry/src/main/resources/rawfile/node-runtime/probe-server.cjs', import.meta.url);
const script = fileURLToPath(moduleURL);
const require = createRequire(import.meta.url);

function frame(text, { opcode = 1, fin = true, masked = true } = {}) {
  const payload = Buffer.isBuffer(text) ? text : Buffer.from(text);
  const extended = payload.length >= 126;
  const header = Buffer.alloc(extended ? 4 : 2);
  header[0] = (fin ? 0x80 : 0) | opcode;
  header[1] = (masked ? 0x80 : 0) | (extended ? 126 : payload.length);
  if (extended) header.writeUInt16BE(payload.length, 2);
  if (!masked) return Buffer.concat([header, payload]);
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  return Buffer.concat([header, mask, Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]))]);
}

async function websocket(t, url, { tail = Buffer.alloc(0), headers = '', route = '/ws', host = true } = {}) {
  const target = new URL(url);
  const socket = net.connect(Number(target.port), target.hostname);
  t.after(() => socket.destroy());
  const items = [];
  const waiting = [];
  let buffer = Buffer.alloc(0);
  let handshake = false;
  let ended = false;
  function deliver(item) {
    const next = waiting.shift();
    if (next) next.resolve(item);
    else items.push(item);
  }
  socket.on('data', (data) => {
    buffer = Buffer.concat([buffer, data]);
    if (!handshake) {
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      deliver({ headers: buffer.subarray(0, end).toString() });
      buffer = buffer.subarray(end + 4);
      handshake = true;
    }
    while (buffer.length >= 2) {
      let length = buffer[1] & 127;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2); offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2)); offset = 10;
      }
      if (buffer.length < offset + length) return;
      deliver({ opcode: buffer[0] & 15, fin: Boolean(buffer[0] & 128), masked: Boolean(buffer[1] & 128), payload: Buffer.from(buffer.subarray(offset, offset + length)) });
      buffer = buffer.subarray(offset + length);
    }
  });
  const end = (error) => {
    ended = true;
    for (const pending of waiting.splice(0)) pending.reject(error || new Error('WebSocket connection closed'));
  };
  socket.on('error', end);
  socket.on('close', () => end());
  await once(socket, 'connect');
  socket.write(Buffer.concat([Buffer.from(`GET ${route} HTTP/1.1\r\n${host ? `Host: ${target.host}\r\n` : ''}Upgrade: websocket\r\nConnection: keep-alive, Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${headers}\r\n`), tail]));
  return {
    socket,
    next() {
      if (items.length) return Promise.resolve(items.shift());
      if (ended) return Promise.reject(new Error('WebSocket connection closed'));
      return new Promise((resolve, reject) => {
        const pending = { resolve: (item) => { clearTimeout(timer); resolve(item); }, reject: (error) => { clearTimeout(timer); reject(error); } };
        const timer = setTimeout(() => { waiting.splice(waiting.indexOf(pending), 1); reject(new Error('WebSocket read timed out')); }, 2000);
        waiting.push(pending);
      });
    },
  };
}

async function privateRoot(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'dsh-node-probe-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('CLI runs a real worker, private file roundtrip and loopback HTTP, then stops cleanly', { timeout: 15000 }, async (t) => {
  const root = await privateRoot(t);
  await writeFile(path.join(root, 'keep.txt'), 'keep');
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, DSH_PROBE_ROOT: root }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (data) => { stderr += data; });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const startup = await new Promise((resolve, reject) => {
    let output = '';
    child.stdout.on('data', (data) => {
      output += data;
      if (output.includes('\n')) {
        try { resolve(JSON.parse(output.split('\n')[0])); } catch (error) { reject(error); }
      }
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`probe exited ${code}: ${stderr}`)));
  });
  assert.match(startup.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(startup.report.worker.ok, true);
  assert.equal(startup.report.worker.isMainThread, false);
  assert.ok(startup.report.worker.threadId > 0);
  assert.equal(startup.report.worker.output, 'worker:42');
  assert.equal(startup.report.filesystem.ok, true);
  assert.equal(await readFile(startup.report.filesystem.path, 'utf8'), 'DSH probe 文件读写 ✓\n');
  assert.ok(startup.report.filesystem.path.startsWith(`${root}${path.sep}`));
  const health = await fetch(`${startup.url}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).report.http.ok, true);
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(await readdir(root), ['keep.txt']);
  assert.equal(await readFile(path.join(root, 'keep.txt'), 'utf8'), 'keep');
  await assert.rejects(fetch(`${startup.url}/health`));
});

test('embedded API persists status only inside root and preserves caller files on idempotent close', { timeout: 10000 }, async (t) => {
  const { startProbe } = require(script);
  const root = await privateRoot(t);
  const statusPath = path.join(root, 'status.json');
  await writeFile(path.join(root, 'keep.txt'), 'keep');
  const probe = await startProbe({ root, statusPath });
  t.after(() => probe.close());
  assert.equal(probe.server.address().address, '127.0.0.1');
  const saved = JSON.parse(await readFile(statusPath, 'utf8'));
  assert.equal(saved.url, probe.url);
  assert.deepEqual(saved.report, probe.report);
  await probe.close();
  await probe.close();
  assert.deepEqual(await readdir(root), ['keep.txt']);
});

test('invalid roots, nonloopback hosts and escaping/existing status paths fail with a stage', async (t) => {
  const { startProbe } = require(script);
  const root = await privateRoot(t);
  const outside = await privateRoot(t);
  const occupied = path.join(root, 'occupied.json');
  await writeFile(occupied, 'do not overwrite');
  for (const value of [undefined, null, 42, {}, '', path.join(root, 'missing'), occupied]) {
    await assert.rejects(startProbe({ root: value }), (error) => error.stage === 'root' && /\[root\]/.test(error.message));
  }
  for (const host of ['0.0.0.0', 'example.com', 'localhost']) {
    await assert.rejects(startProbe({ root, host }), (error) => error.stage === 'listen');
  }
  for (const statusPath of [path.join(outside, 'status.json'), '../outside.json', occupied, root, 7]) {
    let started;
    try {
      await assert.rejects(async () => { started = await startProbe({ root, statusPath }); }, (error) => error.stage === 'status');
    } finally { await started?.close(); }
  }
  assert.equal(await readFile(occupied, 'utf8'), 'do not overwrite');
  assert.deepEqual(await readdir(root), ['occupied.json']);
  assert.deepEqual(await readdir(outside), []);
});

test('Chinese self-check page and real RFC6455 echo handle upgrade head, split/coalesced frames, fragments, ping and close', { timeout: 15000 }, async (t) => {
  const { startProbe } = require(script);
  const root = await privateRoot(t);
  const probe = await startProbe({ root, statusPath: 'status.json' });
  t.after(() => probe.close());
  const pageResponse = await fetch(`${probe.url}/`);
  assert.equal(pageResponse.status, 200);
  const page = await pageResponse.text();
  assert.match(page, /HTTP：就绪/);
  assert.match(page, /new WebSocket/);
  assert.match(page, /\.send\(/);
  assert.match(page, /onmessage/);
  assert.doesNotMatch(page, /(?:src|href)=["']https?:\/\//);
  assert.equal(probe.report.websocket.ok, false);
  const client = await websocket(t, probe.url, { tail: frame('你好 probe') });
  const handshake = (await client.next()).headers;
  assert.match(handshake, /^HTTP\/1\.1 101 /);
  assert.match(handshake, /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/i);
  const first = await client.next();
  assert.equal(first.opcode, 1);
  assert.equal(first.masked, false);
  assert.equal(first.payload.toString(), '你好 probe');
  const split = frame('split packet');
  client.socket.write(split.subarray(0, 1));
  await new Promise(setImmediate);
  client.socket.write(split.subarray(1, 5));
  await new Promise(setImmediate);
  client.socket.write(Buffer.concat([split.subarray(5), frame('second'), frame('ping', { opcode: 9 })]));
  assert.equal((await client.next()).payload.toString(), 'split packet');
  assert.equal((await client.next()).payload.toString(), 'second');
  const pong = await client.next();
  assert.equal(pong.opcode, 10);
  assert.equal(pong.payload.toString(), 'ping');
  const unicode = Buffer.from('拆分中文');
  client.socket.write(Buffer.concat([
    frame(unicode.subarray(0, 2), { fin: false }), frame('mid', { opcode: 9 }),
    frame(unicode.subarray(2), { opcode: 0 }), frame('a'.repeat(126)),
  ]));
  assert.equal((await client.next()).opcode, 10);
  assert.equal((await client.next()).payload.toString(), '拆分中文');
  assert.equal((await client.next()).payload.toString(), 'a'.repeat(126));
  assert.equal((await (await fetch(`${probe.url}/health`)).json()).report.websocket.ok, true);
  assert.equal(JSON.parse(await readFile(path.join(root, 'status.json'), 'utf8')).report.websocket.ok, true);
  client.socket.write(frame(Buffer.from([0x03, 0xe8]), { opcode: 8 }));
  const closed = await client.next();
  assert.equal(closed.opcode, 8);
  assert.equal(closed.payload.readUInt16BE(0), 1000);
});

test('browser self-check script uses a real WebSocket and displays the echoed result', { timeout: 10000 }, async (t) => {
  const { startProbe } = require(script);
  const probe = await startProbe({ root: await privateRoot(t) });
  t.after(() => probe.close());
  const page = await (await fetch(`${probe.url}/`)).text();
  const nodes = { ws: { textContent: '' }, report: { textContent: '' } };
  runInNewContext(page.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document: { getElementById: (id) => nodes[id] }, location: { origin: probe.url },
    WebSocket, fetch: (route) => fetch(`${probe.url}${route}`), setTimeout, clearTimeout,
  });
  const deadline = Date.now() + 3000;
  while (!nodes.ws.textContent && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(nodes.ws.textContent, 'WebSocket：通过（真实 echo）');
  assert.equal(probe.report.websocket.ok, true);
});

test('malformed/oversize WebSocket frames close with RFC codes and staged diagnostics', { timeout: 15000 }, async (t) => {
  const { startProbe } = require(script);
  const probe = await startProbe({ root: await privateRoot(t) });
  t.after(() => probe.close());
  const cases = [
    [frame('plain', { masked: false }), 1002],
    [Buffer.from([0xc1, 0x80]), 1002], // RSV1 without negotiated extension
    [frame('', { opcode: 3 }), 1002],
    [frame('continuation', { opcode: 0 }), 1002],
    [frame('ping', { opcode: 9, fin: false }), 1002],
    [Buffer.from([0x89, 0xfe]), 1002],
    [Buffer.from([0x81, 0xfe, 0, 1]), 1002], // nonminimal 16-bit length
    [Buffer.from([0x81, 0xff, 0, 0, 0, 0, 0, 0, 0, 1]), 1002],
    [Buffer.from([0x81, 0xff, 0x80, 0, 0, 0, 0, 0, 0, 0]), 1002],
    [Buffer.from([0x81, 0xfe, 0x10, 1]), 1009], // reject before waiting for body/mask
    [Buffer.from([0x81, 0xff, 0, 0, 0, 0, 0, 1, 0, 0]), 1009],
    [frame(Buffer.from([0xc0, 0xaf])), 1007],
    [frame('binary', { opcode: 2 }), 1003],
    [frame(Buffer.from([0]), { opcode: 8 }), 1002],
    [frame(Buffer.from([0x03, 0xed]), { opcode: 8 }), 1002], // reserved 1005
    [frame(Buffer.from([0x03, 0xe8, 0xff]), { opcode: 8 }), 1007],
    [Buffer.concat([frame('part', { fin: false }), frame('new message')]), 1002],
    [Buffer.concat([frame('a'.repeat(4096), { fin: false }), frame('b', { opcode: 0 })]), 1009],
  ];
  for (const [bytes, code] of cases) {
    const client = await websocket(t, probe.url);
    assert.match((await client.next()).headers, /101 Switching Protocols/);
    client.socket.write(bytes);
    const response = await client.next();
    assert.equal(response.opcode, 8);
    assert.equal(response.payload.readUInt16BE(0), code);
    assert.match(response.payload.subarray(2).toString(), /^\[websocket\]/);
    assert.equal(probe.report.websocket.stage, 'websocket');
    client.socket.destroy();
  }
  const client = await websocket(t, probe.url);
  await client.next();
  client.socket.write(frame('a'.repeat(4096)));
  assert.equal((await client.next()).payload.length, 4096);
  client.socket.destroy();
});

test('invalid upgrade paths, duplicate keys and unsupported versions reject actual handshakes', { timeout: 10000 }, async (t) => {
  const { startProbe } = require(script);
  const probe = await startProbe({ root: await privateRoot(t) });
  t.after(() => probe.close());
  for (const options of [{ route: '/not-ws' }, { headers: 'Sec-WebSocket-Key: invalid\r\n' }, { headers: 'Sec-WebSocket-Version: 12\r\n' }, { host: false }]) {
    const client = await websocket(t, probe.url, options);
    assert.match((await client.next()).headers, /^HTTP\/1\.1 400 /);
    assert.equal(probe.report.websocket.stage, 'websocket');
    client.socket.destroy();
  }
});

test('close preserves caller-added files even inside the probe directory, and removes its own status', { timeout: 10000 }, async (t) => {
  const { startProbe } = require(script);
  const root = await privateRoot(t);
  const probe = await startProbe({ root, statusPath: 'status.json' });
  t.after(() => probe.close());
  const directory = path.dirname(probe.report.filesystem.path);
  await writeFile(path.join(directory, 'caller.txt'), 'keep caller content');
  await probe.close();
  assert.equal(await readFile(path.join(directory, 'caller.txt'), 'utf8'), 'keep caller content');
  assert.deepEqual(await readdir(directory), ['caller.txt']);
  assert.deepEqual(await readdir(root), [path.basename(directory)]);
});

test('symlink status escapes are rejected, occupied ports roll back, and null options have a stage', { timeout: 10000 }, async (t) => {
  const { startProbe } = require(script);
  const root = await privateRoot(t);
  const outside = await privateRoot(t);
  await symlink(outside, path.join(root, 'link'));
  await symlink(path.join(outside, 'file.json'), path.join(root, 'status-link.json'));
  for (const statusPath of ['link/status.json', 'status-link.json']) {
    await assert.rejects(startProbe({ root, statusPath }), (error) => error.stage === 'status');
  }
  assert.deepEqual(await readdir(outside), []);
  const probe = await startProbe({ root });
  t.after(() => probe.close());
  const before = await readdir(root);
  await assert.rejects(startProbe({ root, port: probe.server.address().port, statusPath: 'failed.json' }), (error) => error.stage === 'listen' && /EADDRINUSE/.test(error.message));
  assert.deepEqual(await readdir(root), before);
  const client = await websocket(t, probe.url);
  await client.next();
  const disconnected = once(client.socket, 'close');
  await probe.close();
  await disconnected;
  await assert.rejects(startProbe(null), (error) => error.stage === 'root');
});

test('CLI requires DSH_PROBE_ROOT and emits a staged JSON error without a success line', { timeout: 10000 }, async () => {
  const env = { ...process.env };
  delete env.DSH_PROBE_ROOT;
  const child = spawn(process.execPath, [script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  child.stdout.on('data', (data) => { out += data; });
  child.stderr.on('data', (data) => { err += data; });
  assert.deepEqual(await once(child, 'close'), [1, null]);
  assert.equal(out, '');
  assert.equal(JSON.parse(err).stage, 'root');
});

for (const partial of [false, true]) {
  test(`roundtrip write failure ${partial ? 'after partial output' : 'before output'} closes the descriptor and rolls back only owned files`, async (t) => {
    const { startProbe } = require(script);
    const root = await privateRoot(t);
    await writeFile(path.join(root, 'keep.txt'), 'caller content');
    const originalWrite = fs.writeFileSync;
    const originalOpen = fs.openSync;
    const originalClose = fs.closeSync;
    let descriptor;
    let injected = false;
    t.mock.method(fs, 'writeFileSync', (target, data, options) => {
      const roundtrip = typeof target === 'number' || path.basename(String(target)) === 'roundtrip.txt';
      if (!roundtrip) return originalWrite(target, data, options);
      injected = true;
      // A real file exists before ENOSPC, just as when the filesystem fills mid-write.
      descriptor = typeof target === 'number' ? target : originalOpen(target, 'wx', 0o600);
      try {
        if (partial) fs.writeSync(descriptor, Buffer.from('partial output'));
      } finally {
        // writeFileSync owns string-path descriptors, but not caller-supplied descriptors.
        if (typeof target !== 'number') originalClose(descriptor);
      }
      throw Object.assign(new Error('injected roundtrip ENOSPC'), { code: 'ENOSPC' });
    });
    await assert.rejects(startProbe({ root, statusPath: 'status.json' }), (error) => {
      assert.equal(error.stage, 'filesystem');
      assert.equal(error.cause.code, 'ENOSPC');
      assert.equal(error.cleanupError, undefined);
      return true;
    });
    assert.equal(injected, true);
    assert.throws(() => fs.fstatSync(descriptor), { code: 'EBADF' });
    assert.deepEqual(await readdir(root), ['keep.txt']);
    assert.equal(await readFile(path.join(root, 'keep.txt'), 'utf8'), 'caller content');
  });
}

test('write plus close failure preserves the write error but still closes status and cleans owned files', async (t) => {
  const { startProbe } = require(script);
  const root = await privateRoot(t);
  await writeFile(path.join(root, 'keep.txt'), 'caller content');
  const originalOpen = fs.openSync;
  const originalClose = fs.closeSync;
  let roundtripDescriptor;
  let statusDescriptor;
  let closeFailures = 0;
  t.mock.method(fs, 'openSync', (filename, ...args) => {
    const descriptor = originalOpen(filename, ...args);
    if (filename === path.join(root, 'status.json')) statusDescriptor = descriptor;
    return descriptor;
  });
  t.mock.method(fs, 'writeFileSync', (descriptor) => {
    roundtripDescriptor = descriptor;
    fs.writeSync(descriptor, Buffer.from('partial output'));
    throw Object.assign(new Error('injected write ENOSPC'), { code: 'ENOSPC' });
  });
  t.mock.method(fs, 'closeSync', (descriptor) => {
    originalClose(descriptor);
    if (descriptor === roundtripDescriptor) {
      closeFailures++;
      // close may release the fd even when it reports an error; never retry it.
      throw Object.assign(new Error('injected close EIO'), { code: 'EIO' });
    }
  });
  let failure;
  await assert.rejects(startProbe({ root, statusPath: 'status.json' }), (error) => { failure = error; return true; });
  // Also release a leaked status fd in the pre-fix RED run.
  let statusClosed = false;
  try { fs.fstatSync(statusDescriptor); } catch (error) { statusClosed = error.code === 'EBADF'; }
  if (!statusClosed) originalClose(statusDescriptor);
  assert.equal(failure.stage, 'filesystem');
  assert.equal(failure.cause.code, 'ENOSPC');
  assert.match(failure.cleanupError, /\[close\].*injected close EIO/);
  assert.equal(closeFailures, 1);
  assert.equal(statusClosed, true);
  assert.throws(() => fs.fstatSync(roundtripDescriptor), { code: 'EBADF' });
  assert.deepEqual(await readdir(root), ['keep.txt']);
  assert.equal(await readFile(path.join(root, 'keep.txt'), 'utf8'), 'caller content');
});

test('status close error does not stop socket shutdown or owned-file cleanup and is not retried', { timeout: 10000 }, async (t) => {
  const { startProbe } = require(script);
  const root = await privateRoot(t);
  await writeFile(path.join(root, 'keep.txt'), 'keep');
  const originalOpen = fs.openSync;
  const originalClose = fs.closeSync;
  let statusDescriptor;
  let closeAttempts = 0;
  t.mock.method(fs, 'openSync', (filename, ...args) => {
    const descriptor = originalOpen(filename, ...args);
    if (filename === path.join(root, 'status.json')) statusDescriptor = descriptor;
    return descriptor;
  });
  const probe = await startProbe({ root, statusPath: 'status.json' });
  t.after(() => probe.close().catch(() => {}));
  t.mock.method(fs, 'closeSync', (descriptor) => {
    if (descriptor === statusDescriptor) {
      closeAttempts++;
      originalClose(descriptor);
      throw Object.assign(new Error('injected status close EIO'), { code: 'EIO' });
    }
    return originalClose(descriptor);
  });
  const isCloseError = (error) => error.stage === 'close' && /injected status close EIO/.test(error.message);
  await assert.rejects(probe.close(), isCloseError);
  await assert.rejects(probe.close(), isCloseError);
  assert.equal(closeAttempts, 1);
  assert.throws(() => fs.fstatSync(statusDescriptor), { code: 'EBADF' });
  assert.deepEqual(await readdir(root), ['keep.txt']);
  assert.equal(await readFile(path.join(root, 'keep.txt'), 'utf8'), 'keep');
  await assert.rejects(fetch(`${probe.url}/health`));
});

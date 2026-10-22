'use strict';

// Standalone Node built-ins only. A desktop run does not validate OHOS libnode.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { Worker } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const { TextDecoder } = require('node:util');

const MAX_MESSAGE = 4096;
const PAGE = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>DSH 原生运行时探针</title><h1>运行时自检</h1>
<p>HTTP：就绪（本页由回环 Node 服务返回）</p><p id="ws">WebSocket：等待真实 echo</p>
<pre id="report">读取 /health…</pre><script>
fetch('/health').then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
 .then(v => document.getElementById('report').textContent = JSON.stringify(v.report, null, 2))
 .catch(e => document.getElementById('report').textContent = '[http] ' + e.message);
const label = document.getElementById('ws');
const expected = 'DSH probe WebSocket ✓';
const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws');
let passed = false;
const timer = setTimeout(() => { label.textContent = '[websocket] 自检超时'; ws.close(); }, 5000);
ws.onopen = () => ws.send(expected);
ws.onmessage = event => {
 clearTimeout(timer);
 passed = event.data === expected;
 label.textContent = passed ? 'WebSocket：通过（真实 echo）' : '[websocket] echo 内容不符';
 ws.close(1000);
};
ws.onerror = () => { clearTimeout(timer); label.textContent = '[websocket] 连接错误'; };
ws.onclose = () => { clearTimeout(timer); if (!passed) label.textContent = '[websocket] 未完成 echo 即关闭'; };
</script></html>`;

function serverFrame(opcode, payload) {
  const header = Buffer.alloc(payload.length < 126 ? 2 : 4);
  header[0] = 0x80 | opcode;
  header[1] = payload.length < 126 ? payload.length : 126;
  if (payload.length >= 126) header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

// Only text echo + its required control/continuation frames; no extensions or binary messages.
function upgradeWebSocket(request, socket, head, onEcho, onFailure) {
  const key = request.headers['sec-websocket-key'];
  const tokens = String(request.headers.connection || '').toLowerCase().split(',').map((value) => value.trim());
  if (request.method !== 'GET' || request.url !== '/ws' || request.httpVersion !== '1.1' ||
      typeof request.headers.host !== 'string' || !request.headers.host.trim() ||
      String(request.headers.upgrade).toLowerCase() !== 'websocket' || !tokens.includes('upgrade') ||
      request.headers['sec-websocket-version'] !== '13' || typeof key !== 'string' ||
      !/^[A-Za-z0-9+/]{22}==$/.test(key) || Buffer.from(key, 'base64').length !== 16 ||
      Buffer.from(key, 'base64').toString('base64') !== key) {
    onFailure('invalid RFC6455 handshake');
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 29\r\n\r\n[websocket] invalid handshake');
    socket.setTimeout(1000, () => socket.destroy());
    return;
  }
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  let buffer = Buffer.alloc(0);
  let fragments = null;
  let fragmentBytes = 0;
  let closed = false;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  function finish(payload) {
    closed = true;
    socket.end(serverFrame(8, payload));
    socket.setTimeout(1000, () => socket.destroy());
  }
  function fail(code, reason) {
    onFailure(reason);
    const payload = Buffer.from(`  [websocket] ${reason}`);
    payload.writeUInt16BE(code, 0);
    finish(payload);
  }
  function receive(data) {
    if (closed) return;
    buffer = Buffer.concat([buffer, data]);
    while (!closed && buffer.length >= 2) {
      const first = buffer[0];
      const opcode = first & 15;
      const fin = Boolean(first & 128);
      const control = opcode >= 8;
      let length = buffer[1] & 127;
      let offset = 2;
      if ((first & 0x70) || !(buffer[1] & 128)) return fail(1002, 'RSV or missing mask');
      if (![0, 1, 2, 8, 9, 10].includes(opcode)) return fail(1002, 'reserved opcode');
      if (control && (!fin || length > 125)) return fail(1002, 'invalid control frame');
      if (opcode === 0 && fragments === null) return fail(1002, 'unexpected continuation');
      if (!control && opcode !== 0 && fragments !== null) return fail(1002, 'interleaved data message');
      if (opcode === 2) return fail(1003, 'binary not supported');
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2); offset = 4;
        if (length < 126) return fail(1002, 'noncanonical frame length');
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const large = buffer.readBigUInt64BE(2);
        if (large >> 63n || large < 65536n) return fail(1002, 'noncanonical frame length');
        return fail(1009, 'message exceeds 4096 bytes');
      }
      if (length + (opcode === 0 ? fragmentBytes : 0) > MAX_MESSAGE) return fail(1009, 'message exceeds 4096 bytes');
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index % 4];
      buffer = buffer.subarray(offset + length);
      if (opcode === 8) {
        if (length === 1) return fail(1002, 'invalid close payload');
        if (length >= 2) {
          const code = payload.readUInt16BE(0);
          if (!((code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999))) {
            return fail(1002, 'invalid close code');
          }
          try { decoder.decode(payload.subarray(2)); } catch { return fail(1007, 'invalid close UTF-8'); }
        }
        return finish(payload);
      }
      if (opcode === 9) { socket.write(serverFrame(10, payload)); continue; }
      if (opcode === 10) continue;
      let message = payload;
      if (opcode === 1 && !fin) {
        fragments = Buffer.alloc(MAX_MESSAGE); // Bounded even for infinitely many empty fragments.
        payload.copy(fragments); fragmentBytes = length; continue;
      }
      if (opcode === 0) {
        payload.copy(fragments, fragmentBytes); fragmentBytes += length;
        if (!fin) continue;
        message = fragments.subarray(0, fragmentBytes);
        fragments = null; fragmentBytes = 0;
      }
      try { decoder.decode(message); } catch { return fail(1007, 'invalid text UTF-8'); }
      socket.write(serverFrame(1, message), (error) => {
        if (error) onFailure(error.message);
        else onEcho(); // Sent on a real socket; browser independently verifies receipt/content.
      });
    }
  }
  socket.on('data', receive);
  socket.on('end', () => socket.end());
  socket.on('error', (error) => onFailure(error.message));
  if (head.length) receive(head);
}

function staged(stage, error) {
  if (error.stage) return error;
  const wrapped = new Error(`[${stage}] ${error.message}`, { cause: error });
  wrapped.stage = stage;
  return wrapped;
}

async function workerProbe() {
  return new Promise((resolve, reject) => {
    let worker;
    let result;
    const timer = setTimeout(() => {
      worker.terminate().catch(() => {});
      reject(staged('worker', new Error('worker timed out')));
    }, 5000);
    try {
      worker = new Worker(`
        const { parentPort, threadId, isMainThread } = require('node:worker_threads');
        parentPort.postMessage({ ok: true, threadId, isMainThread, output: 'worker:' + (6 * 7) });
      `, { eval: true });
      worker.on('message', (message) => { result = message; });
      worker.once('error', (error) => { clearTimeout(timer); reject(staged('worker', error)); });
      worker.once('exit', (code) => {
        clearTimeout(timer);
        if (code !== 0 || !result || result.isMainThread !== false || result.threadId <= 0) {
          reject(staged('worker', new Error(`worker exited ${code} without valid output`)));
        } else resolve(result);
      });
    } catch (error) {
      clearTimeout(timer);
      reject(staged('worker', error));
    }
  });
}

async function startProbe(options = {}) {
  let stage = 'root';
  let root, host, port, statusPath;
  let directory;
  let file;
  let server;
  let closing;
  let statusFd;
  let roundtripFd;
  let url;
  const owned = [];
  const sockets = new Set();
  const report = { runtime: { node: process.version, platform: process.platform, arch: process.arch } };
  function remember(filename, descriptor) {
    const stat = descriptor === undefined ? fs.lstatSync(filename) : fs.fstatSync(descriptor);
    owned.push({ filename, dev: stat.dev, ino: stat.ino, directory: stat.isDirectory() });
  }
  function saveStatus() {
    if (statusFd === undefined) return;
    try {
      const data = Buffer.from(JSON.stringify({ url, report }) + '\n');
      let offset = 0;
      while (offset < data.length) offset += fs.writeSync(statusFd, data, offset, data.length - offset, offset);
      fs.ftruncateSync(statusFd, data.length);
    } catch (error) { throw staged('status', error); }
  }
  async function close() {
    if (closing) return closing;
    closing = (async () => {
      const errors = [];
      const stopped = server && server.listening ? new Promise((resolve, reject) => {
        server.close((error) => error ? reject(staged('close', error)) : resolve());
      }) : Promise.resolve();
      for (const socket of sockets) socket.destroy();
      try { await stopped; } catch (error) { errors.push(error); }
      const descriptors = [roundtripFd, statusFd];
      // A close error may still release its descriptor: never retry a potentially reused fd.
      roundtripFd = undefined;
      statusFd = undefined;
      for (const descriptor of descriptors) {
        if (descriptor === undefined) continue;
        try { fs.closeSync(descriptor); } catch (error) { errors.push(error); }
      }
      for (const entry of [...owned].reverse()) {
        try {
          let stat;
          try { stat = fs.lstatSync(entry.filename); } catch (error) {
            if (error.code === 'ENOENT') continue;
            throw error;
          }
          // A caller replacement is not ours. Never follow links or delete recursively.
          if (stat.dev !== entry.dev || stat.ino !== entry.ino) continue;
          if (entry.directory) {
            try { fs.rmdirSync(entry.filename); } catch (error) {
              if (error.code !== 'ENOTEMPTY') throw error; // Preserve caller-added children.
            }
          } else fs.unlinkSync(entry.filename);
        } catch (error) { errors.push(error); }
      }
      if (errors.length) throw staged('close', new AggregateError(errors, errors.map((error) => error.message).join('; ')));
    })();
    return closing;
  }
  try {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('options must be an object');
    ({ root, host = '127.0.0.1', port = 0, statusPath } = options);
    if (typeof root !== 'string' || !root.trim()) throw new Error('root must be an explicit directory string');
    if (!fs.lstatSync(root).isDirectory()) throw new Error('root must be a directory (not a symlink)');
    root = fs.realpathSync(root);
    report.root = root;
    stage = 'listen';
    if (!['127.0.0.1', '::1'].includes(host)) throw new Error('host must be a literal loopback address');
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('invalid port');
    stage = 'status';
    if (statusPath !== undefined) {
      if (typeof statusPath !== 'string' || !statusPath.trim()) throw new Error('statusPath must be a file path');
      const withinRoot = (filename) => {
        const relative = path.relative(root, filename);
        return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
      };
      statusPath = path.resolve(root, statusPath);
      if (!withinRoot(statusPath)) throw new Error('statusPath must be inside root');
      const parent = fs.realpathSync(path.dirname(statusPath));
      if (parent !== root && !withinRoot(parent)) throw new Error('statusPath parent escapes root');
      statusPath = path.join(parent, path.basename(statusPath));
      statusFd = fs.openSync(statusPath, 'wx', 0o600); // Never overwrite existing caller files/symlinks.
      remember(statusPath, statusFd);
    }
    stage = 'filesystem';
    directory = fs.mkdtempSync(path.join(root, '.dsh-probe-'));
    remember(directory);
    file = path.join(directory, 'roundtrip.txt');
    const expected = 'DSH probe 文件读写 ✓\n';
    roundtripFd = fs.openSync(file, 'wx+', 0o600);
    remember(file, roundtripFd); // Register creation before any write can partially fail.
    fs.writeFileSync(roundtripFd, expected);
    const contents = Buffer.alloc(Buffer.byteLength(expected));
    let received = 0;
    while (received < contents.length) {
      const count = fs.readSync(roundtripFd, contents, received, contents.length - received, received);
      if (count === 0) throw new Error('file roundtrip ended early');
      received += count;
    }
    const output = contents.toString('utf8');
    if (output !== expected) throw new Error('file roundtrip mismatch');
    const descriptor = roundtripFd;
    roundtripFd = undefined;
    fs.closeSync(descriptor);
    report.filesystem = { ok: true, path: file, output, bytes: Buffer.byteLength(output) };
    stage = 'worker';
    report.worker = await workerProbe();
    stage = 'http';
    report.websocket = { ok: false, state: 'awaiting-echo' };
    server = http.createServer((request, response) => {
      if (request.method === 'GET' && request.url === '/') {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(PAGE);
        return;
      }
      if (request.method !== 'GET' || request.url !== '/health') {
        response.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ stage: 'http', error: 'not found' }));
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ ok: true, url, report }));
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
    });
    const wsStatus = (value) => {
      if (closing) return;
      report.websocket = value;
      try { saveStatus(); } catch (error) { report.error = { stage: error.stage, message: error.message }; }
    };
    server.on('upgrade', (request, socket, head) => upgradeWebSocket(request, socket, head,
      () => wsStatus({ ok: true, state: 'echo-sent' }),
      (message) => wsStatus({ ok: false, state: 'error', stage: 'websocket', message: `[websocket] ${message}` })));
    stage = 'listen';
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
    url = `http://${host === '::1' ? '[::1]' : host}:${server.address().port}`;
    report.http = { ok: true, url };
    saveStatus();
    return { server, report, url, close };
  } catch (error) {
    const failure = staged(stage, error);
    try { await close(); } catch (cleanupError) { failure.cleanupError = cleanupError.message; }
    throw failure;
  }
}

module.exports = { startProbe };

if (require.main === module) {
  (async () => {
    const probe = await startProbe({ root: process.env.DSH_PROBE_ROOT, statusPath: process.env.DSH_PROBE_STATUS_PATH });
    const stop = async () => {
      try { await probe.close(); } catch (error) {
        console.error(JSON.stringify({ stage: error.stage, error: error.message }));
        process.exitCode = 1;
      }
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    console.log(JSON.stringify({ url: probe.url, report: probe.report }));
  })().catch((error) => {
    console.error(JSON.stringify({ stage: error.stage || 'startup', error: error.message }));
    process.exitCode = 1;
  });
}

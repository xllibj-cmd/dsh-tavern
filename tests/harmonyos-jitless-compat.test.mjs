import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { gzipSync, deflateSync, brotliCompressSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { join } from 'node:path';
import fetchShimModule from '../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/jitless/fetch-shim.js';
import selfcheckModule from '../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/jitless/selfcheck.js';
import compatModule from '../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/jitless/index.js';

const { shimFetch } = fetchShimModule;
const { runSelfCheck } = selfcheckModule;
const { installIfNeeded: installCompat } = compatModule;

const execFileAsync = promisify(execFile);
const fixtureDir = fileURLToPath(new URL('.', import.meta.url));
const undiciShimPath = fileURLToPath(
  new URL('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/jitless/undici-shim.cjs', import.meta.url),
);

async function withServer(handler, run) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run(base);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('jitless compatibility layer leaves native fetch intact when WebAssembly exists', () => {
  const state = installCompat(() => {});
  assert.equal(state.active, false);
  assert.equal(state.fetch, 'kept');
  assert.equal(typeof fetch, 'function');
});

test('shim fetch supports streaming dialogue primitives', async () => {
  const result = await runSelfCheck(() => {}, { fetch: shimFetch, budgetMs: 8000, timeoutMs: 5000 });
  assert.equal(result.status, 'ok', JSON.stringify(result.cases, null, 2));
});

test('shim fetch transparently decodes gzip, deflate, and brotli response bodies', async () => {
  const bodies = [
    ['gzip', gzipSync(Buffer.from('压缩 gzip response'))],
    ['deflate', deflateSync(Buffer.from('压缩 deflate response'))],
    ['br', brotliCompressSync(Buffer.from('压缩 br response'))],
  ];
  for (const [encoding, bytes] of bodies) {
    await withServer(
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-encoding': encoding });
        response.end(bytes);
      },
      async (base) => {
        const response = await shimFetch(base);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('content-encoding'), null);
        assert.equal(await response.text(), `压缩 ${encoding} response`);
      },
    );
  }
});

test('cross-origin redirects strip request credentials', async () => {
  let redirectBase = '';
  let seen = null;
  await withServer(
    (_request, response) => {
      response.writeHead(302, { location: redirectBase + '/target' });
      response.end();
    },
    async (firstBase) => {
      redirectBase = firstBase;
      return await withServer(
        (request, response) => {
          seen = request.headers;
          response.writeHead(200, { 'content-type': 'text/plain' });
          response.end('target');
        },
        async (secondBase) => {
          redirectBase = secondBase;
          const response = await shimFetch(firstBase + '/start', {
            headers: { authorization: 'Bearer secret', cookie: 'session=secret', 'x-probe': 'keep' },
          });
          assert.equal(await response.text(), 'target');
          assert.equal(seen.authorization, undefined);
          assert.equal(seen.cookie, undefined);
          assert.equal(seen['x-probe'], 'keep');
        },
      );
    },
  );
});

test('same-origin redirects retain authorization headers', async () => {
  let seen = null;
  await withServer(
    (request, response) => {
      if (request.url === '/start') {
        response.writeHead(302, { location: '/target' });
        response.end();
        return;
      }
      seen = request.headers;
      response.writeHead(200);
      response.end('ok');
    },
    async (base) => {
      const response = await shimFetch(base + '/start', { headers: { authorization: 'Bearer same-origin' } });
      assert.equal(await response.text(), 'ok');
      assert.equal(seen.authorization, 'Bearer same-origin');
    },
  );
});

test('response body applies backpressure before the consumer reads', async () => {
  const totalChunks = 96;
  const chunk = Buffer.alloc(128 * 1024, 7);
  await withServer(
    (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      let sent = 0;
      const send = () => {
        while (sent < totalChunks) {
          sent += 1;
          const writable = response.write(sent === totalChunks ? Buffer.concat([chunk, Buffer.from('end')]) : chunk);
          if (!writable) {
            response.once('drain', send);
            return;
          }
        }
        response.end();
      };
      send();
    },
    async (base) => {
      const response = await shimFetch(base);
      assert.equal(response.status, 200);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const reader = response.body.getReader();
      let received = 0;
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        received += step.value.byteLength;
      }
      assert.equal(received, totalChunks * chunk.length + Buffer.byteLength('end'));
    },
  );
});

test('the packaged compatibility layer passes its own checks under node --jitless', async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--jitless', join(fixtureDir, 'fixtures', 'harmonyos-jitless-child.cjs')],
    { timeout: 20000, maxBuffer: 1024 * 1024 },
  );
  const report = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(report.active, true);
  assert.equal(report.webAssembly, 'undefined');
  assert.equal(report.httpLazy, 'installed');
  assert.equal(report.fetch, 'installed');
  assert.equal(report.idempotent, true);
  assert.equal(report.selfCheck, 'ok', JSON.stringify(report.failedCases));
  assert.deepEqual(report.failedCases, []);
});

test('jitless global installation never inspects OHOS lazy global descriptors or getters', async () => {
  const modulePath = fileURLToPath(
    new URL('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/jitless/fetch-shim.js', import.meta.url),
  );
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      '--jitless',
      '-e',
      `
    const shim = require(${JSON.stringify(modulePath)});
    const names = new Set(['Headers', 'Request', 'Response', 'FormData', 'Blob', 'File', 'fetch']);
    const descriptor = Object.getOwnPropertyDescriptor;
    const define = Object.defineProperty;
    const inspected = [];
    for (const name of names) Object.defineProperty(globalThis, name, {
      configurable: true, get() { throw new Error('LAZY_GLOBAL_READ:' + name); }
    });
    Object.getOwnPropertyDescriptor = (target, name) => {
      if (target === globalThis && names.has(name)) {
        inspected.push(name);
        throw new Error('OHOS_LAZY_DESCRIPTOR:' + name);
      }
      return descriptor(target, name);
    };
    Object.defineProperty = (target, name, value) => {
      if (target === globalThis && names.has(name) && descriptor(target, name)?.get) {
        inspected.push('define-before-delete:' + name);
        throw new Error('OHOS_LAZY_REDEFINE:' + name);
      }
      return define(target, name, value);
    };
    const result = shim.installFetchShim();
    Object.defineProperty = define;
    Object.getOwnPropertyDescriptor = descriptor;
    console.log(JSON.stringify({ status: result.status, globals: result.globals, inspected,
      replaced: [...names].every(name => typeof globalThis[name] === 'function') }));
  `,
    ],
    { timeout: 10000 },
  );
  const report = JSON.parse(stdout.trim());
  assert.deepEqual(report.inspected, []);
  assert.equal(report.status, 'installed');
  assert.equal(report.replaced, true);
  assert.ok(Object.values(report.globals).every((status) => status === 'installed'));
});

test('the Tavern runtime degrades without WebAssembly under node --jitless', async () => {
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ['--jitless', join(fixtureDir, 'fixtures', 'harmonyos-jitless-tavern-child.cjs')],
    { timeout: 90000, maxBuffer: 8 * 1024 * 1024 },
  );
  const report = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(report.webAssembly, 'undefined');
  assert.deepEqual(report.sandbox, {
    arrow: 42,
    body: 42,
    template: 'undefined/undefined/undefined',
    withContext: {
      value: { named: '阿远', favor: 7, chat: 'chat-1', sub: '老板 & 阿远' },
      scriptState: { chatMetadata: { tone: 'calm' }, currentInputExtra: { flag: 1 } },
    },
    timeout: 'script：脚本执行超时',
    asyncScript: 'script：无 WASM 模式下暂不支持异步预设脚本',
    hostEscape: 'script：process is not defined',
  });
  assert.deepEqual(report.undici, {
    resolvedIsShim: true,
    sameFetch: true,
    kinds: true,
    esmNamed: true,
    direct: 'ok-undici:/direct',
    viaCjs: 'ok-undici:/cjs',
    viaEsm: 'ok-undici:/esm',
    lookupWired: true,
    lookups: 1,
    pinned: 'ok-undici:/pinned',
    globalSwapped: true,
    profileDataFallback: 'profile-data-fallback',
  });
  assert.deepEqual(report.templateWorker, { executor: 'worker', first: '42', second: '42' });
  assert.doesNotMatch(stderr, /WebAssembly|xxhash-wasm|模板显示处理失败/);
});
test('undici shim exposes every named export to ESM importers', async () => {
  // cjs-module-lexer drops the whole exports object as soon as one property value is a
  // conditional expression, so each name an ESM plugin may import must be checked by name.
  const esm = await import(pathToFileURL(undiciShimPath).href);
  const cjs = createRequire(import.meta.url)(undiciShimPath);
  for (const name of [
    'fetch',
    'request',
    'Agent',
    'ProxyAgent',
    'EnvHttpProxyAgent',
    'Pool',
    'Client',
    'Dispatcher',
    'Headers',
    'Request',
    'Response',
    'FormData',
    'Blob',
    'File',
    'getGlobalDispatcher',
    'setGlobalDispatcher',
  ]) {
    assert.equal(typeof esm[name], 'function', `ESM named export "${name}" is missing`);
    assert.equal(esm[name], cjs[name], `ESM named export "${name}" differs from CommonJS`);
  }
});

test('undici shim request() takes flat header lists and returns an undici-shaped response', async () => {
  let seen = null;
  await withServer(
    (request, response) => {
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        seen = { method: request.method, headers: request.headers, body: Buffer.concat(chunks).toString('utf8') };
        response.writeHead(201, { 'content-type': 'application/json' });
        response.end('{"ok":true}');
      });
    },
    async (base) => {
      const { request: shimRequest } = await import(pathToFileURL(undiciShimPath).href);
      const response = await shimRequest(base + '/private', {
        method: 'POST',
        headers: ['content-type', 'application/json', 'x-probe', 'flat'],
        body: '{"q":1}',
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.statusCode, 201);
      assert.equal(response.headers['content-type'], 'application/json');
      assert.deepEqual(response.trailers, {});
      assert.equal(typeof response.body.destroy, 'function');
      const text = await new Promise((resolve, reject) => {
        let out = '';
        response.body.setEncoding('utf8');
        response.body.on('data', (chunk) => {
          out += chunk;
        });
        response.body.on('end', () => resolve(out));
        response.body.on('error', reject);
      });
      assert.equal(text, '{"ok":true}');
      assert.equal(seen.method, 'POST');
      assert.equal(seen.headers['content-type'], 'application/json');
      assert.equal(seen.headers['x-probe'], 'flat');
      assert.equal(seen.body, '{"q":1}');
    },
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { existsSync, readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { createBootTrace } = require('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/host-readiness.cjs');

test('boot readiness needs a matching bootId, mounted page and connected generation, not backend HTML', () => {
  let now = 100;
  const trace = createBootTrace({ bootId: 'boot-a', now: () => now });
  trace.stage('profile');
  now = 150;
  trace.stage('plugins');
  assert.equal(trace.snapshot().frontendReady, false);
  assert.throws(() => trace.acknowledge({ bootId: 'old', mounted: true, state: 'connected', generation: 1 }), /BOOT_ID_MISMATCH/);
  assert.throws(() => trace.acknowledge({ bootId: 'boot-a', mounted: false, state: 'connected', generation: 1 }), /FRONTEND_NOT_MOUNTED/);
  assert.equal(trace.acknowledge({ bootId: 'boot-a', mounted: true, state: 'connecting', generation: 0 }).frontendReady, false);
  now = 180;
  const snapshot = trace.acknowledge({ bootId: 'boot-a', mounted: true, state: 'connected', generation: 1 });
  assert.equal(snapshot.frontendReady, true);
  assert.equal(snapshot.frontendReadyMs, 80);
  assert.equal(snapshot.stages.profile.durationMs, 50);
  now = 200;
  assert.equal(trace.acknowledge({ bootId: 'boot-a', mounted: true, state: 'reconnecting', generation: 0 }).frontendReady, false);
  assert.equal(trace.snapshot().firstFrontendReadyMs, 80);
});

test('client observer reports only after React mount and actual Connection generation, never reconnects for the user', async () => {
  let exports;
  let mounted;
  let listener;
  let generation;
  let state = 'connecting';
  const calls = [];
  const scripts = [];
  vm.runInNewContext(readFileSync(new URL('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/host-readiness/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load({ factory }) { exports = factory(() => ({ useEffect(fn) { mounted = fn; } })); } } },
    globalThis: { __DSH_HARMONY_BOOT_ID__: 'boot-b' },
    requestAnimationFrame(fn) { scripts.push(fn); return scripts.length; },
    cancelAnimationFrame() {},
    console,
  });
  const ctx = {
    connection: {
      state: { getSnapshot: () => state, subscribe(fn) { listener = fn; return () => {}; } },
      generation: { getSnapshot: () => generation, subscribe() { return () => {}; } },
      rpc: { async call(channel, endpoint, payload) { calls.push({ channel, endpoint, payload }); return { ok: true }; } },
    },
    slots: { register(options, Component) { assert.equal(options.name, 'shell.overlay'); Component(); return () => {}; } },
    effect(fn) { fn(); },
  };
  exports.apply(ctx);
  assert.equal(calls.length, 0);
  const unmount = mounted();
  while (scripts.length) scripts.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.at(-1).payload.state, 'connecting');
  state = 'connected'; generation = { id: 1 }; listener();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.at(-1).payload.bootId, 'boot-b');
  assert.equal(calls.at(-1).payload.mounted, true);
  assert.equal(calls.at(-1).payload.generation, 1);
  assert.equal(calls.at(-1).endpoint, 'harmony/ready');
  unmount();
});

test('readiness route keeps Connection authentication and rejects stale boot receipts end to end', { timeout: 30000, skip: !existsSync('output/harmonyos-toolchain/dsh-runtime-device/runtime-manifest.json') }, async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const boot = new URL('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/boot-server.cjs', import.meta.url);
  const { fileURLToPath } = await import('node:url');
  const { stdout } = await promisify(execFile)(process.execPath, ['--jitless', '--expose-internals', '-e', `
    const fs = require('node:fs');
    const path = require('node:path');
    const parent = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'dsh-boot-receipt-'));
    const { startHost } = require(${JSON.stringify(fileURLToPath(boot))});
    (async () => {
      const root = path.join(parent, 'run');
      const host = await startHost({ root, statusPath: path.join(root, 'node-status.json'), runtimeRoot: (process.env.HARMONY_TEST_RUNTIME || path.resolve('output/harmonyos-toolchain/dsh-runtime-device')), mode: 'web', moduleResolution: 'runtime-hook' });
      const read = () => JSON.parse(fs.readFileSync(path.join(root, 'node-status.json')));
      const origin = new URL(host.url).origin;
      const unauthorized = await fetch(origin + '/api/harmony/ready', { method: 'POST', body: '{}' });
      if (unauthorized.status !== 401) throw Error('AUTH_BYPASSED');
      const exchange = await fetch(host.url, { redirect: 'manual' });
      const cookie = exchange.headers.getSetCookie().map(v => v.split(';')[0]).join('; ');
      if (read().timing.frontendReady !== false) throw Error('HTML_FALSE_READY');
      async function ack(bootId, state = 'connected', generation = 1) {
        const response = await fetch(origin + '/api/harmony/ready', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'test-receipt', method: 'harmony/ready', payload: { bootId, mounted: true, state, generation } }) });
        return await response.json();
      }
      if ((await ack('stale-boot')).result.ok !== false) throw Error('STALE_ACCEPTED');
      const bootId = read().timing.bootId;
      if ((await ack(bootId)).result.ok !== true || read().timing.frontendReady !== true) throw Error('ACK_LOST');
      if ((await ack(bootId, 'reconnecting', 0)).result.ok !== true || read().timing.frontendReady !== false) throw Error('DISCONNECT_LOST');
      await host.close(0);
      fs.rmSync(parent, { recursive: true, force: true });
      console.log('AUTHENTICATED_RECEIPT_PASSED');
      process.exit(0);
    })().catch(error => { console.error(error.message); process.exit(1); });
  `], { timeout: 25000, maxBuffer: 1024 * 1024 });
  assert.match(stdout, /AUTHENTICATED_RECEIPT_PASSED/);
});

test('Tavern readiness also requires successful ordinary library/history RPC, not only a mounted shell', () => {
  const trace = createBootTrace({ bootId: 'tavern', now: () => 1 });
  trace.requireBusinessReadiness();
  const value = { bootId: 'tavern', mounted: true, state: 'connected', generation: 1, browserOnline: false };
  assert.equal(trace.acknowledge(value).frontendReady, false);
  assert.equal(trace.acknowledge({ ...value, businessReady: true }).frontendReady, true);
  assert.equal(trace.snapshot().browserOnline, false);
});

test('transient business and receipt failures retry in bounds without reconnecting or inventing a generation', async () => {
  let exports, mount;
  const frames = [], timers = [], calls = [];
  let failures = 1;
  vm.runInNewContext(readFileSync(new URL('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/host-readiness/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load({ factory }) { exports = factory(() => ({ useEffect(fn) { mount = fn; } })); } } },
    globalThis: { __DSH_HARMONY_BOOT_ID__: 'retry-boot', __DSH_HARMONY_CAPABILITIES__: { mode: 'harmonyos-basic' } },
    requestAnimationFrame(fn) { frames.push(fn); return frames.length; }, cancelAnimationFrame() {},
    setTimeout(fn) { timers.push(fn); return timers.length; }, clearTimeout() {}, AbortSignal,
    async fetch() { if (failures-- > 0) throw Error('temporary'); return { ok: true, async json() { return { ok: true, capabilities: { mode: 'harmonyos-basic' } }; } }; },
    console: { error() {} },
  });
  const stable = { getSnapshot: () => 'connected', subscribe: () => () => {} };
  const ctx = { connection: { state: stable, generation: { ...stable, getSnapshot: () => ({ id: 1 }) },
    rpc: { async call(_channel, _endpoint, payload) { calls.push(payload); return { ok: true, value: { frontendReady: payload.businessReady } }; } } },
    slots: { register(_options, Component) { Component(); return () => {}; } }, effect(fn) { fn(); } };
  exports.apply(ctx);
  const cleanup = mount(); while (frames.length) frames.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].businessReady, false);
  assert.equal(timers.length, 1, 'one bounded retry must be scheduled');
  timers.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].businessReady, true);
  assert.equal(calls[1].generation, 1);
  assert.equal(timers.length, 0);
  cleanup();
});

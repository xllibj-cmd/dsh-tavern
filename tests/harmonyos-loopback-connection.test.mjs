import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { existsSync, readFileSync } from 'node:fs';
import { patchLoopbackConnection } from '../harmonyos/host/payload/loopback-connection-patch.mjs';
const baselinePath = new URL('../output/harmonyos-toolchain/dsh-runtime/node_modules/@deepseek-ai/dsh-client-connection/lib/client.js', import.meta.url);
const baseline = existsSync(baselinePath) ? readFileSync(baselinePath, 'utf8') : null;
async function connect(code, hostname, hostBoot = true) {
  let exports;
  const browser = { navigator: { onLine: false }, addEventListener() {}, removeEventListener() {} };
  browser.__ModuleLoader__ = { load({ factory }) { exports = factory(() => ({})); } };
  const context = { window: browser, location: { hostname, search: '' }, console, URL, URLSearchParams, AbortController,
    setTimeout, clearTimeout, queueMicrotask, fetch, Headers, Request, Response,
    __DSH_HARMONY_BOOT_ID__: hostBoot ? 'phone-boot' : undefined };
  vm.runInNewContext(code, context);
  let handle;
  exports.apply({ provide(name, value) { handle = value; } });
  let attempts = 0;
  handle.registerGenerationSource(async (signal, ready) => {
    attempts++; ready({ home: '/private-phone-home' });
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  });
  const loop = handle.start({});
  await new Promise(resolve => setImmediate(resolve));
  const result = { attempts, state: handle.state.getSnapshot(), generation: handle.generation.getSnapshot()?.id };
  loop.stop();
  return result;
}
test('local native carrier connects while navigator.onLine is false, without faking online or pressing reconnect', { skip: !baseline }, async () => {
  assert.equal((await connect(baseline, '127.0.0.1')).attempts, 0);
  const result = await connect(patchLoopbackConnection(baseline).code, '127.0.0.1');
  assert.equal(result.state, 'connected');
  assert.equal(result.generation, 1);
  assert.equal(result.attempts, 1);
});
test('remote pages and non-native loopback pages retain offline suspension, and patch drift is rejected', { skip: !baseline }, async () => {
  const { code } = patchLoopbackConnection(baseline);
  assert.equal((await connect(code, 'example.com')).attempts, 0);
  assert.equal((await connect(code, '127.0.0.1', false)).attempts, 0);
  assert.throws(() => patchLoopbackConnection(baseline + '\n'), /baseline/);
  assert.throws(() => patchLoopbackConnection(code), /baseline/);
});

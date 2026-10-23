import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import * as crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';

const baselinePath = path.resolve('output/harmonyos-toolchain/dsh-runtime/node_modules/@deepseek-ai/dsh-client-modules/lib/index.js');
const patchUrl = new URL('../harmonyos/host/payload/client-modules-lazy-patch.mjs', import.meta.url);
const baseline = fs.existsSync(baselinePath) ? fs.readFileSync(baselinePath, 'utf8') : null;
async function patched() {
  return (await import(patchUrl)).patchClientModules(baseline).code;
}
function load(code) {
  const stats = { maps: 0 };
  const Registry = runInNewContext(code.replace(/^import .*;\n/gm, '')
    .replace(/^export \{.*\};$/m, '') + '\nClientModuleRegistry;', {
    ...fs, ...path, ...url, ...crypto, createRequire, Buffer, URL, Response,
    queueMicrotask, console,
    Service: class { constructor(ctx) { this.ctx = ctx; } },
    JSON: { parse: JSON.parse, stringify(value, ...args) {
      if (value?.version === 3 && value.sections) stats.maps++;
      return JSON.stringify(value, ...args);
    } },
  });
  return { Registry, stats };
}
function fixture(count = 2, large = false) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'client-maps-'));
  const entries = [];
  for (let i = 0; i < count; i++) {
    const dir = path.join(root, `plugin-${i}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: `plugin-${i}`, exports: { './client': './client.js' }, dsh: { client: { platform: 'web' } },
    }));
    fs.writeFileSync(path.join(dir, 'client.js'), `globalThis.fixture${i} = 1;\n//# sourceMappingURL=client.js.map\n`);
    if (i !== 1) fs.writeFileSync(path.join(dir, 'client.js.map'), JSON.stringify({
      version: 3, names: [], sourceRoot: '../src',
      sources: Array.from({ length: large ? 3000 : 1 }, (_, j) => `module-${j}.ts`),
      sourcesContent: [large ? 'x'.repeat(300000) : 'const fixture = 1;'], mappings: 'AAAA',
    }));
    entries.push({ options: { name: `plugin-${i}` }, fiber: {}, parent: { tree: { ctx: { baseUrl: url.pathToFileURL(root + '/').href } } } });
  }
  const ctx = {
    loader: { entries: () => entries, internal: { version: 'v2', resolveSync: (_base, { specifier }) => ({ url: url.pathToFileURL(path.join(root, specifier, 'index.js')).href }) } },
    on() {}, get() {}, inject() {}, logger: { warn(error) { throw error; }, error(error) { throw error; } },
  };
  return { root, ctx, close: () => fs.rmSync(root, { recursive: true, force: true }) };
}
function mapUrl(registry) { return registry.graph().batches[0].url.replaceAll('/client.js', '/client.js.map'); }

test('real registry defers map composition, preserves map bytes and caches GET/HEAD', { skip: !baseline }, async () => {
  const f = fixture();
  try {
    const eager = load(baseline), lazy = load(await patched());
    const oldRegistry = new eager.Registry(f.ctx), registry = new lazy.Registry(f.ctx);
    assert.ok(eager.stats.maps >= 3);
    assert.equal(lazy.stats.maps, 0, 'startup must not serialize indexed maps');
    const request = mapUrl(registry);
    assert.equal(registry.fetchBundle({ method: 'HEAD', url: request }).status, 200);
    assert.equal(lazy.stats.maps, 0, 'HEAD must stay lazy');
    const response = registry.bundleResource('GET', request);
    assert.equal(lazy.stats.maps, 1);
    assert.deepEqual(Buffer.from(response.body), Buffer.from(oldRegistry.bundleResource('GET', mapUrl(oldRegistry)).body));
    assert.equal(registry.bundleResource('GET', request).body, response.body);
    assert.equal(lazy.stats.maps, 1);
    assert.deepEqual(Buffer.from(await registry.fetchBundle({ method: 'GET', url: request }).arrayBuffer()), Buffer.from(response.body));
    assert.equal(lazy.stats.maps, 1);
    assert.equal(registry.bundleResource('POST', request).status, 405);
    assert.equal(registry.bundleResource('GET', '/plugins/unknown').status, 404);
    for (let i = 0; i < registry.graph().entries.length; i++) {
      const current = registry.graph().entries[i], old = oldRegistry.graph().entries[i];
      const js = registry.bundleResource('GET', current.url).body.toString();
      const oldJs = oldRegistry.bundleResource('GET', old.url).body.toString();
      assert.equal(js.replace(/sourceMappingURL=.*/, ''), oldJs.replace(/sourceMappingURL=.*/, ''));
      const map = /sourceMappingURL=(\S+)/.exec(js)[1];
      const oldMap = /sourceMappingURL=(\S+)/.exec(oldJs)[1];
      assert.deepEqual(Buffer.from(registry.bundleResource('GET', map).body), Buffer.from(oldRegistry.bundleResource('GET', oldMap).body));
    }
  } finally { f.close(); }
});

test('unrequested old generation maps survive HMR with immutable snapshot bytes', { skip: !baseline }, async () => {
  const f = fixture();
  try {
    const eager = new (load(baseline).Registry)(f.ctx);
    const lazy = load(await patched()), registry = new lazy.Registry(f.ctx);
    const previousUrl = mapUrl(registry);
    const expected = eager.bundleResource('GET', mapUrl(eager)).body;
    fs.writeFileSync(path.join(f.root, 'plugin-0/client.js'), 'globalThis.changed = 2;\n');
    fs.writeFileSync(path.join(f.root, 'plugin-0/client.js.map'), JSON.stringify({ version: 3, sources: ['new.ts'], names: [], mappings: 'AAAA' }));
    registry.rebuilt('plugin-0');
    assert.equal(lazy.stats.maps, 0);
    assert.notEqual(mapUrl(registry), previousUrl);
    assert.deepEqual(Buffer.from(registry.bundleResource('GET', previousUrl).body), Buffer.from(expected));
    assert.notDeepEqual(Buffer.from(registry.bundleResource('GET', mapUrl(registry)).body), Buffer.from(expected));
  } finally { f.close(); }
});

test('offline composition benchmark at real registry seam (no profile or device)', { skip: !baseline }, async t => {
  const f = fixture(16, true);
  try {
    const eager = load(baseline), lazy = load(await patched());
    const timings = {};
    for (const [name, module] of [['eager', eager], ['lazy', lazy]]) {
      const samples = [];
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        const registry = new module.Registry(f.ctx);
        assert.equal(registry.graph().entries.length, 16);
        samples.push(performance.now() - start);
      }
      timings[name] = samples.sort((a, b) => a - b)[1];
    }
    assert.equal(lazy.stats.maps, 0, 'zero startup map work is the deterministic performance contract');
    t.diagnostic(JSON.stringify({ medianMs: timings, eagerMapSerializations: eager.stats.maps, lazyMapSerializations: lazy.stats.maps }));
  } finally { f.close(); }
});

test('patch rejects baseline drift, duplicate sentinel and already patched input', { skip: !baseline }, async () => {
  const { patchClientModules } = await import(patchUrl);
  for (const input of [baseline + '\n', baseline.replace('function buildCombo(', 'function unknown('), baseline + '\nfunction buildCombo(records, revision) {}', patchClientModules(baseline).code]) {
    assert.throws(() => patchClientModules(input), /baseline SHA256 mismatch/);
  }
});

test('map-only rebuild changes the batch revision and keeps the prior unrequested map', { skip: !baseline }, async () => {
  const f = fixture();
  try {
    const oracle = new (load(baseline).Registry)(f.ctx);
    const module = load(await patched()), registry = new module.Registry(f.ctx);
    const prior = mapUrl(registry);
    const expected = oracle.bundleResource('GET', mapUrl(oracle)).body;
    fs.writeFileSync(path.join(f.root, 'plugin-0/client.js.map'), JSON.stringify({ version: 3, sources: ['changed-only-map.ts'], names: [], mappings: 'AAAA' }));
    registry.rebuilt('plugin-0');
    assert.equal(module.stats.maps, 0);
    assert.notEqual(mapUrl(registry), prior);
    assert.deepEqual(Buffer.from(registry.bundleResource('GET', prior).body), Buffer.from(expected));
    const current = JSON.parse(registry.bundleResource('GET', mapUrl(registry)).body);
    assert.equal(current.sections[0].map.sources[0], '/plugins/plugin-0/changed-only-map.ts');
  } finally { f.close(); }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = process.cwd();
const source = join(root, 'output/harmonyos-toolchain/dsh-runtime');
const script = join(root, 'harmonyos/host/tools/stage-dsh-runtime.mjs');

test('staging script declares deterministic pruning and audited shims', async () => {
  const sourceText = await import('node:fs').then(fs => fs.readFileSync(script, 'utf8'));
  assert.match(sourceText, /adaptedDshVersion/);
  assert.match(sourceText, /runtime-manifest\.json/);
  assert.match(sourceText, /sharp-header-only/);
  assert.match(sourceText, /DSH_OHOS_FLOCK_STUB/);
  for (const removed of ['node-pty', 'platform-koffi', 'ripgrep', 'platform-node-addons']) {
    assert.match(sourceText, new RegExp("'" + removed + "'"));
  }
  assert.doesNotMatch(sourceText, /npm install|pnpm install|child_process/);
});

test('staged phone runtime contains no native platform payload', { skip: !existsSync(source) }, async () => {
  const destination = await mkdtemp(join(tmpdir(), 'dsh-runtime-stage-'));
  try {
    const { stdout } = await execFileAsync(process.execPath,
      [script, '--source', source, '--destination', join(destination, 'runtime')], { timeout: 120000 });
    assert.match(stdout, /staged DSH 0\.1\.5-rc\.2/);
    const manifest = JSON.parse(readFileSync(join(destination, 'runtime/runtime-manifest.json'), 'utf8'));
    assert.equal(manifest.dshVersion, '0.1.5-rc.2');
    assert.equal(manifest.schema, 1);
    assert.ok(manifest.files > 20000);
    assert.ok(manifest.treeSha256.match(/^[a-f0-9]{64}$/));
    assert.deepEqual(manifest.shims, ['sharp-header-only', 'node-addon-system-flock-single-process']);
    assert.equal(existsSync(join(destination, 'runtime/node_modules/node-pty')), false);
    assert.equal(existsSync(join(destination, 'runtime/node_modules/@img')), false);
    assert.equal(existsSync(join(destination, 'runtime/node_modules/@vscode')), false);
    assert.equal(existsSync(join(destination, 'runtime/node_modules/@deepseek-ai/node-addon-system-darwin-arm64')), false);
    const flock = readFileSync(join(destination, 'runtime/node_modules/@deepseek-ai/node-addon-system/lib/flock.js'), 'utf8');
    assert.match(flock, /DSH_OHOS_FLOCK_STUB/);
    const sharp = JSON.parse(readFileSync(join(destination, 'runtime/node_modules/sharp/package.json'), 'utf8'));
    assert.equal(sharp.dshTavern.shim, 'sharp-header-only');
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
});

// Minimal synthetic runtime: no user profile, credentials, signing material or device IO.
async function candidateFixture() {
  const fs = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'dsh-candidate-'));
  const input = join(root, 'source');
  async function put(name, content) {
    const file = join(input, name);
    await fs.mkdir(join(file, '..'), { recursive: true });
    await fs.writeFile(file, content);
  }
  await put('node_modules/@deepseek-ai/dsh/package.json', '{"version":"0.1.5-rc.2"}');
  await put('node_modules/@deepseek-ai/node-addon-system/lib/flock.js', '// upstream fixture');
  const client = 'node_modules/@deepseek-ai/dsh-client-modules/lib/index.js';
  await put(client, readFileSync(join(source, client)));
  const metadata = 'node_modules/@deepseek-ai/dsh-client-modules/lib/index.d.ts';
  await put(metadata, 'export declare const runtimeMetadata: unique symbol;');
  const typeGraph = 'node_modules/@deepseek-ai/dsh-client-modules/lib/typert.js';
  await put(typeGraph, 'export const TYPERT = { package: "fixture", face: "host", schemas: [] };');
  return { root, input, client, metadata, typeGraph };
}

test('candidate staging patches only registry JS, audits hashes and preserves runtime metadata', { skip: !existsSync(source) }, async () => {
  const f = await candidateFixture();
  try {
    const destination = join(f.root, 'candidate');
    await execFileAsync(process.execPath, [script, '--source', f.input, '--destination', destination, '--client-modules-lazy-map']);
    const manifest = JSON.parse(readFileSync(join(destination, 'runtime-manifest.json')));
    assert.equal(manifest.patches?.[0]?.version, 'client-modules-lazy-map-v1');
    const { createHash } = await import('node:crypto');
    const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
    assert.equal(manifest.patches[0].beforeSha256, hash(join(f.input, f.client)));
    assert.equal(manifest.patches[0].afterSha256, hash(join(destination, f.client)));
    assert.notEqual(manifest.patches[0].beforeSha256, manifest.patches[0].afterSha256);
    for (const name of [f.metadata, f.typeGraph]) assert.equal(hash(join(f.input, name)), hash(join(destination, name)));
    assert.doesNotMatch(readFileSync(join(f.input, f.client), 'utf8'), /DSH_OHOS_CLIENT_MODULES_LAZY_MAP_V1/);
    await execFileAsync(process.execPath, [script, '--source', f.input, '--destination', join(f.root, 'unpatched')]);
    assert.equal(hash(join(f.root, 'unpatched', f.client)), hash(join(f.input, f.client)), 'opt-in only');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('lazy candidate rejects missing/protected/existing destination and drift before writing', { skip: !existsSync(source) }, async () => {
  const f = await candidateFixture();
  try {
    const fs = await import('node:fs/promises');
    // Destructive legacy defaults must never be exercised in the real workspace,
    // even when this guard regresses. Relocate both the default and protected P2
    // path in a disposable copy while retaining actual host assets/config paths.
    const isolated = join(f.root, 'stage-isolated.mjs');
    const p2 = join(f.root, 'p2');
    const text = readFileSync(script, 'utf8')
      .replace(/const host = .*;/, `const host = ${JSON.stringify(join(root, 'harmonyos/host'))};`)
      .replaceAll("join(repository, 'output/harmonyos-toolchain/dsh-runtime-device')", JSON.stringify(p2));
    await fs.writeFile(isolated, text);
    const args = [isolated, '--source', f.input, '--client-modules-lazy-map'];
    for (const destination of [null, f.input, f.root, p2, join(p2, 'nested')]) {
      await assert.rejects(execFileAsync(process.execPath, [...args, ...(destination ? ['--destination', destination] : [])]), /candidate destination/i);
    }
    await fs.symlink(f.input, join(f.root, 'alias'));
    await assert.rejects(execFileAsync(process.execPath, [...args, '--destination', join(f.root, 'alias/nested')]), /candidate destination/i);
    await fs.appendFile(join(f.input, f.client), '\n// drift');
    const destination = join(f.root, 'drift-candidate');
    await assert.rejects(execFileAsync(process.execPath, [...args, '--destination', destination]), /baseline SHA256 mismatch/);
    assert.equal(existsSync(destination), false);
    assert.equal(existsSync(destination + '.staging'), false);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('candidate rejects linked registry inputs without ever patching the external baseline', { skip: !existsSync(source) }, async () => {
  const f = await candidateFixture();
  try {
    const fs = await import('node:fs/promises');
    const { createHash } = await import('node:crypto');
    const external = join(f.root, 'external-registry.js');
    const original = readFileSync(join(f.input, f.client));
    await fs.writeFile(external, original);
    await fs.rm(join(f.input, f.client));
    await fs.symlink(external, join(f.input, f.client));
    const destination = join(f.root, 'safe-candidate');
    await assert.rejects(execFileAsync(process.execPath, [script, '--source', f.input, '--destination', destination, '--client-modules-lazy-map']), /linked patch input/);
    assert.deepEqual(readFileSync(external), original);
    assert.equal(existsSync(destination), false);
    assert.equal(existsSync(destination + '.staging'), false);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

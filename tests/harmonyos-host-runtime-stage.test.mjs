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

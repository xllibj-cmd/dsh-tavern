import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const load = () => require('./fixtures/harmonyos-reliability-gameplay.cjs');

test('reliability gameplay uses independent cold processes with bounded upgrade and fallback phases', () => {
  const plan = load().coldStartPlan();
  assert.deepEqual(plan.map(step => step.name), ['baseline', 'upgrade', 'unconfirmed', 'fallback', 'blocked-again']);
  assert.deepEqual(plan.map(step => step.budgetMs), [180000, 180000, 180000, 60000, 60000]);
  assert.equal(plan.find(step => step.name === 'unconfirmed').browser, false);
  assert.ok(plan.filter(step => step.name !== 'unconfirmed').every(step => step.browser));
});

test('real host upgrade and no-receipt fallback preserve card, worldbook and native session', {
  skip: process.env.HARMONY_RELIABILITY_GAMEPLAY !== '1', timeout: 660000
}, async () => {
  const result = await load().runReliabilityGameplay();
  assert.equal(result.status, 'passed');
  assert.equal(result.phases.length, 5);
  for (const phase of result.phases.filter(phase => phase.business)) {
    assert.equal(phase.business.savedSessions, 1);
    assert.equal(phase.business.nativeChatIdsPreserved, true);
    assert.equal(phase.business.syntheticReply, phase.name === 'baseline');
  }
});

test('recompression verifies trusted input and changes transport hash without changing tar bytes', async t => {
  const { mkdtemp, rm, writeFile, readFile } = await import('node:fs/promises');
  const { gzipSync, gunzipSync } = await import('node:zlib');
  const { createHash } = await import('node:crypto');
  const path = await import('node:path');
  const root = await mkdtemp('/private/tmp/harmony-repack-test-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const tar = Buffer.from('fixture tar bytes '.repeat(1000));
  const archive = gzipSync(tar, { level: 9 });
  const source = path.join(root, 'source.gz');
  await writeFile(source, archive);
  const manifest = { archive: { name: 'source.gz', bytes: archive.length, sha256: createHash('sha256').update(archive).digest('hex') }, runtime: { files: 1, bytes: 10, treeSha256: 'a'.repeat(64) } };
  const variant = await load().recompressPayload(source, manifest, path.join(root, 'variant'), 15, 1);
  assert.notEqual(variant.manifest.archive.sha256, manifest.archive.sha256);
  assert.deepEqual(gunzipSync(await readFile(variant.archive)), tar);
  assert.deepEqual(variant.manifest.runtime, manifest.runtime);
  await assert.rejects(load().recompressPayload(source, { ...manifest, archive: { ...manifest.archive, sha256: '0'.repeat(64) } }, path.join(root, 'bad'), 16, 1), /TRUSTED_PAYLOAD_HASH_MISMATCH/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {
  isIsolatedStartupBlock,
} = require('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/boot-server.cjs');
const root = '/data/storage/el2/base/haps/entry/files/reliability-verification-v1/host-123';
const launch = { harmonyVerificationFault: 'block-startup-js' };
test('startup block fixture is a fixed isolated candidate-only capability', () => {
  assert.equal(isIsolatedStartupBlock(root, launch, { candidate: true }), true);
  for (const target of [
    '/data/storage/el2/base/haps/entry/files/host-123',
    'relative/reliability-verification-v1/host-123',
    root + '/../host-123',
    root + '/nested',
    root.replace('host-123', 'host-nonnumeric'),
  ])
    assert.equal(isIsolatedStartupBlock(target, launch, { candidate: true }), false);
  for (const value of ['', undefined, 'other', 'block-startup-js; arbitrary', true])
    assert.equal(isIsolatedStartupBlock(root, { harmonyVerificationFault: value }, { candidate: true }), false);
  for (const candidate of [false, undefined, 1, 'true'])
    assert.equal(isIsolatedStartupBlock(root, launch, { candidate }), false);
});

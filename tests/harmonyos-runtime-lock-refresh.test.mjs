import test from 'node:test'
import assert from 'node:assert/strict'
import { assertReviewedLockTransition, BASELINE_TAVERN_LOCK_SHA256 } from '../harmonyos/host/tools/prepare-daily-runtime.mjs'
const reviewed = '09e669b1cd560eba6dec96825b182fe6058885b3b21c0a028087494d9449f37b'
test('runtime refresh accepts only explicitly reviewed dependency lock transitions', () => {
  assert.doesNotThrow(() => assertReviewedLockTransition(BASELINE_TAVERN_LOCK_SHA256, reviewed))
  assert.doesNotThrow(() => assertReviewedLockTransition(reviewed, reviewed))
  assert.throws(() => assertReviewedLockTransition('f'.repeat(64), reviewed), /reviewed/)
  assert.throws(() => assertReviewedLockTransition(BASELINE_TAVERN_LOCK_SHA256, 'f'.repeat(64)), /reviewed/)
})

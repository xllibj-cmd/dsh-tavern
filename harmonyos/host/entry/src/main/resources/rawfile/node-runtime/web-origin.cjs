'use strict';
const path = require('node:path');
// Browser outboxes are origin-scoped. A new ephemeral port on each cold boot
// loses visibility of the previous request identities, even though the server
// journal survives. Only the two native-owned phone roots receive stable ports;
// desktop/self-check callers retain ephemeral ports. Never fall back on conflict.
function resolveHostWebPort(root, platform = process.platform) {
  if (platform !== 'openharmony') return 0;
  const files = '/data/storage/el2/base/haps/entry/files';
  if (
    typeof root !== 'string' ||
    path.posix.normalize(root) !== root ||
    !/^host-[0-9]+$/.test(path.posix.basename(root))
  )
    throw new Error('INVALID_MOBILE_ORIGIN_ROOT');
  const parent = path.posix.dirname(root);
  if (parent === files) return 9230;
  if (parent === files + '/reliability-verification-v1') return 9231;
  throw new Error('INVALID_MOBILE_ORIGIN_ROOT');
}
module.exports = { resolveHostWebPort };

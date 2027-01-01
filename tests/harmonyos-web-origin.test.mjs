import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
const require = createRequire(import.meta.url);
const load = () => require('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/web-origin.cjs');
const files = '/data/storage/el2/base/haps/entry/files';
test('OHOS正常库和固定隔离库分别使用稳定且不同的回环端口', () => {
  const { resolveHostWebPort } = load();
  for (const id of [100, 200, 1793425326709]) {
    assert.equal(resolveHostWebPort(files + '/host-' + id, 'openharmony'), 9230);
    assert.equal(resolveHostWebPort(files + '/reliability-verification-v1/host-' + id, 'openharmony'), 9231);
  }
});
test('OHOS未知根目录或嵌套伪造隔离命名空间拒绝，不回退随机origin', () => {
  const { resolveHostWebPort } = load();
  for (const root of [
    '/private/tmp/host-1',
    files + '/other/host-1',
    files + '/reliability-verification-v1/../host-1',
    files + '/host-x',
    files + '/reliability-verification-v1/other/host-1',
  ])
    assert.throws(() => resolveHostWebPort(root, 'openharmony'), /INVALID_MOBILE_ORIGIN_ROOT/);
  assert.equal(resolveHostWebPort('/private/tmp/local-test', 'darwin'), 0);
});
test('启动器使用稳定origin选择且原生实际提取模块', async () => {
  const root = new URL('../harmonyos/host/', import.meta.url);
  const boot = await readFile(new URL('entry/src/main/resources/rawfile/node-runtime/boot-server.cjs', root), 'utf8');
  assert.match(boot, /String\(resolveHostWebPort\(root\)\)/);
  const page = await readFile(new URL('entry/src/main/ets/pages/Index.ets', root), 'utf8');
  assert.match(page, /\['node-runtime\/web-origin.cjs', root \+ '\/web-origin.cjs'\]/);
});

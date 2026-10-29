import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
function client(mode) {
  let descriptor;
  const window = Object.assign(new EventTarget(), { __ModuleLoader__: { load(value) { descriptor = value; } } });
  const context = { window, console, __DSH_HARMONY_CAPABILITIES__: mode ? { mode } : undefined };
  vm.runInNewContext(readFileSync(new URL('../tavern-plugin/lib/client.js', import.meta.url), 'utf8'), context);
  return descriptor.factory(() => ({}));
}
test('phone browser cannot build or start card-script execution, regardless of per-card trusted settings', () => {
  const mobile = client('harmonyos-basic');
  const unsafe = '<script>globalThis.executed = true</script><img src=x onerror=run()>';
  const html = mobile.buildTavernFrameDocument({ content: unsafe, trustedCardMode: true });
  assert.doesNotMatch(html, /<script|<img|allow-scripts|unsafe-eval/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /script-src 'none'/);
  assert.throws(() => mobile.buildTavernHelperScriptDocument({ scripts: [{ content: 'run()' }] }), /harmonyos-basic/);
  assert.throws(() => mobile.createTavernHelperScriptRuntime({}), /harmonyos-basic/);
  assert.doesNotMatch(mobile.buildOpeningPreviewDocument(unsafe), /<script|<img/);
  assert.match(client().buildTavernFrameDocument({ content: '<b>desktop</b>' }), /<b>desktop<\/b>/);
});

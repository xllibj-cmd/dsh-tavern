import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const main = new URL('../harmonyos/probe/entry/src/main/', import.meta.url);
const read = (file) => readFileSync(new URL(file, main), 'utf8');

// Static source contracts only: not an ArkTS compiler, HAP build or device test.
test('probe page starts unverified and uses the private-root native bridge contract', () => {
  const source = read('ets/pages/Index.ets');
  assert.match(source, /DSH 原生运行时验证/);
  assert.match(source, /@State\s+message:\s*string\s*=\s*'未验证'/);
  assert.match(source, /import\s+probe\s+from\s+'libdsh_probe\.so'/);
  assert.match(source, /context\.filesDir/);
  assert.match(source, /probe-\$\{Date\.now\(\)\}/);
  assert.match(source, /fs\.mkdirSync\(root\)/);
  assert.match(source, /getRawFileContent\('node-runtime\/probe-server\.cjs'\)/);
  assert.match(source, /\$\{root\}\/probe-server\.cjs/);
  assert.match(source, /probe\.nativeProbe\(root\)/);
  assert.match(source, /probe\.startNode\(root, script\)/);
  assert.match(source, /this\.state === 'not-started'/, 'initial native bridge state must allow the start button');
  assert.match(source, /API26 真机基线/);
  assert.match(source, /Node 致命断言可能退出本验证应用/);
  assert.match(read('ets/entryability/EntryAbility.ets'), /loadContent\('pages\/Index'/);
  assert.deepEqual(JSON.parse(read('resources/base/profile/main_pages.json')).src, ['pages/Index']);
});

test('status is polled every second and displays native and service-written reports independently', () => {
  const source = read('ets/pages/Index.ets');
  assert.match(source, /JSON\.parse\(probe\.getStatus\(\)\)/);
  for (const field of ['state', 'stage', 'message', 'nativeReport', 'nodeStatus', 'log']) {
    assert.match(source, new RegExp(`typeof status\\.${field} !== 'string'`));
  }
  assert.match(source, /setInterval\(\(\) => this\.refreshStatus\(\), 1000\)/);
  assert.match(source, /JSON\.parse\(raw\) as NodeStatus/);
  assert.match(source, /JSON\.stringify\(status\.report, null, 2\)/);
  assert.match(source, /Node 已启动 ≠ WebSocket 已通过/);
  assert.match(source, /echo-sent 仅代表已发送/);
  assert.match(source, /未就绪（未收到服务实写报告）/);
});

test('source-extracted URL guard rejects everything except an exact IPv4 loopback origin with a valid port', () => {
  const source = read('ets/pages/Index.ets');
  const body = source.match(/function localProbeUrl\(value: string\): string \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(body, 'small auditable URL guard must exist');
  // Executes only this plain-JS function body; it does NOT compile or run ArkTS/UI.
  const validate = runInNewContext(`(function(value) {${body}\n})`);
  for (const port of [1, 80, 3000, 65535]) {
    const url = `http://127.0.0.1:${port}`;
    assert.equal(validate(url), url);
  }
  for (const url of ['', 'http://127.0.0.1', 'http://127.0.0.1:0', 'http://127.0.0.1:65536',
    'http://127.0.0.1:999999', 'http://127.0.0.1:080', 'http://127.0.0.1:-1',
    'http://127.0.0.1:1.5', 'http://127.0.0.1:80/', 'http://127.0.0.1:80/path',
    'http://127.0.0.1:80?x', 'http://127.0.0.1:80#x', 'http://127.0.0.1:80\n',
    ' http://127.0.0.1:80', 'http://localhost:80', 'http://[::1]:80', 'https://127.0.0.1:80',
    'http://127.0.0.1.evil:80', 'http://127.0.0.1:80@evil', 'file:///data/test', 'javascript:alert(1)']) {
    assert.equal(validate(url), '', url);
  }
  assert.match(source, /const url = localProbeUrl\(status\.url\)/);
  assert.match(source, /if \(this\.pageUrl !== ''\)\s*\{[\s\S]*?Web\(\{ src: this\.pageUrl/);
  assert.match(source, /onLoadIntercept/);
  assert.match(source, /\.fileAccess\(false\)/);
});

test('leaving or backgrounding clears polling without invoking native shutdown', () => {
  const source = read('ets/pages/Index.ets');
  for (const name of ['aboutToDisappear', 'onPageHide', 'foregroundChanged']) {
    const body = source.match(new RegExp(`${name}\\(\\): void \\{([\\s\\S]*?)\\n  \\}`))?.[1];
    assert.ok(body, name);
    assert.match(body, /this\.clearPolling\(\)/);
    assert.doesNotMatch(body, /stopNode|kill|terminate/);
  }
  assert.match(source, /clearInterval\(this\.pollTimer\)/);
  assert.match(source, /this\.pollTimer = -1/);
  const ability = read('ets/entryability/EntryAbility.ets');
  assert.match(ability, /onBackground\(\): void\s*\{\s*AppStorage\.setOrCreate<boolean>\('probeForeground', false\)/);
  assert.doesNotMatch(ability, /probe\.stopNode\(/);
});

test('stop is explicit, late status cannot reopen Web, and logs use the system clipboard', () => {
  const source = read('ets/pages/Index.ets');
  assert.match(source, /Button\('停止'\)[\s\S]*?this\.stopProbe\(\)/);
  assert.match(source, /probe\.stopNode\(\)/);
  assert.match(source, /return this\.stopRequested \? '' : url/);
  // A stop pressed before the first launch must not suppress the later valid URL.
  const start = source.match(/private async startProbe\(\): Promise<void> \{([\s\S]*?)\n  \}/)?.[1];
  assert.match(start, /this\.stopRequested = false/);
  assert.match(source, /Button\('复制日志'\)[\s\S]*?this\.copyLog\(\)/);
  assert.match(source, /pasteboard\.getSystemPasteboard\(\)\.setData\(pasteboard\.createData\(pasteboard\.MIMETYPE_TEXT_PLAIN, text\)\)/);
  assert.match(source, /Scroll\(\)/);
  assert.match(source, /Text\(this\.nativeLog[\s\S]*?\.copyOption\(CopyOptions\.InApp\)/);
  assert.match(source, /Text\(this\.uiLog[\s\S]*?\.copyOption\(CopyOptions\.InApp\)/);
  assert.doesNotMatch(source, /\/storage\/emulated|\/data\/data\/|requestPermissionsFromUser|process\.kill/);
});

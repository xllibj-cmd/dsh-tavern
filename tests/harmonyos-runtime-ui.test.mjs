import test from 'node:test';
import assert from 'node:assert/strict';
import * as disk from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';

const pagePath = new URL('../harmonyos/host/entry/src/main/ets/pages/Index.ets', import.meta.url);
const abilityPath = new URL('../harmonyos/host/entry/src/main/ets/entryability/EntryAbility.ets', import.meta.url);
const pageSource = disk.readFileSync(pagePath, 'utf8');
const abilitySource = disk.readFileSync(abilityPath, 'utf8');
function load(source, name, globals) {
  source = source.replace(/^import .*;\n/gm, '').replace(/@(Entry|Component)\s*/g, '')
    .replace(/@State\s*/g, '').replace(/@StorageLink\('[^']+'\)\s*@Watch\('[^']+'\)\s*/g, '').replace('struct Index', 'class Index')
    .replace('export default class', 'class');
  if (name === 'Index') source = source.slice(0, source.indexOf('  build()')) + '}';
  const js = stripTypeScriptTypes(source);
  return vm.runInNewContext(js + `\n${name}`, globals);
}
const digest = value => createHash('sha256').update(value).digest('hex');
function fixture({ corruptCopy = false, corruptAlways = false, debug = true, select, constructPicker } = {}) {
  const root = disk.mkdtempSync(join(tmpdir(), 'harmony-ui-'));
  const archive = Buffer.alloc(150000, 73);
  const sha = digest(archive);
  const manifest = JSON.stringify({ archive: { sha256: sha, bytes: archive.length } });
  const storage = new Map();
  const timers = new Map();
  const calls = [], reads = [], progress = [];
  let now = 100, nextTimer = 0, clipboard = '', copyCount = 0;
  let wallTime = 1700000000000;
  const pickerRequests = [];
  const context = { filesDir: root, resourceManager: {
    async getRawFileContent(path) {
      assert.equal(path, 'runtime-payload/runtime-payload.json', 'archives must stream');
      return Buffer.from(manifest);
    },
    async getRawFd(path) {
      const isArchive = path.endsWith('.tar.gz');
      let bytes = isArchive ? archive : path.endsWith('runtime-payload.json') ? Buffer.from(manifest) : Buffer.from('// boot fixture');
      if (isArchive && (corruptAlways || (corruptCopy && copyCount++ === 0))) bytes = Buffer.alloc(archive.length, 1);
      const file = join(root, 'raw-' + nextTimer++);
      disk.writeFileSync(file, Buffer.concat([Buffer.from('HAP-PREFIX'), bytes, Buffer.from('HAP-SUFFIX')]));
      const fd = disk.openSync(file, 'r');
      this.openFiles.set(path, fd);
      return { fd, offset: 10, length: bytes.length };
    },
    openFiles: new Map(),
    async closeRawFd(path) { disk.closeSync(this.openFiles.get(path)); this.openFiles.delete(path); }
  }};
  const positions = new Map();
  const fs = {
    OpenMode: { CREATE: 1, WRITE_ONLY: 2, TRUNC: 4 }, WhenceType: { SEEK_SET: 0 },
    accessSync: disk.existsSync,
    // HarmonyOS fileIo does not inherit Node's recursive-mkdir idempotence.
    mkdirSync(p, recursive = false) {
      calls.push(['mkdir', p]);
      if (disk.existsSync(p)) {
        calls.push(['mkdir-existing', p]);
        throw Object.assign(new Error('File exists'), { code: 13900015 });
      }
      disk.mkdirSync(p, { recursive });
    },
    openSync: p => ({ fd: disk.openSync(p, 'w') }), closeSync: f => disk.closeSync(typeof f === 'number' ? f : f.fd),
    writeSync: (fd, value) => disk.writeSync(fd, typeof value === 'string' ? value : Buffer.from(value)),
    async write(fd, value) { progress.push(JSON.parse(JSON.stringify(page.runtimeInstall))); return disk.writeSync(fd, Buffer.from(value).subarray(0, 17000)); },
    lseek(fd, offset) { positions.set(fd, offset); return offset; },
    async read(fd, buffer, options) {
      reads.push(options.length);
      const count = disk.readSync(fd, new Uint8Array(buffer), 0, Math.min(options.length, 23000), positions.get(fd));
      positions.set(fd, positions.get(fd) + count); return count;
    },
    renameSync: (a, b) => { calls.push(['rename', a, b]); disk.renameSync(a, b); },
    readTextSync: p => disk.readFileSync(p, 'utf8'), statSync: disk.statSync,
    unlinkSync: disk.unlinkSync, rmdirSync: p => disk.rmSync(p, { recursive: true }), fsyncSync: disk.fsyncSync
  };
  const globals = {
    HostBackgroundTask: class { shouldKeepRunning() { return false; } async acquire() { return false; } async release() {} },
    MobileSaveWriter: class { cancel() { calls.push(['backup-cancel']); } async save(origin, ticket, context, progress, mode) { calls.push(['backup-save',origin,ticket,mode]); progress('保存完成'); return 'saved'; } },
    Date: class extends Date { static now() { return wallTime; } },
    fs, hash: { async hash(p) { return digest(disk.readFileSync(p)).toUpperCase(); } },
    util: { TextDecoder: { create: () => ({ decodeToString: b => Buffer.from(b).toString() }) }, generateRandomUUID: () => 'uuid-' + nextTimer++ },
    systemDateTime: { TimeType: { STARTUP: 0 }, getUptime: () => now }, BuildProfile: { DEBUG: debug },
    AppStorage: { get: k => storage.get(k), setOrCreate: (k, v) => storage.set(k, v) },
    probe: { startNode: (...args) => calls.push(['start', ...args]), stopNode: () => calls.push(['stop']),
      getStatus: () => JSON.stringify({ state: 'running', stage: 'node-script', nodeStatus: '{"authentication":{"token":"SECRET"},"entryUrl":"http://127.0.0.1/?token=SECRET"}', versions: { node: '24.0', v8: '13.0', uv: '1.0' } }) },
    window: { Orientation: { AUTO_ROTATION_RESTRICTED: 8 }, AvoidAreaType: { TYPE_SYSTEM: 0, TYPE_CUTOUT: 1, TYPE_NAVIGATION_INDICATOR: 2 } },
    hilog: { error() {}, warn() {} },
    webview: { WebviewController: class {} }, UIAbility: class {},
    picker: {
      DocumentViewPicker: class {
        constructor() { constructPicker?.(); }
        select(options) {
          pickerRequests.push(options);
          if (select) return select(options);
          const archiveOnly = options.fileSuffixFilters?.[0]?.endsWith('|.dshcard');
          return Promise.resolve([archiveOnly ? 'file://selected/card.dshcard' : 'file://selected/card.json', 'file://selected/ignored.png']);
        }
      }
    },
    pasteboard: { MIMETYPE_TEXT_PLAIN: 'text', createData: (_, text) => text,
      getSystemPasteboard: () => ({ setData: async text => { clipboard = text; } }) },
    setTimeout: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: id => timers.delete(id), setInterval: () => nextTimer++, clearInterval() {}, console
  };
  const Ability = load(abilitySource, 'EntryAbility', globals);
  const Page = load(pageSource, 'Index', globals);
  let ability, page;
  function coldLaunch(parameters = {}) {
    // Fresh Ability/page/AppStorage/clock, but the same persistent files/cache.
    if (page) page.aboutToDisappear();
    if (ability) ability.onDestroy();
    storage.clear(); timers.clear(); now = 100; wallTime++;
    ability = new Ability(); ability.context = context;
    page = new Page(); page.getUIContext = () => ({ getHostContext: () => context });
    ability.onCreate({ parameters });
  }
  ability = new Ability(); ability.context = context;
  page = new Page(); page.getUIContext = () => ({ getHostContext: () => context });
  async function appear() {
    page.aboutToAppear();
    for (let i = 0; i < 200 && page.running; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(page.running, false, 'startup must settle');
  }
  return { root, sha, archive, manifest, get page() { return page; }, get ability() { return ability; },
    storage, timers, calls, reads, progress, context, appear, coldLaunch, bridge: globals.probe, fs,
    pickerRequests,
    setNow: value => { now = value; }, clipboard: () => clipboard,
    cleanup: () => disk.rmSync(root, { recursive: true, force: true }) };
}

test('cold launch publishes a verified hash-keyed archive/manifest pair by directory rename, repairing damaged cache', async () => {
  const f = fixture({ corruptCopy: true });
  try {
    f.ability.onCreate({ parameters: {} });
    const cache = join(f.root, 'runtime-payload', f.sha);
    disk.mkdirSync(cache, { recursive: true });
    disk.writeFileSync(join(cache, 'runtime-payload.json'), f.manifest);
    disk.writeFileSync(join(cache, 'runtime-payload.tar.gz'), 'damaged');
    await f.appear();
    assert.deepEqual(disk.readFileSync(join(cache, 'runtime-payload.tar.gz')), f.archive);
    assert.equal(disk.readFileSync(join(cache, 'runtime-payload.json'), 'utf8'), f.manifest);
    assert.ok(f.calls.some(([op, , dest]) => op === 'rename' && dest === cache));
    assert.ok(f.reads.every(size => size <= 65536));
    assert.equal(f.context.resourceManager.openFiles.size, 0);
    assert.equal(f.calls.filter(([op]) => op === 'start').length, 1);
    const launch = JSON.parse(disk.readFileSync(join(f.page.rootPath, 'launch.json')));
    assert.equal(launch.runtimePayload, join(cache, 'runtime-payload.tar.gz'));
    assert.equal(launch.preNodeElapsedMs, 0);
    for (const name of ['runtime-transactions.cjs', 'runtime-integrity.cjs']) assert.ok(disk.existsSync(join(f.page.rootPath, name)));
  } finally { f.cleanup(); }
});

test('native status and clipboard expose only safe install metrics and native versions, even after web entry', async () => {
  const f = fixture();
  try {
    f.ability.onCreate({ parameters: {} });
    await f.appear();
    disk.writeFileSync(join(f.page.rootPath, 'boot-metrics.json'), JSON.stringify({
      authentication: { token: 'SECRET' }, log: 'SECRET',
      runtimeInstall: { phase: 'verifying', currentRuntimeDirectory: 'dsh-tavern-runtime-v13-12345678',
        previousRuntimeDirectory: 'dsh-tavern-runtime-v12-87654321', candidateRuntimeDirectory: '',
        errorCode: '', files: 4, bytes: 10, totalFiles: 8, totalBytes: 20, verifyMs: 12, token: 'SECRET' }
    }));
    f.page.refreshNodeStatus();
    await f.page.copyReport();
    const report = JSON.parse(f.clipboard());
    assert.equal(report.versions.node, '24.0');
    assert.equal(report.runtimeInstall.phase, 'verifying');
    assert.equal(report.runtimeInstall.files, 4);
    assert.equal(report.runtimeInstall.totalBytes, 20);
    assert.equal(report.runtimeInstall.verifyMs, 12);
    assert.equal(report.runtimeInstall.currentRuntimeDirectory, 'dsh-tavern-runtime-v13-12345678');
    assert.equal(Object.keys(report.runtimeInstall).length, 10);
    assert.doesNotMatch(f.clipboard(), /SECRET|authentication|nodeStatus|uiLog|entryUrl|nativeReport/);
    assert.doesNotMatch(f.page.hostReport, /SECRET/);
    assert.match(pageSource, /Text\('原生版本与安装状态'\)/);
    assert.doesNotMatch(pageSource.slice(pageSource.indexOf('private async copyReport'), pageSource.indexOf('private async chooseImport')), /this\.(uiLog|entryUrl|nodeState)/);
  } finally { f.cleanup(); }
});

test('authenticated web readiness auto-collapses installation diagnostics once and preserves manual reopening', async () => {
  const f = fixture();
  try {
    f.ability.onCreate({ parameters: {} });
    await f.appear();
    f.bridge.getStatus = () => JSON.stringify({ state: 'running',
      nodeStatus: JSON.stringify({ status: 'passed', entryUrl: 'http://127.0.0.1:1234/', entryOrigin: 'http://127.0.0.1:1234' }),
      versions: { node: '24.0', v8: '13.0', uv: '1.0' } });
    f.page.refreshNodeStatus();
    assert.equal(f.page.entryUrl !== '', true);
    assert.equal(f.page.showNativeStatus, false);
    f.page.showNativeStatus = true;
    f.page.refreshNodeStatus();
    assert.equal(f.page.showNativeStatus, true, 'a later status poll must not close a manually opened panel');
    f.page.showNativeStatus = false;
    f.page.refreshNodeStatus();
    assert.equal(f.page.showNativeStatus, false);
  } finally { f.cleanup(); }
});

test('retry and rollback atomically queue distinct parent operations without restarting Node', async () => {
  const f = fixture();
  try {
    f.ability.onCreate({ parameters: {} }); await f.appear();
    const starts = f.calls.filter(([op]) => op === 'start').length;
    const operation = join(f.root, 'dsh-runtime-operation.json');
    f.page.requestOperation('retry');
    const first = JSON.parse(disk.readFileSync(operation));
    assert.deepEqual({ ...first, id: 'unique' }, { schema: 1, action: 'retry', id: 'unique' });
    assert.ok(first.id);
    f.page.requestOperation('rollback');
    const second = JSON.parse(disk.readFileSync(operation));
    assert.equal(second.action, 'rollback'); assert.notEqual(second.id, first.id);
    assert.equal(f.calls.filter(([op, , dest]) => op === 'rename' && dest === operation).length, 2);
    assert.equal(f.calls.filter(([op]) => op === 'start').length, starts);
    assert.equal(f.calls.some(([op]) => op === 'stop'), false);
    assert.match(f.page.copyStatus, /下次冷启动/);
  } finally { f.cleanup(); }
});

test('Ability deadline counts pre-Node time, publishes timeout receipt before stopping, and forbids late launch', async () => {
  const f = fixture();
  try {
    f.ability.onCreate({ parameters: {} });
    assert.equal([...f.timers.values()][0].ms, 180000);
    f.setNow(180099); f.ability.onForeground();
    assert.equal(f.calls.some(([op]) => op === 'stop'), false);
    f.setNow(180100); f.ability.onForeground();
    const marker = join(f.storage.get('harmonyHostRoot'), 'startup-timeout.json');
    assert.deepEqual(JSON.parse(disk.readFileSync(marker)), { schema: 1, errorCode: 'STARTUP_TIMEOUT', elapsedMs: 180000, budgetMs: 180000 });
    const publication = f.calls.findIndex(([op, , dest]) => op === 'rename' && dest === marker);
    assert.ok(publication >= 0 && publication < f.calls.findIndex(([op]) => op === 'stop'));
    await f.appear();
    assert.equal(f.calls.filter(([op]) => op === 'start').length, 0);
    f.ability.onForeground();
    assert.equal(f.calls.filter(([op]) => op === 'stop').length, 1);
  } finally { f.cleanup(); }
});

test('native bridge publishes compiled versions before Node starts (no native log parsing)', () => {
  const native = disk.readFileSync(new URL('../harmonyos/host/entry/src/main/cpp/node_embed.cpp', import.meta.url), 'utf8');
  assert.match(native, /\\"versions\\"/);
  assert.match(native, /NODE_VERSION/);
  assert.match(native, /v8::V8::GetVersion\(\)/);
  assert.match(native, /uv_version_string\(\)/);
});

test('only the exact DEBUG verification Want isolates root, payload cache, operation state and home parent', async () => {
  for (const [debug, namespace, isolated] of [[true, 'reliability-v1', true], [false, 'reliability-v1', false],
    [true, '../../arbitrary', false], [true, undefined, false]]) {
    const f = fixture({ debug });
    try {
      f.ability.onCreate({ parameters: { harmonyVerificationNamespace: namespace, root: '/arbitrary' } });
      f.setNow(250); await f.appear();
      const parent = isolated ? join(f.root, 'reliability-verification-v1') : f.root;
      assert.equal(f.storage.get('harmonyFilesRoot'), parent);
      assert.equal(join(f.page.rootPath, '..'), parent);
      const launch = JSON.parse(disk.readFileSync(join(f.page.rootPath, 'launch.json')));
      assert.equal(launch.runtimePayload, join(parent, 'runtime-payload', f.sha, 'runtime-payload.tar.gz'));
      assert.equal(launch.preNodeElapsedMs, 150);
      f.page.requestOperation('retry');
      assert.equal(JSON.parse(disk.readFileSync(join(parent, 'dsh-runtime-operation.json'))).action, 'retry');
      assert.equal(disk.existsSync(join(parent, 'dsh-runtime-install-state.json')), false, 'UI must not own installer state');
    } finally { f.cleanup(); }
  }
});

test('already verified hash pair is reused without archive recopy', async () => {
  const f = fixture();
  try {
    f.ability.onCreate({ parameters: {} });
    const cache = join(f.root, 'runtime-payload', f.sha);
    disk.mkdirSync(cache, { recursive: true });
    disk.writeFileSync(join(cache, 'runtime-payload.json'), f.manifest);
    disk.writeFileSync(join(cache, 'runtime-payload.tar.gz'), f.archive);
    await f.appear();
    assert.equal(f.calls.some(([op, , dest]) => op === 'rename' && dest.startsWith(join(f.root, 'runtime-payload'))), false);
    assert.equal(f.calls.filter(([op]) => op === 'start').length, 1);
  } finally { f.cleanup(); }
});

test('persistent payload corruption never starts Node or publishes a pair; native UI shows a safe error', async () => {
  const f = fixture({ corruptAlways: true });
  try {
    f.ability.onCreate({ parameters: {} }); await f.appear();
    assert.equal(disk.existsSync(join(f.root, 'runtime-payload', f.sha)), false);
    assert.deepEqual(disk.readdirSync(join(f.root, 'runtime-payload')), []);
    assert.equal(f.context.resourceManager.openFiles.size, 0);
    assert.equal(f.calls.some(([op]) => op === 'start'), false);
    await f.page.copyReport();
    assert.equal(JSON.parse(f.clipboard()).runtimeInstall.errorCode, 'RUNTIME_PAYLOAD_CACHE_INVALID');
  } finally { f.cleanup(); }
});

test('frontend readiness in safe metrics cancels Ability deadline even without a mounted page', () => {
  const f = fixture();
  try {
    f.ability.onCreate({ parameters: {} });
    disk.writeFileSync(join(f.storage.get('harmonyHostRoot'), 'boot-metrics.json'), JSON.stringify({ timing: { frontendReady: true } }));
    f.setNow(180100);
    [...f.timers.values()][0].fn();
    assert.equal(f.calls.some(([op]) => op === 'stop'), false);
    assert.equal(disk.existsSync(join(f.storage.get('harmonyHostRoot'), 'startup-timeout.json')), false);
  } finally { f.cleanup(); }
});

test('collector-compatible numeric root and selection-compatible safe directory names are retained', async () => {
  const f = fixture();
  try {
    f.ability.onCreate({ parameters: {} }); await f.appear();
    assert.match(f.page.rootPath, /\/host-[0-9]+$/);
    for (const directory of ['dsh-runtime', 'dsh-runtime-perf-v2', 'dsh-tavern-runtime-device',
      'dsh-tavern-runtime-v12', 'dsh-tavern-runtime-v13-12345678-repair-abcdef12']) {
      disk.writeFileSync(join(f.page.rootPath, 'boot-metrics.json'), JSON.stringify({ runtimeInstall: {
        phase: 'confirmed', currentRuntimeDirectory: directory
      } }));
      f.page.refreshNodeStatus(); await f.page.copyReport();
      assert.equal(JSON.parse(f.clipboard()).runtimeInstall.currentRuntimeDirectory, directory);
    }
  } finally { f.cleanup(); }
});

test('native installation summary reports real bounded copy progress before Node launch', async () => {
  const f = fixture();
  try {
    f.ability.onCreate({ parameters: {} }); await f.appear();
    const copying = f.progress.filter(value => value.phase === 'copying');
    assert.ok(copying.length > 2);
    assert.ok(copying.some(value => value.bytes > 0 && value.bytes < value.totalBytes));
    assert.ok(copying.every(value => value.totalBytes === f.archive.length + Buffer.byteLength(f.manifest)));
    assert.ok(copying.some(value => value.files === 1 && value.totalFiles === 2));
  } finally { f.cleanup(); }
});

test('stale passed status cannot remount authenticated Web after the native host stops', async () => {
  const f = fixture();
  try {
    f.ability.onCreate({ parameters: {} }); await f.appear();
    const report = JSON.stringify({ status: 'passed', entryUrl: 'http://127.0.0.1/?token=SECRET', entryOrigin: 'http://127.0.0.1' });
    f.bridge.getStatus = () => JSON.stringify({ state: 'running', nodeStatus: report });
    f.page.refreshNodeStatus(); assert.ok(f.page.entryUrl);
    f.bridge.getStatus = () => JSON.stringify({ state: 'stopped', nodeStatus: report });
    f.page.refreshNodeStatus(); assert.equal(f.page.entryUrl, '');
  } finally { f.cleanup(); }
});

test('strict SDK mkdir rejects existing targets with numeric 13900015, even recursively', () => {
  const f = fixture();
  try {
    const existing = join(f.root, 'sdk-mkdir');
    f.fs.mkdirSync(existing, true);
    for (const recursive of [false, true]) {
      assert.throws(() => f.fs.mkdirSync(existing, recursive), error => error.code === 13900015 && error.message === 'File exists');
    }
  } finally { f.cleanup(); }
});

test('Ability-created host root is reused by UI startup without a second mkdir', async () => {
  const f = fixture();
  try {
    f.ability.onCreate({ parameters: {} });
    const root = f.storage.get('harmonyHostRoot');
    await f.appear();
    assert.equal(f.page.rootPath, root);
    assert.equal(f.calls.filter(([op, target]) => op === 'mkdir' && target === root).length, 1);
    assert.equal(f.calls.some(([op]) => op === 'mkdir-existing'), false);
    assert.equal(f.calls.filter(([op]) => op === 'start').length, 1);
  } finally { f.cleanup(); }
});

test('fresh cold launches share verified cache without re-mkdir or recopy, and repair it under its existing parent', async () => {
  for (const isolated of [false, true]) {
    const f = fixture();
    try {
      const parameters = isolated ? { harmonyVerificationNamespace: 'reliability-v1' } : {};
      const parent = isolated ? join(f.root, 'reliability-verification-v1') : f.root;
      const payloadParent = join(parent, 'runtime-payload');
      const cache = join(payloadParent, f.sha);
      const roots = new Set();
      for (let run = 0; run < 3; run++) {
        const before = f.calls.length;
        f.coldLaunch(parameters); await f.appear();
        roots.add(f.page.rootPath);
        assert.equal(f.calls.filter(([op]) => op === 'start').length, run + 1);
        if (run > 0) {
          const changes = f.calls.slice(before);
          assert.equal(changes.some(([op, target]) => op === 'mkdir' && (target === payloadParent || target.startsWith(payloadParent + '/'))), false);
          assert.equal(changes.some(([op, , destination]) => op === 'rename' && destination === cache), false);
        }
      }
      assert.equal(roots.size, 3, 'cold launches require distinct numeric host roots');
      assert.equal(f.calls.filter(([op, target]) => op === 'mkdir' && target === payloadParent).length, 1);
      // Force cache repair on a later cold start while its parent still exists.
      disk.writeFileSync(join(cache, 'runtime-payload.tar.gz'), 'damaged');
      f.coldLaunch(parameters); await f.appear();
      assert.equal(f.calls.filter(([op]) => op === 'start').length, 4);
      assert.equal(f.calls.filter(([op, target]) => op === 'mkdir' && target === payloadParent).length, 1);
      assert.equal(f.calls.some(([op]) => op === 'mkdir-existing'), false);
      assert.equal(digest(disk.readFileSync(join(cache, 'runtime-payload.tar.gz'))), f.sha);
      assert.equal(disk.readFileSync(join(cache, 'runtime-payload.json'), 'utf8'), f.manifest);
      assert.equal(f.context.resourceManager.openFiles.size, 0);
    } finally { f.cleanup(); }
  }
});

test('startup blocking fault requires DEBUG, exact verification namespace and exact fixed Want value', async () => {
  const cases = [
    [true, 'reliability-v1', 'block-startup-js', 'block-startup-js'],
    [false, 'reliability-v1', 'block-startup-js', ''],
    [true, undefined, 'block-startup-js', ''],
    [true, 'reliability-v2', 'block-startup-js', ''],
    [true, '../../arbitrary', 'block-startup-js', ''],
    [true, 'reliability-v1', undefined, ''],
    [true, 'reliability-v1', 'other-fault', ''],
    [true, 'reliability-v1', '/arbitrary/script.js', ''],
    [true, 'reliability-v1', 'while(true){}', ''],
    [true, 'reliability-v1', null, ''],
    [true, 'reliability-v1', { value: 'block-startup-js' }, '']
  ];
  for (const [debug, namespace, fault, expected] of cases) {
    const f = fixture({ debug });
    try {
      // A new Want must clear any stale in-process fault value.
      f.storage.set('harmonyVerificationFault', 'block-startup-js');
      f.ability.onCreate({ parameters: { harmonyVerificationNamespace: namespace, harmonyVerificationFault: fault } });
      assert.equal(f.storage.get('harmonyVerificationFault'), expected);
      await f.appear();
      assert.equal(f.calls.filter(([op]) => op === 'start').length, 1);
      const launch = JSON.parse(disk.readFileSync(join(f.page.rootPath, 'launch.json')));
      assert.equal(launch.harmonyVerificationFault, expected);
    } finally { f.cleanup(); }
  }
});

test('launch independently drops tampered fault storage outside the DEBUG isolation gate', async () => {
  for (const [debug, namespace, storedFault] of [
    [false, 'reliability-v1', 'block-startup-js'],
    [true, undefined, 'block-startup-js'],
    [true, 'reliability-v1', 'arbitrary-script-or-path']
  ]) {
    const f = fixture({ debug });
    try {
      f.ability.onCreate({ parameters: { harmonyVerificationNamespace: namespace } });
      f.storage.set('harmonyVerificationFault', storedFault);
      await f.appear();
      const launch = JSON.parse(disk.readFileSync(join(f.page.rootPath, 'launch.json')));
      assert.equal(launch.harmonyVerificationFault, '');
    } finally { f.cleanup(); }
  }
});

test('fixed startup fault is cleared on the next cold launch without an explicit fault Want', async () => {
  const f = fixture();
  try {
    f.coldLaunch({ harmonyVerificationNamespace: 'reliability-v1', harmonyVerificationFault: 'block-startup-js' });
    await f.appear();
    const previousRoot = f.page.rootPath;
    assert.equal(JSON.parse(disk.readFileSync(join(previousRoot, 'launch.json'))).harmonyVerificationFault, 'block-startup-js');
    f.coldLaunch({ harmonyVerificationNamespace: 'reliability-v1' }); await f.appear();
    assert.notEqual(f.page.rootPath, previousRoot);
    assert.equal(f.storage.get('harmonyVerificationFault'), '');
    assert.equal(JSON.parse(disk.readFileSync(join(f.page.rootPath, 'launch.json'))).harmonyVerificationFault, '');
  } finally { f.cleanup(); }
});

test('native timeout marker records actual monotonic dispatch elapsed and fixed budget, with no raw diagnostics', () => {
  const f = fixture();
  try {
    f.ability.onCreate({ parameters: { harmonyVerificationNamespace: 'reliability-v1', harmonyVerificationFault: 'block-startup-js' } });
    f.setNow(180450);
    [...f.timers.values()][0].fn();
    const marker = JSON.parse(disk.readFileSync(join(f.storage.get('harmonyHostRoot'), 'startup-timeout.json')));
    assert.deepEqual(marker, { schema: 1, errorCode: 'STARTUP_TIMEOUT', elapsedMs: 180350, budgetMs: 180000 });
    assert.equal(f.calls.filter(([op]) => op === 'stop').length, 1);
  } finally { f.cleanup(); }
});

test('system picker follows the web accept contract and returns only one explicitly selected URI', async () => {
  const f = fixture();
  try {
    f.ability.onCreate({ parameters: {} });
    f.page.rootPath = f.storage.get('harmonyHostRoot');
    const handled = [];
    for (const [accept, label] of [
      [['.png', '.json', '.charx', '.dshcard'], '人物卡|.json,.png,.dshcard'],
      [['.dshcard'], '静态DSH人物卡|.dshcard'],
      [['.json', 'application/json'], 'JSON 角色卡或世界书|.json'],
      [['.png', 'image/png'], 'PNG 角色卡|.png']
    ]) {
      await f.page.chooseImport({
        fileSelector: { getAcceptType: () => accept },
        result: { handleFileList: value => handled.push(value) }
      });
      assert.equal(JSON.stringify(f.pickerRequests.at(-1)), JSON.stringify({ fileSuffixFilters: [label], maxSelectNumber: 1 }));
      assert.deepEqual(handled.at(-1), [accept.length === 1 ? 'file://selected/card.dshcard' : 'file://selected/card.json']);
    }
    for (const accept of [
      ['image/*'],
      ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp']
    ]) {
      await f.page.chooseImport({
        fileSelector: { getAcceptType: () => accept },
        result: { handleFileList: value => handled.push(value) }
      });
      assert.equal(JSON.stringify(f.pickerRequests.at(-1)), JSON.stringify({
        fileSuffixFilters: ['图片|.png,.jpg,.jpeg,.webp,.gif,.bmp'], maxSelectNumber: 1
      }));
    }
    await f.page.chooseImport({
      fileSelector: { getAcceptType: () => ['.md', 'text/markdown'] },
      result: { handleFileList: value => { handled.push(value); } }
    });
    assert.equal(handled.length, 7);
    assert.equal(handled[6].length, 0);
    assert.equal(f.pickerRequests.length, 6);
    assert.match(f.page.uiLog, /文件选择取消或未完成/);
  } finally { f.cleanup(); }
});

for (const [phase, frontendReady] of [['booting', false], ['confirmed', true]]) {
  test(`native timeout overrides readable stale ${phase} metrics and cannot restore frontend readiness`, async () => {
    const f = fixture();
    try {
      f.ability.onCreate({ parameters: {} }); await f.appear();
      disk.writeFileSync(join(f.page.rootPath, 'boot-metrics.json'), JSON.stringify({
        runtimeInstall: { phase, errorCode: '', currentRuntimeDirectory: 'dsh-tavern-runtime-v13-12345678',
          candidateRuntimeDirectory: 'dsh-tavern-runtime-v14-87654321', verifyMs: 123 },
        timing: { frontendReady }
      }));
      f.storage.set('harmonyStartupTimedOut', true);
      f.storage.set('harmonyFrontendReady', false);
      // Native termination cannot update the already-written Node metrics file.
      f.bridge.getStatus = () => JSON.stringify({ state: 'stopped', nodeStatus: '',
        versions: { node: '24.0', v8: '13.0', uv: '1.0' } });
      f.page.refreshNodeStatus();
      await f.page.copyReport();
      const summary = JSON.parse(f.clipboard()).runtimeInstall;
      assert.deepEqual({ phase: summary.phase, errorCode: summary.errorCode,
        frontendReady: f.storage.get('harmonyFrontendReady') }, {
        phase: 'failed', errorCode: 'STARTUP_TIMEOUT', frontendReady: false
      });
      const displayed = JSON.parse(f.page.hostReport);
      assert.equal(displayed.phase, 'failed');
      assert.equal(displayed.errorCode, 'STARTUP_TIMEOUT');
      assert.equal(f.page.entryUrl, '');
    } finally { f.cleanup(); }
  });
}

test('normal host has no persistent toolbar; diagnostics is an exact same-origin native overlay', async () => {
  const f = fixture();
  try {
    f.ability.onCreate({ parameters: {} }); await f.appear();
    f.page.entryUrl = 'http://127.0.0.1:1234/'; f.page.entryOrigin = 'http://127.0.0.1:1234';
    f.page.showNativeStatus = false;
    assert.equal(f.page.interceptHostNavigation('https://example.invalid/__harmony_host__/diagnostics'), true);
    assert.equal(f.page.showNativeStatus, false);
    assert.equal(f.page.interceptHostNavigation('http://127.0.0.1:1234/__harmony_host__/diagnostics?command=retry'), false);
    assert.equal(f.page.showNativeStatus, false);
    assert.equal(f.page.interceptHostNavigation('http://127.0.0.1:1234/__harmony_host__/diagnostics'), true);
    assert.equal(f.page.showNativeStatus, true);
    assert.equal(f.calls.some(([op]) => op === 'stop'), false);
    assert.match(pageSource, /if \(this\.showNativeStatus\)[\s\S]*Button\('返回酒馆'\)/);
    assert.doesNotMatch(pageSource, /Button\('原生版本与安装状态'\)/);
    assert.match(pageSource, /\.expandSafeArea\(/);
  } finally { f.cleanup(); }
});

test('safe insets are converted once from physical pixels and refreshed without subtracting keyboard', () => {
  const f = fixture();
  try {
    f.page.getUIContext = () => ({ px2vp: value => value / 3 });
    f.storage.set('harmonySafeTopPx', 120); f.storage.set('harmonySafeBottomPx', 60);
    f.storage.set('harmonySafeLeftPx', 0); f.storage.set('harmonySafeRightPx', 0);
    f.page.refreshSafeInsets();
    assert.equal(f.page.safeTop, 40); assert.equal(f.page.safeBottom, 20);
    f.storage.set('harmonySafeTopPx', 0); f.storage.set('harmonySafeLeftPx', 120);
    f.page.refreshSafeInsets();
    assert.equal(f.page.safeTop, 0); assert.equal(f.page.safeLeft, 40);
    assert.doesNotMatch(abilitySource, /getWindowAvoidArea\(window\.AvoidAreaType\.TYPE_KEYBOARD\)/);
  } finally { f.cleanup(); }
});

test('post-ready native failure exposes repair without parsing empty or malformed Node status', async () => {
  const f = fixture();
  try {
    f.ability.onCreate({ parameters: {} }); await f.appear();
    for (const nodeStatus of ['', '{malformed']) {
      f.page.entryUrl = 'http://127.0.0.1:1234/'; f.page.entryOrigin = 'http://127.0.0.1:1234';
      f.page.showNativeStatus = false;
      f.bridge.getStatus = () => JSON.stringify({ state: 'failed', nodeStatus });
      f.page.refreshNodeStatus();
      assert.equal(f.page.showNativeStatus, true);
      assert.equal(f.page.entryUrl, ''); assert.equal(f.page.entryOrigin, '');
    }
    // Safe-area updates must have a layout-owned subscription, not depend on Node polling.
    for (const edge of ['Top', 'Bottom', 'Left', 'Right']) {
      assert.ok(pageSource.includes("@StorageLink('harmonySafe" + edge + "Px') @Watch('refreshSafeInsets')"));
    }
  } finally { f.cleanup(); }
});

test('orientation is requested even when optional window styling throws before content loads', async () => {
  const f = fixture();
  try {
    const orientations = [];
    f.ability.onWindowStageCreate({
      getMainWindowSync: () => ({
        setPreferredOrientation: value => { orientations.push(value); return Promise.resolve(); },
        setWindowBackgroundColor: () => { throw Error('window styling unavailable'); },
        on() {}, getWindowAvoidArea() { throw Error('unavailable'); },
        setWindowLayoutFullScreen: () => Promise.resolve()
      }),
      loadContent: (_, done) => done({ code: 0 })
    });
    assert.deepEqual(orientations, [8]);
    assert.equal(f.storage.get('harmonyWindowOrientation'), 'requested');
  } finally { f.cleanup(); }
});

test('host background follows only a validated webpage theme color and chooses readable system icons', async () => {
  const f = fixture();
  try {
    f.page.themeActive = true;
    await f.page.applyHostTheme('"#ffffff"');
    assert.equal(f.page.hostBackground, '#ffffff');
    assert.equal(f.page.systemIconColor, '#000000');
    await f.page.applyHostTheme('#202020');
    assert.equal(f.page.hostBackground, '#202020');
    assert.equal(f.page.systemIconColor, '#ffffff');
    await f.page.applyHostTheme('javascript:run()');
    assert.equal(f.page.hostBackground, '#202020');
  } finally { f.cleanup(); }
});

test('a delayed page theme result cannot style a window after the originating page disappears', async () => {
  const f = fixture();
  try {
    let resolve;
    f.page.themeActive = true;
    f.page.entryUrl = 'http://127.0.0.1:1234/';
    f.page.controller.runJavaScript = () => new Promise(done => { resolve = done; });
    f.page.refreshPageTheme();
    f.page.aboutToDisappear();
    resolve('"#ffffff"');
    await new Promise(done => setImmediate(done));
    assert.equal(f.page.hostBackground, '#17191f');
  } finally { f.cleanup(); }
});

test('native save accepts only a fixed same-origin ticket and import picker limits saves to dshsave', async () => {
  const f = fixture();
  try {
    f.page.entryOrigin='http://127.0.0.1:1234';f.page.entryUrl=f.page.entryOrigin+'/';
    assert.equal(f.page.interceptHostNavigation(f.page.entryOrigin+'/__harmony_host__/backup-save/12345678-1234-4234-8234-123456789abc'),true);
    await new Promise(done=>setImmediate(done));
    assert.equal(f.calls.filter(([op])=>op==='backup-save').length,1);
    assert.equal(f.page.interceptHostNavigation(f.page.entryOrigin+'/__harmony_host__/backup-save/../bad'),true);
    assert.equal(f.calls.filter(([op])=>op==='backup-save').length,1);
    const lists=[];
    f.page.chooseImport({fileSelector:{getAcceptType:()=>['.dshsave','.zip']},result:{handleFileList:value=>lists.push(value)}});
    await new Promise(done=>setImmediate(done));
    assert.deepEqual(Array.from(f.pickerRequests[0].fileSuffixFilters),['DSH可恢复存档|.dshsave']);
  } finally { f.cleanup(); }
});

test('static card writes dispatch only for a main-frame same-origin typed ticket', async()=>{
 const f=fixture()
 try {
  f.page.entryOrigin='http://127.0.0.1:1234'
  const ticket='12345678-1234-4234-8234-123456789abc'
  const route='/__harmony_host__/card-archive-save/'
  for(const [url,main] of [
   [f.page.entryOrigin+route+ticket,false],
   [f.page.entryOrigin+route+ticket+'?url=other',true],
   ['https://example.invalid'+route+ticket,true]
  ]) assert.equal(f.page.interceptHostNavigation(url,main),true)
  assert.equal(f.calls.filter(([op])=>op==='backup-save').length,0)
  assert.equal(f.page.interceptHostNavigation(f.page.entryOrigin+route+ticket),true)
  await new Promise(done=>setImmediate(done))
  const actions=f.calls.filter(([op])=>op==='backup-save')
  assert.deepEqual(actions,[['backup-save',f.page.entryOrigin,ticket,'card-archive']])
 }finally{f.cleanup()}
})

test('previous save cleanup cannot clear a new static card export status',async()=>{
 const f=fixture()
 try{
  f.page.entryOrigin='http://127.0.0.1:1234'
  const ticket='12345678-1234-4234-8234-123456789abc'
  await f.page.saveGameBackup(ticket)
  const previous=[...f.timers.values()].find(item=>item.ms===6000)
  assert.ok(previous)
  let finished
  f.page.backupWriter.save=async(_origin,_ticket,_context,progress)=>{
   progress('正在写入静态人物卡包')
   return await new Promise(resolve=>{finished=resolve})
  }
  const active=f.page.saveStaticDocument(ticket,'card-archive')
  previous.fn()
  assert.equal(f.page.backupStatus,'正在写入静态人物卡包')
  assert.equal(f.page.backupActive,true)
  finished('saved')
  await active
 }finally{f.cleanup()}
})

test('picker finishes once on synchronous failure, asynchronous failure and page exit', async () => {
  let mode = 'constructor', resolveOld;
  const f = fixture({
    constructPicker() { if (mode === 'constructor') throw Error('constructor failure'); },
    select() {
      if (mode === 'invoke') throw Error('invoke failure');
      if (mode === 'reject') return Promise.reject(Error('async failure'));
      if (mode === 'pending') return new Promise(resolve => { resolveOld = resolve; });
      return Promise.resolve(['file://new']);
    }
  });
  const requests = [];
  const start = () => {
    const results = [];
    requests.push(results);
    return f.page.chooseImport({
      fileSelector: { getAcceptType: () => ['.json'] },
      result: { handleFileList: uris => results.push(Array.from(uris)) }
    });
  };
  try {
    await start();
    mode = 'invoke'; await start();
    mode = 'reject'; await start();
    mode = 'pending'; const old = start();
    const count = f.pickerRequests.length;
    await start();
    assert.equal(f.pickerRequests.length, count);
    f.page.aboutToDisappear();
    mode = 'success'; await start();
    resolveOld(['file://stale']); await old;
    assert.deepEqual(requests, [[[]], [[]], [[]], [[]], [[]], [['file://new']]]);
  } finally { f.cleanup(); }
});

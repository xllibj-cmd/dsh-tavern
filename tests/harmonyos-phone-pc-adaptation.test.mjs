import test from 'node:test';
import assert from 'node:assert/strict';
import * as disk from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { Worker } from 'node:worker_threads';
import vm from 'node:vm';
import { createMobileComposerBridge } from '../tavern-plugin/lib/domain/mobile-composer-client.js';
import { createTemplateHistoryWorkerChannel } from '../tavern-plugin/lib/domain/template-history-pipe.js';

const require = createRequire(import.meta.url);
const hostRoot = new URL('../harmonyos/host/', import.meta.url);
const readHost = rel => disk.readFileSync(new URL(rel, hostRoot), 'utf8');
const digest = value => createHash('sha256').update(value).digest('hex');

function loadArkTs(source, name, globals) {
  let code = source
    .replace(/^import .*;\r?\n/gm, '')
    .replace(/@(Entry|Component)\s*/g, '')
    .replace(/@State\s*/g, '')
    .replace(/@StorageLink\('[^']+'\)\s*@Watch\('[^']+'\)\s*/g, '')
    .replace('struct Index', 'class Index')
    .replace('export default class', 'class');
  if (name === 'Index') code = code.slice(0, code.indexOf('  build()')) + '}';
  return vm.runInNewContext(stripTypeScriptTypes(code) + `\n${name}`, globals);
}

function createHostFixture({ deviceType = 'phone' } = {}) {
  const root = disk.mkdtempSync(join(tmpdir(), 'harmony-adapt-'));
  const archive = Buffer.alloc(150000, 65);
  const sha = digest(archive);
  const manifest = JSON.stringify({ archive: { sha256: sha, bytes: archive.length } });
  const storage = new Map();
  const intervals = new Map();
  const jsCalls = [];
  const windowOps = [];
  const pickerRequests = [];
  let nextTimer = 1;
  const context = {
    filesDir: root,
    resourceManager: {
      async getRawFileContent() { return Buffer.from(manifest); },
      async getRawFd(rawPath) {
        const bytes = rawPath.endsWith('.tar.gz') ? archive
          : rawPath.endsWith('runtime-payload.json') ? Buffer.from(manifest)
          : Buffer.from('// fixture');
        const file = join(root, 'raw-' + nextTimer++);
        disk.writeFileSync(file, bytes);
        const fd = disk.openSync(file, 'r');
        this.openFiles.set(rawPath, fd);
        return { fd, offset: 0, length: bytes.length };
      },
      openFiles: new Map(),
      async closeRawFd(rawPath) { disk.closeSync(this.openFiles.get(rawPath)); this.openFiles.delete(rawPath); }
    }
  };
  const positions = new Map();
  const fs = {
    OpenMode: { CREATE: 1, WRITE_ONLY: 2, TRUNC: 4 },
    WhenceType: { SEEK_SET: 0 },
    accessSync: disk.existsSync,
    mkdirSync: (p, r = false) => disk.mkdirSync(p, { recursive: r }),
    openSync: p => ({ fd: disk.openSync(p, 'w') }),
    closeSync: f => disk.closeSync(typeof f === 'number' ? f : f.fd),
    writeSync: (fd, v) => disk.writeSync(fd, typeof v === 'string' ? v : Buffer.from(v)),
    async write(fd, v) { return disk.writeSync(fd, Buffer.from(v)); },
    lseek(fd, offset) { positions.set(fd, offset); return offset; },
    async read(fd, buffer, options) {
      const count = disk.readSync(fd, new Uint8Array(buffer), 0, options.length, positions.get(fd));
      positions.set(fd, positions.get(fd) + count);
      return count;
    },
    renameSync: disk.renameSync,
    readTextSync: p => disk.readFileSync(p, 'utf8'),
    statSync: disk.statSync,
    unlinkSync: disk.unlinkSync,
    rmdirSync: p => disk.rmSync(p, { recursive: true }),
    fsyncSync: disk.fsyncSync
  };
  const bgOps = [];
  const windowHandlers = new Map();
  const mainWindow = {
    setPreferredOrientation: value => { windowOps.push(['orientation', value]); return Promise.resolve(); },
    setWindowDecorVisible: visible => { windowOps.push(['decorVisible', visible]); },
    setWindowLimits: limits => { windowOps.push(['limits', limits]); return Promise.resolve(limits); },
    setWindowLayoutFullScreen: full => { windowOps.push(['fullScreen', full]); return Promise.resolve(); },
    setWindowBackgroundColor: color => { windowOps.push(['bg', color]); },
    setWindowContainerColor: (a, b) => { windowOps.push(['containerColor', a, b]); },
    setWindowSystemBarProperties: props => { windowOps.push(['bars', props]); return Promise.resolve(); },
    isInFreeWindowMode: () => deviceType === '2in1',
    getWindowStatus: () => deviceType === '2in1' ? 4 : 1,
    getWindowAvoidArea: () => ({
      topRect: { height: 90 }, bottomRect: { height: 60 }, leftRect: { width: 0 }, rightRect: { width: 0 }
    }),
    on: (ev, fn) => { windowOps.push(['on', ev, typeof fn]); windowHandlers.set(ev, fn); },
    off: (ev, fn) => { windowOps.push(['off', ev, typeof fn]); windowHandlers.delete(ev); }
  };
  const globals = {
    HostBackgroundTask: class {
      shouldKeepRunning(dev, running) { return dev !== '2in1' && running; }
      async acquire() { bgOps.push('acquire'); return true; }
      async release() { bgOps.push('release'); }
    },
    MobileSaveWriter: class { cancel() {} async save() { return 'saved'; } },
    fs,
    hash: { async hash(p) { return digest(disk.readFileSync(p)); } },
    util: { TextDecoder: { create: () => ({ decodeToString: b => Buffer.from(b).toString() }) }, generateRandomUUID: () => 'u-' + nextTimer++ },
    deviceInfo: { deviceType },
    systemDateTime: { TimeType: { STARTUP: 0 }, getUptime: () => 100 },
    BuildProfile: { DEBUG: false },
    AppStorage: { get: k => storage.get(k), setOrCreate: (k, v) => storage.set(k, v) },
    probe: {
      startNode: () => {},
      stopNode: () => {},
      getStatus: () => JSON.stringify({
        state: 'running',
        nodeStatus: JSON.stringify({ status: 'passed', entryUrl: 'http://127.0.0.1:9230/', entryOrigin: 'http://127.0.0.1:9230' }),
        versions: { node: '24.2.0', v8: '13.6', uv: '1.50' }
      })
    },
    window: {
      Orientation: { AUTO_ROTATION_RESTRICTED: 8 },
      PixelUnit: { PX: 0, VP: 1 },
      WindowStatusType: { FULL_SCREEN: 1, FLOATING: 4, SPLIT_SCREEN: 5 },
      AvoidAreaType: { TYPE_SYSTEM: 0, TYPE_CUTOUT: 1, TYPE_KEYBOARD: 3, TYPE_NAVIGATION_INDICATOR: 4 },
      getLastWindow: async () => mainWindow
    },
    FileSelectorMode: { FileOpenMode: 0, FileOpenMultipleMode: 1 },
    hilog: { error() {}, warn() {} },
    webview: { WebviewController: class { runJavaScript(s) { jsCalls.push(s); return Promise.resolve('"#17191f"'); } } },
    UIAbility: class {},
    picker: {
      DocumentViewPicker: class {
        select(options) {
          pickerRequests.push(options);
          return Promise.resolve(['file://a.charx', 'file://b.png']);
        }
      }
    },
    pasteboard: { MIMETYPE_TEXT_PLAIN: 'text', createData: (_, t) => t, getSystemPasteboard: () => ({ setData: async () => {} }) },
    setTimeout: () => nextTimer++,
    clearTimeout() {},
    setInterval: (fn, ms) => { const id = nextTimer++; intervals.set(id, { fn, ms }); return id; },
    clearInterval: id => intervals.delete(id),
    console
  };
  const Ability = loadArkTs(readHost('entry/src/main/ets/entryability/EntryAbility.ets'), 'EntryAbility', globals);
  const Page = loadArkTs(readHost('entry/src/main/ets/pages/Index.ets'), 'Index', globals);
  const ability = new Ability();
  ability.context = context;
  const page = new Page();
  page.getUIContext = () => ({ getHostContext: () => context, px2vp: px => px / 3 });
  return {
    root, ability, page, storage, intervals, jsCalls, windowOps, pickerRequests, mainWindow, bgOps, windowHandlers,
    cleanup: () => disk.rmSync(root, { recursive: true, force: true })
  };
}

test('阶段1A：后台暂停轮询、就绪降频与安全区脏检查去重', async () => {
  const f = createHostFixture({ deviceType: 'phone' });
  try {
    f.ability.onCreate({ parameters: {} });
    f.page.deviceType = 'phone';
    f.page.freeWindowMode = false;
    f.page.isForeground = true;
    f.page.aboutToAppear();
    for (let i = 0; i < 200 && f.page.running; i++) await new Promise(r => setImmediate(r));
    assert.equal(f.page.entryUrl, 'http://127.0.0.1:9230/');
    assert.equal(f.page.showNativeStatus, false);
    assert.equal([...f.intervals.values()][0]?.ms, 5000, '认证就绪且诊断折叠后轮询降频至 5000ms');

    f.jsCalls.length = 0;
    f.page.publishSafeInsets();
    assert.equal(f.jsCalls.length, 0, '相同安全区快照不再重复注入 JS 触发回流');
    f.page.safeTop = 32;
    f.page.publishSafeInsets();
    assert.equal(f.jsCalls.length, 1, '安全区实际变化时立即推送');
    f.page.publishSafeInsets(true);
    assert.equal(f.jsCalls.length, 2, 'force=true 时强制推送');

    f.page.isForeground = false;
    f.page.onForegroundChanged();
    assert.equal(f.intervals.size, 0, '切后台立即暂停轮询');
    f.page.isForeground = true;
    f.page.onForegroundChanged();
    assert.equal(f.intervals.size, 1, '回前台恢复轮询');

    f.page.interceptHostNavigation('http://127.0.0.1:9230/__harmony_host__/diagnostics', true);
    assert.equal([...f.intervals.values()][0]?.ms, 1000, '打开诊断面板时调整为 1000ms');
  } finally { f.cleanup(); }
});

test('阶段1A：ArkUI 样式合并 padding、深色字色及 C++/NAPI 与 fsync 优化', () => {
  const index = readHost('entry/src/main/ets/pages/Index.ets');
  assert.doesNotMatch(index, /\.padding\(\d+\)\.padding\(/, '不存在被后续 .padding 覆盖的链式调用');
  assert.match(index, /Text\('DSH Tavern'\)\.fontSize\(22\)\.fontWeight\(FontWeight\.Bold\)\.fontColor\(this\.systemIconColor\)/);
  assert.match(index, /libuv ' \+ \(this\.nativeVersions\.uv \|\| 'unknown'\)\)\.fontSize\(12\)\.fontColor\(this\.systemIconColor\)/);

  const embed = readHost('entry/src/main/cpp/node_embed.cpp');
  assert.match(embed, /sysconf\(_SC_NPROCESSORS_ONLN\)/);
  assert.match(embed, /includeLog \? ReadBounded\(state\.logPath\) : ""/);

  const dts = readHost('entry/src/main/cpp/types/libdsh_probe/index.d.ts');
  assert.doesNotMatch(dts, /childProbe/);

  const boot = readHost('entry/src/main/resources/rawfile/node-runtime/boot-server.cjs');
  assert.match(boot, /fs\.fsyncSync\(fd\)/);
  const installer = readHost('entry/src/main/resources/rawfile/node-runtime/runtime-installer.cjs');
  assert.match(installer, /this\.verifiedDirs = new Set\(\)/);
  assert.match(installer, /fs\.fsyncSync\(fd\)/);
  const tx = readHost('entry/src/main/resources/rawfile/node-runtime/runtime-transactions.cjs');
  assert.match(tx, /skipPostExtractVerify:true/);
});

test('阶段1B：PC 实体键盘发消息保持输入框焦点、移动端保持收起键盘，安全区 CSS 优先级修复', () => {
  const makeEnv = (attrs, finePointer) => {
    const events = [];
    const input = { value: 'hello', isConnected: true, blur() { events.push('blur'); } };
    const env = {
      document: {
        querySelector: () => input,
        activeElement: input,
        documentElement: { getAttribute: k => attrs[k] ?? null }
      },
      matchMedia: q => ({ matches: finePointer && q.includes('fine') }),
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
      dispatchEvent: e => events.push(e),
      location: { assign: url => events.push(url) }
    };
    return { env, events };
  };

  const pc = makeEnv({ 'data-dsh-host-device': '2in1', 'data-dsh-host-keyboard': 'hidden' }, true);
  const pcBridge = createMobileComposerBridge(pc.env);
  pcBridge.activate('s1');
  const t1 = pcBridge.begin('s1', 'hello');
  t1.bind('r1'); t1.accept(); t1.observed({ reason: 'observed' });
  assert.equal(pc.events.includes('blur'), false, 'PC 2in1 发送后不丢失输入框焦点');
  assert.equal(pc.events.includes('/__harmony_host__/keyboard-hide'), false);

  const phone = makeEnv({ 'data-dsh-host-device': 'phone', 'data-dsh-host-keyboard': 'shown' }, false);
  const phoneBridge = createMobileComposerBridge(phone.env);
  phoneBridge.activate('s1');
  const t2 = phoneBridge.begin('s1', 'hello');
  t2.bind('r2'); t2.accept(); t2.observed({ reason: 'observed' });
  assert.equal(phone.events.includes('blur'), true, '手机触控输入发送后仍自动收起软键盘');
  assert.equal(phone.events.includes('/__harmony_host__/keyboard-hide'), true);

  const css = disk.readFileSync(new URL('../tavern-plugin/lib/client-assets/tavern.css', import.meta.url), 'utf8');
  assert.match(css, /:root\[data-dsh-host-edge-to-edge="true"\] :is\(\.pI_x6G_frame, \[data-slot="root"\] > \[class\*="_frame"\]\)/);
  assert.match(css, /padding-top: var\(--dsh-host-safe-top, 0px\) !important;/);
  assert.match(css, /:root\[data-dsh-host-edge-to-edge="true"\] body\.dsh-tavern-shell-active \[data-mobile-nav="frame"\] > :first-child \{\s*padding-top: 0 !important;/);

  const chatPatch = disk.readFileSync(new URL('../tavern-plugin/lib/domain/mobile-chat-window-client.js', import.meta.url), 'utf8');
  assert.match(chatPatch, /el\.addEventListener\("pointerdown", pointerdown/);
  assert.match(chatPatch, /window\.removeEventListener\("pointerup", pointerend/);
});

test('阶段2A：鸿蒙 PC（2in1）自由窗口配置、标题栏保留、容器主题色与 CHARX/多选文件选择器', async () => {
  const f = createHostFixture({ deviceType: '2in1' });
  try {
    assert.equal(JSON.parse(readHost('AppScope/resources/base/element/string.json')).string[0].value, 'DSH Tavern');
    assert.equal(JSON.parse(readHost('entry/src/main/resources/base/element/string.json')).string[2].value, 'DSH Tavern');

    f.ability.onCreate({ parameters: {} });
    assert.equal(f.storage.get('harmonyDeviceType'), '2in1');
    assert.equal(f.storage.get('harmonyFreeWindowMode'), true);

    f.ability.onWindowStageCreate({
      getMainWindowSync: () => f.mainWindow,
      loadContent: (_, done) => done({ code: 0 })
    });
    assert.equal(f.windowOps.some(([op]) => op === 'orientation'), false, '2in1 不强行调用手机旋转 API');
    assert.equal(f.windowOps.some(([op]) => op === 'fullScreen'), false, '2in1 自由窗口不强行铺满覆盖系统标题栏');
    assert.ok(f.windowOps.some(([op, v]) => op === 'decorVisible' && v === true));
    assert.ok(f.windowOps.some(([op, l]) => op === 'limits' && l.minWidth === 420 && l.minHeight === 560 && l.pixelUnit === 1));
    assert.ok(f.windowOps.some(([op, c]) => op === 'containerColor' && c === '#17191f'));
    assert.equal(f.storage.get('harmonySafeTopPx'), 0);

    f.page.deviceType = '2in1';
    f.page.freeWindowMode = true;
    f.page.isForeground = true;
    f.page.aboutToAppear();
    for (let i = 0; i < 200 && f.page.running; i++) await new Promise(r => setImmediate(r));
    const launch = JSON.parse(disk.readFileSync(join(f.page.rootPath, 'launch.json'), 'utf8'));
    assert.equal(launch.deviceType, '2in1', 'launch.json 透传 2in1 设备类型');

    f.jsCalls.length = 0;
    f.page.publishSafeInsets(true);
    assert.equal(f.jsCalls.length, 1);
    assert.match(f.jsCalls[0], /data-dsh-host-device', '2in1'/);
    assert.match(f.jsCalls[0], /data-dsh-host-edge-to-edge', 'false'/);

    const selected = [];
    await f.page.chooseImport({
      fileSelector: { getAcceptType: () => ['.PNG', '.JSON', '.CHARX', '.DSHCARD'], getMode: () => 1 },
      result: { handleFileList: uris => selected.push(uris) }
    });
    assert.deepEqual(Array.from(f.pickerRequests[0].fileSuffixFilters), ['人物卡|.json,.png,.charx,.dshcard']);
    assert.equal(f.pickerRequests[0].maxSelectNumber, 20);
    assert.deepEqual(selected[0], ['file://a.charx', 'file://b.png']);

    await f.page.applyHostTheme('"#f8f8f8"');
    assert.ok(f.windowOps.some(([op, a, b]) => op === 'containerColor' && a === '#f8f8f8' && b === '#f8f8f8'));

    f.ability.onWindowStageDestroy();
    assert.ok(f.windowOps.some(([op, ev]) => op === 'off' && ev === 'avoidAreaChange'));
    assert.ok(f.windowOps.some(([op, ev]) => op === 'off' && ev === 'freeWindowModeChange'));
  } finally { f.cleanup(); }
});

test('阶段2B：PC（2in1）解耦完整桌面能力、业务就绪校验与 worker_threads 同步历史通道', async () => {
  const { resolveDeviceType, createHarmonyDesktopPatches } = require('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/boot-server.cjs');
  assert.equal(resolveDeviceType({ deviceType: '2in1' }, {}), '2in1');
  assert.equal(resolveDeviceType({ deviceType: 'tablet' }, {}), 'tablet');
  assert.equal(resolveDeviceType({ deviceType: 'evil' }, {}), 'phone');

  const patches = createHarmonyDesktopPatches('/tmp/home');
  const tavernPatch = patches.find(p => p.id === 'dsh-tavern');
  assert.ok(tavernPatch);
  assert.equal(tavernPatch.config?.mobileCapabilities, undefined, '2in1 桌面补丁不锁定 harmonyos-basic');
  assert.equal(patches.some(p => p.id === 'ui-agent-preset'), false, '2in1 不禁用预设与桌面功能');
  assert.equal(patches.some(p => p.id === 'tool-bash' && p.disabled === true), true, '2in1 仍禁用 OHOS 沙箱不支持的 bash');

  let exports, mount;
  const frames = [], rpcCalls = [], fetchMethods = [];
  vm.runInNewContext(readHost('entry/src/main/resources/rawfile/node-runtime/host-readiness/client.js'), {
    window: { __ModuleLoader__: { load({ factory }) { exports = factory(() => ({ useEffect(fn) { mount = fn; } })); } } },
    globalThis: { __DSH_HARMONY_BOOT_ID__: 'pc-boot', __DSH_HARMONY_CAPABILITIES__: { mode: 'harmonyos-desktop', deviceType: '2in1' } },
    requestAnimationFrame(fn) { frames.push(fn); return frames.length; },
    cancelAnimationFrame() {},
    setTimeout, clearTimeout, AbortSignal,
    async fetch(url) {
      fetchMethods.push(url);
      return { ok: true, async json() { return { ok: true, capabilities: { mode: 'desktop' } }; } };
    },
    console: { error() {} }
  });
  const stable = { getSnapshot: () => 'connected', subscribe: () => () => {} };
  exports.apply({
    connection: {
      state: stable,
      generation: { ...stable, getSnapshot: () => ({ id: 1 }) },
      rpc: { async call(_c, _e, payload) { rpcCalls.push(payload); return { ok: true, value: { frontendReady: payload.businessReady } }; } }
    },
    slots: { register(_o, C) { C(); return () => {}; } },
    effect(fn) { fn(); }
  });
  const cleanup = mount();
  while (frames.length) frames.shift()();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(fetchMethods, [
    '/api/dsh-tavern/getMobileCapabilities',
    '/api/dsh-tavern/listCards',
    '/api/dsh-tavern/listSessions'
  ]);
  assert.equal(rpcCalls[0].businessReady, true);
  cleanup();

  const channel = createTemplateHistoryWorkerChannel(async args => {
    if (args.messageId === 'err') throw new Error('HISTORY_DENIED');
    return { id: args.messageId, text: '历史内容:' + args.token };
  });
  const pipeUrl = new URL('../tavern-plugin/lib/domain/template-history-pipe.js', import.meta.url).href;
  const workerCode = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { createTemplateHistoryWorkerClient } from ${JSON.stringify(pipeUrl)};
    const readHistory = createTemplateHistoryWorkerClient(workerData.port, workerData.signal);
    const ok = readHistory({ token: 't1', messageId: 'm42' });
    let errMsg = '';
    try { readHistory({ token: 't1', messageId: 'err' }); } catch (e) { errMsg = e.message; }
    parentPort.postMessage({ ok, errMsg });
  `;
  const worker = new Worker(workerCode, {
    eval: true,
    workerData: { port: channel.workerPort, signal: channel.signalBuffer },
    transferList: [channel.workerPort]
  });
  const result = await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  channel.close();
  await worker.terminate();
  assert.deepEqual(result.ok, { id: 'm42', text: '历史内容:t1' });
  assert.equal(result.errMsg, 'HISTORY_DENIED');
});
test('阶段3A：HostBackgroundTask 手机按需申请/回前台释放/异步竞态回滚，PC（2in1）不申请', async () => {
  const calls = [];
  let resolveStart = null;
  const HostBackgroundTask = loadArkTs(
    readHost('entry/src/main/ets/background/HostBackgroundTask.ets').replace('export class ', 'class '),
    'HostBackgroundTask',
    {
      wantAgent: {
        OperationType: { START_ABILITY: 2 },
        WantAgentFlags: { UPDATE_PRESENT_FLAG: 1 },
        getWantAgent: async info => { calls.push(['wantAgent', info.wants[0].bundleName]); return { token: 'wa' }; }
      },
      backgroundTaskManager: {
        BackgroundMode: { DATA_TRANSFER: 1 },
        BackgroundTaskMode: { MODE_DATA_TRANSFER: 1 },
        ContinuousTaskRequest: class { isModeSupported() { return true; } },
        startBackgroundRunning: async (_ctx, mode) => {
          calls.push(['start', mode]);
          if (resolveStart) await new Promise(r => { resolveStart = r; });
        },
        stopBackgroundRunning: async () => { calls.push(['stop']); }
      }
    }
  );
  const ctx = { abilityInfo: { bundleName: 'io.github.flizzywine.dshtavern.host', name: 'EntryAbility' } };
  const task = new HostBackgroundTask();
  assert.equal(task.shouldKeepRunning('phone', true), true);
  assert.equal(task.shouldKeepRunning('phone', false), false);
  assert.equal(task.shouldKeepRunning('2in1', true), false, 'PC 2in1 不申请手机 DATA_TRANSFER 后台长时任务');

  assert.equal(await task.acquire(ctx), true);
  assert.equal(task.isActive(), true);
  await task.release(ctx);
  assert.equal(task.isActive(), false);
  assert.deepEqual(calls.map(c => c[0]), ['wantAgent', 'start', 'stop']);

  calls.length = 0;
  let resumeStart;
  resolveStart = true;
  const HostBgRace = loadArkTs(
    readHost('entry/src/main/ets/background/HostBackgroundTask.ets').replace('export class ', 'class '),
    'HostBackgroundTask',
    {
      wantAgent: {
        OperationType: { START_ABILITY: 2 },
        WantAgentFlags: { UPDATE_PRESENT_FLAG: 1 },
        getWantAgent: async () => ({ token: 'wa' })
      },
      backgroundTaskManager: {
        BackgroundMode: { DATA_TRANSFER: 1 },
        BackgroundTaskMode: { MODE_DATA_TRANSFER: 1 },
        ContinuousTaskRequest: class { isModeSupported() { return true; } },
        startBackgroundRunning: async () => { calls.push('start'); await new Promise(r => { resumeStart = r; }); },
        stopBackgroundRunning: async () => { calls.push('rollback-stop'); }
      }
    }
  );
  const race = new HostBgRace();
  const pending = race.acquire(ctx);
  await new Promise(r => setImmediate(r));
  await race.release(ctx);
  resumeStart();
  assert.equal(await pending, false, '异步申请期间切回前台须立即回滚释放');
  assert.equal(race.isActive(), false);
  assert.deepEqual(calls, ['start', 'rollback-stop']);

  const fPhone = createHostFixture({ deviceType: 'phone' });
  const fPc = createHostFixture({ deviceType: '2in1' });
  try {
    fPhone.ability.onCreate({ parameters: {} });
    fPhone.storage.set('harmonyHostRunning', true);
    fPhone.ability.onBackground();
    fPhone.ability.onForeground();
    assert.deepEqual(fPhone.bgOps, ['acquire', 'release']);

    fPc.ability.onCreate({ parameters: {} });
    fPc.storage.set('harmonyHostRunning', true);
    fPc.ability.onBackground();
    assert.equal(fPc.bgOps.includes('acquire'), false, '2in1 切后台不触发手机 DATA_TRANSFER 申请');
  } finally {
    fPhone.cleanup();
    fPc.cleanup();
  }
});

test('阶段3B：PC（2in1）保存期间拦截关闭、端口占用错误码归一化与 ArkWeb 防误缩放', async () => {
  const { normalizeBootError } = require('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/boot-server.cjs');
  const err1 = normalizeBootError(Object.assign(new Error('listen EADDRINUSE 127.0.0.1:9230'), { code: 'EADDRINUSE' }), 9230);
  assert.equal(err1.message, 'WEB_ORIGIN_PORT_9230_IN_USE');
  assert.match(err1.message, /^[A-Z][A-Z0-9_]{0,80}$/, '错误码须满足安全摘要白名单格式');

  const f = createHostFixture({ deviceType: '2in1' });
  try {
    f.ability.onCreate({ parameters: {} });
    f.ability.onWindowStageCreate({
      getMainWindowSync: () => f.mainWindow,
      loadContent: (_, done) => done({ code: 0 })
    });
    const willClose = f.windowHandlers.get('windowWillClose');
    assert.equal(typeof willClose, 'function', '2in1 注册 windowWillClose 保护回调');
    assert.equal(await willClose(), false, '未在保存存档时允许正常关闭窗口');

    f.storage.set('harmonyBackupActive', true);
    assert.equal(await willClose(), true, '存档保存期间拦截误关窗口');
    assert.match(f.storage.get('harmonyCloseGuardNotice'), /存档正在保存/);
    f.page.onCloseGuardNotice();
    assert.match(f.page.backupStatus, /存档正在保存/);
    assert.equal(f.storage.get('harmonyCloseGuardNotice'), '');

    assert.match(f.page.describeRuntimeError('WEB_ORIGIN_PORT_9230_IN_USE'), /端口被占用/);
    assert.match(f.page.describeRuntimeError('STARTUP_TIMEOUT'), /180 秒/);
    assert.match(f.page.describeRuntimeError('RUNTIME_INSTALL_SPACE_INSUFFICIENT'), /存储空间不足/);

    const indexSource = readHost('entry/src/main/ets/pages/Index.ets');
    assert.match(indexSource, /\.zoomAccess\(false\)/);
    assert.match(indexSource, /\.overviewModeAccess\(false\)/);
  } finally { f.cleanup(); }
});
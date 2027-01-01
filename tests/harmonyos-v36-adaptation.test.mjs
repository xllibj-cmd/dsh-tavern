import test from 'node:test';
import assert from 'node:assert/strict';
import * as disk from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { isMobileRuntime } from '../tavern-plugin/lib/domain/mobile-runtime.js';
import { coverImageAsPng } from '../tavern-plugin/lib/domain/card-cover-image.js';
import { createTemplateHistoryWorkerChannel } from '../tavern-plugin/lib/domain/template-history-pipe.js';
import { createServerTemplateRuntime } from '../tavern-plugin/lib/domain/server-template-runtime.js';
import { createJitlessXxhashWebAssembly } from '../tavern-plugin/lib/domain/jitless-xxhash.js';
import { cardFileAccept } from '../tavern-plugin/lib/domain/card-file-formats.js';

const require = createRequire(import.meta.url);
const hostRoot = new URL('../harmonyos/host/', import.meta.url);
const readHost = (rel) => disk.readFileSync(new URL(rel, hostRoot), 'utf8');

function loadArkTs(source, name, globals) {
  let code = source
    .replace(/^import .*;\r?\n/gm, '')
    .replace(/@(Entry|Component)\s*/g, '')
    .replace(/@State\s*/g, '')
    .replace(/@StorageLink\('[^']+'\)\s*@Watch\('[^']+'\)\s*/g, '')
    .replace('struct Index', 'class Index')
    .replace('export default class', 'class')
    .replace('export class ', 'class ');
  if (name === 'Index') code = code.slice(0, code.indexOf('  build()')) + '}';
  return vm.runInNewContext(stripTypeScriptTypes(code) + `\n${name}`, globals);
}

test('v3.6 鸿蒙双端资源分级：phone/tablet 归移动端预算，2in1 归桌面完整预算', () => {
  assert.equal(isMobileRuntime({ DSH_TAVERN_HARMONY_DEVICE: 'phone' }, 'openharmony'), true);
  assert.equal(isMobileRuntime({ DSH_TAVERN_HARMONY_DEVICE: 'tablet' }, 'openharmony'), true);
  assert.equal(isMobileRuntime({ DSH_TAVERN_RUNTIME_HOST: 'harmonyos' }, 'linux'), true);
  assert.equal(
    isMobileRuntime({ DSH_TAVERN_HARMONY_DEVICE: '2in1', DSH_TAVERN_RUNTIME_HOST: 'harmonyos-desktop' }, 'openharmony'),
    false,
  );
  assert.equal(isMobileRuntime({}, 'linux'), false);
});

test('v3.6 --jitless 无 WebAssembly 封面转码兜底：PNG 透传，JPG/WebP 给出可读中文提示而非 ReferenceError', async () => {
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  const pass = await coverImageAsPng(pngHeader);
  assert.equal(pass, pngHeader);

  const jpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const originalWasm = globalThis.WebAssembly;
  try {
    Object.defineProperty(globalThis, 'WebAssembly', { value: undefined, configurable: true, writable: true });
    await assert.rejects(() => coverImageAsPng(jpegHeader), /离线运行环境不支持服务端转码 JPG\/WebP/);
  } finally {
    Object.defineProperty(globalThis, 'WebAssembly', { value: originalWasm, configurable: true, writable: true });
  }
});

test('v3.6 服务端提示词模板 worker_threads 通道：真实 jsdom EJS 渲染 + 环境变量隔离 + 同步历史通道', async () => {
  process.env.TAVERN_V36_SECRET_PROBE = 'must-not-leak';
  const runtime = createServerTemplateRuntime({
    transport: 'worker',
    rpc: async (method, args) => {
      if (method === 'getFullPromptTemplateState') {
        return {
          state: {
            sessionId: args.sessionId,
            chatId: args.sessionId,
            stateRevision: 0,
            lifecycleRevision: 0,
            chat: [],
            chat_metadata: { variables: {} },
          },
          environment: {
            name1: '你',
            name2: 'Test',
            this_chid: '0',
            characters: [
              {
                name: 'Test',
                mes_example: '',
                description: '',
                personality: '',
                scenario: '',
                data: { name: 'Test', extensions: {} },
              },
            ],
            extension_settings: { regex: [], variables: { global: {} }, EjsTemplate: { enabled: true } },
            world_names: [],
            selected_world_info: [],
            worldbooks: {},
            dsh: { model: 'first', regexScripts: [] },
          },
        };
      }
      if (method === 'countFullTemplateTokens') return { tokens: args.text.length };
      return { updated: true };
    },
  });
  try {
    const info = await runtime.inspect('s1');
    assert.equal(info.executor, 'worker');
    const rendered = await runtime
      .forSession('s1')
      .render(
        '<%= 21 * 2 %>-<%= structuredClone.constructor("return process")().env.TAVERN_V36_SECRET_PROBE || "isolated" %>',
      );
    assert.equal(rendered.text, '42-isolated');
  } finally {
    delete process.env.TAVERN_V36_SECRET_PROBE;
    await runtime.dispose();
  }

  const channel = createTemplateHistoryWorkerChannel(async (args) => ({ ok: true, id: args.messageId }));
  const pipeUrl = new URL('../tavern-plugin/lib/domain/template-history-pipe.js', import.meta.url).href;
  const worker = new Worker(
    `
    import { parentPort, workerData } from 'node:worker_threads';
    import { createTemplateHistoryWorkerClient } from ${JSON.stringify(pipeUrl)};
    const readHistory = createTemplateHistoryWorkerClient(workerData.port, workerData.signal);
    parentPort.postMessage(readHistory({ token: 't', messageId: 'm1' }));
  `,
    {
      eval: true,
      execArgv: [],
      workerData: { port: channel.workerPort, signal: channel.signalBuffer },
      transferList: [channel.workerPort],
    },
  );
  const reply = await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  channel.close();
  await worker.terminate();
  assert.deepEqual(reply, { ok: true, id: 'm1' });
});

test('v3.6 鸿蒙引导层、清单、原生壳安全区与自由窗口/多格式选择器契约', async () => {
  const boot = require('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/boot-server.cjs');
  const installer = require('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/runtime-installer.cjs');
  assert.equal(boot.ADAPTED_DSH_VERSION, '0.2.2-rc.5');
  assert.ok(boot.TAVERN_V36_BUNDLES.includes('dsh-tavern-stage'));
  assert.ok(boot.TAVERN_V36_BUNDLES.includes('dsh-asset-library'));
  assert.ok(boot.TAVERN_V36_BUNDLES.includes('dsh-tavern-tts'));
  assert.equal(boot.resolveDeviceType({ deviceType: '2in1' }, {}), '2in1');
  assert.equal(boot.normalizeBootError({ code: 'EADDRINUSE' }, 9230).message, 'WEB_ORIGIN_PORT_9230_IN_USE');
  assert.equal(
    boot.PLATFORM_PATCHES.some((patch) => patch.id === 'directory-picker' && patch.disabled === true),
    false,
  );
  const readinessPkg = JSON.parse(
    readHost('entry/src/main/resources/rawfile/node-runtime/host-readiness/package.json'),
  );
  assert.ok(readinessPkg.dsh?.client?.external?.includes('react'));
  const hostOverlays = boot.createHostOverlayPatches({
    tavern: true,
    homeRoot: '/tmp/dsh-home-harmony-v3',
    readinessModule: '/tmp/host/host-readiness/index.mjs',
  });
  const readinessRow = hostOverlays
    .flatMap((p) => (Array.isArray(p.insert) ? p.insert : []))
    .find((r) => r.id === 'harmony-readiness');
  assert.equal(readinessRow?.name, 'file:///tmp/host/host-readiness/index.mjs');
  assert.ok(hostOverlays.some((p) => p.id === 'dsh-tavern' && Array.isArray(p.inject)));
  const bootSrc = readHost('entry/src/main/resources/rawfile/node-runtime/boot-server.cjs');
  assert.match(bootSrc, /overlays:\s*structuredClone\(hostOverlays\)/);
  assert.ok(bootSrc.includes('HOST_READINESS_CLIENT_MISSING'));

  const v36Payload = {
    schema: 1,
    hostCompatibility: 'harmony-v36-v1',
    kind: 'harmony-tavern-runtime-payload',
    runtimeDirectory: 'dsh-tavern-runtime-v61-12345678',
    dshVersion: '0.2.2-rc.5',
    archive: { sha256: 'a'.repeat(64), bytes: 1024 },
    runtime: { files: 10, bytes: 2048, treeSha256: 'b'.repeat(64) },
    profile: { schema: 2, name: 'harmony-tavern', dshVersion: '0.2.2-rc.5', dataProfile: 'tavern' },
  };
  assert.equal(installer.validatePayloadManifest(v36Payload).dshVersion, '0.2.2-rc.5');
  assert.equal(
    installer.validateRuntimeManifest(
      {
        kind: 'harmony-tavern-v36',
        dshVersion: '0.2.2-rc.5',
        files: 10,
        bytes: 2048,
        treeSha256: 'b'.repeat(64),
        profile: { name: 'harmony-tavern', dataProfile: 'tavern' },
      },
      v36Payload,
    ).kind,
    'harmony-tavern-v36',
  );
  assert.throws(
    () => installer.validatePayloadManifest({ ...v36Payload, dshVersion: '9.9.9' }),
    /RUNTIME_HOST_INCOMPATIBLE/,
  );

  const mod = JSON.parse(readHost('entry/src/main/module.json5'));
  assert.deepEqual(mod.module.deviceTypes, ['phone', 'tablet', '2in1']);
  assert.deepEqual(mod.module.abilities[0].supportWindowMode, ['fullscreen', 'split', 'floating']);
  assert.equal(mod.module.abilities[0].minWindowWidth, 420);
  assert.equal(mod.module.abilities[0].minWindowHeight, 560);

  const pickerRequests = [];
  const openedLinks = [];
  const Page = loadArkTs(readHost('entry/src/main/ets/pages/Index.ets'), 'Index', {
    MobileSaveWriter: class {
      cancel() {}
      async save() {
        return 'saved';
      }
    },
    AppStorage: { get: () => '2in1', setOrCreate() {} },
    FileSelectorMode: { FileOpenMode: 0, FileOpenMultipleMode: 1 },
    picker: {
      DocumentViewPicker: class {
        async select(opt) {
          pickerRequests.push(opt);
          return ['file://novel.epub'];
        }
      },
    },
    webview: { WebviewController: class {} },
    console,
  });
  const page = new Page();
  page.getUIContext = () => ({
    getHostContext: () => ({
      filesDir: tmpdir(),
      openLink: async (link, opts) => {
        openedLinks.push({ link, opts });
      },
    }),
    px2vp: (px) => px,
  });
  page.entryOrigin = 'http://127.0.0.1:9230';
  const received = [];
  await page.chooseImport({
    fileSelector: { getAcceptType: () => ['.txt', '.md', '.epub'], getMode: () => 1 },
    result: { handleFileList: (uris) => received.push(uris) },
  });
  assert.deepEqual(Array.from(pickerRequests[0].fileSuffixFilters), ['剧本与文本素材|.txt,.md,.epub']);
  assert.equal(pickerRequests[0].maxSelectNumber, 20);
  assert.deepEqual(received[0], ['file://novel.epub']);

  await page.chooseImport({
    fileSelector: { getAcceptType: () => [], getMode: () => 1 },
    result: { handleFileList: (uris) => received.push(uris) },
  });
  assert.equal(pickerRequests[1].fileSuffixFilters, undefined);
  assert.equal(pickerRequests[1].maxSelectNumber, 20);
  assert.deepEqual(received[1], ['file://novel.epub']);

  // 鸿蒙文件选择器放行的后缀与网页 accept（card-file-formats.js）一致：导入人物卡含卡片 ZIP，更新人物卡不含。
  const pickWith = async (accept) => {
    await page.chooseImport({
      fileSelector: { getAcceptType: () => accept.split(','), getMode: () => 1 },
      result: { handleFileList: (uris) => received.push(uris) },
    });
    return Array.from(pickerRequests.at(-1).fileSuffixFilters);
  };
  const importFilters = await pickWith(cardFileAccept());
  assert.equal(importFilters.length, 1);
  assert.equal(importFilters[0].split('|')[0], '人物卡');
  assert.deepEqual(
    importFilters[0].split('|')[1].split(',').sort(),
    cardFileAccept()
      .split(',')
      .filter((token) => token.startsWith('.'))
      .sort(),
  );
  assert.deepEqual(await pickWith(cardFileAccept(['card', 'archive'])), ['人物卡|.json,.png,.charx,.dshcard']);
  // 只放行 accept 里声明过的后缀，不再多放行 .jsonl。
  assert.deepEqual(await pickWith('.json,.png'), ['角色卡或世界书|.json,.png']);

  // 「测量对话底栏」读出键盘态与横向留白，真机上据此判断空白来自手势区、挖孔还是别处。
  const dom = new JSDOM(
    `<!doctype html><html data-dsh-host-keyboard="shown"><body>
    <div class="pI_x6G_frame" style="width: 390px; padding-bottom: 28px"><div class="pI_x6G_centerCol" style="width: 370px"></div></div>
    <div data-composer-seat style="height: 40px; padding-bottom: 6px"></div></body></html>`,
    { url: 'http://127.0.0.1:9230/', runScripts: 'outside-only' },
  );
  const pageRoot = dom.window.document.documentElement;
  pageRoot.style.setProperty('--dsh-keyboard-inset', '12px');
  pageRoot.style.setProperty('--dsh-host-safe-left', '12px');
  page.entryUrl = 'http://127.0.0.1:9230/';
  page.themeActive = true;
  page.controller = { runJavaScript: async (script) => JSON.stringify(dom.window.eval(script)) };
  await page.measureBottomLayout();
  assert.match(
    page.bottomLayoutReport,
    /^底栏 窗口／可视区／手势区／外框／对话／滚动区／底栏／输入框／统计栏：-?\d+( \/ -?\d+){8}\n键盘垫高／底栏下边距／外框下边距／键盘：12 \/ 6 \/ 28 \/ shown\n横向 窗口宽／可视区宽／外框左／外框右／中心列左／中心列宽／宿主左／宿主右／环境左／环境右／环境底：-?\d+ \/ -?\d+ \/ -1 \/ -1 \/ -1 \/ 0 \/ 12 \/ 0 \/ 0 \/ 0 \/ 0$/,
  );
  dom.window.close();

  // 横屏时左右只下发系统栏与导航条：侧边挖孔不把整页往里推。
  const insetScripts = [];
  page.safeTop = 40;
  page.safeBottom = 0;
  page.safeLeft = 40;
  page.safeRight = 40;
  page.sideSystemLeftPx = 6;
  page.sideSystemRightPx = 0;
  page.lastInsetsSignature = '';
  page.controller = {
    runJavaScript: async (script) => {
      insetScripts.push(script);
      return 'null';
    },
  };
  page.publishSafeInsets(true);
  assert.match(insetScripts[0], /const values = \[40,0,6,0\];/);

  assert.equal(page.interceptHostNavigation('about:blank', true), true);
  assert.equal(page.interceptHostNavigation('about:blank', false), false);
  assert.equal(
    page.interceptHostNavigation(
      'http://127.0.0.1:9230/__harmony_host__/open-external?url=' +
        encodeURIComponent('https://chat.deepseek.com/oauth'),
      true,
    ),
    true,
  );
  assert.equal(openedLinks[0]?.link, 'https://chat.deepseek.com/oauth');

  const patchYml = disk.readFileSync(new URL('../tavern-plugin/cordis.patch.yml', import.meta.url), 'utf8');
  assert.match(patchYml, /tool-bash[\s\S]{0,160}DSH_TAVERN_RUNTIME_HOST/);
  const clientMain = disk.readFileSync(new URL('../tavern-plugin/src/client/main.js', import.meta.url), 'utf8');
  assert.match(
    clientMain,
    /if\s*\(globalThis\.__DSH_HARMONY_BOOT_ID__\)\s*\{\s*props\.inputRef\.current\?\.click\(\);\s*return;\s*\}/,
  );
});
test('v3.6 仓库外工作区 bundle 薄标记与虚拟符号链接重定向（含 CJS/ESM 与相对 patch 改写）', async () => {
  const boot = require('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/boot-server.cjs');
  const sandbox = disk.mkdtempSync(join(tmpdir(), 'dsh-v36-markers-'));
  try {
    const runtimeRoot = join(sandbox, 'runtime');
    const profileDir = join(sandbox, 'home', 'profiles', 'tavern');
    const installAnchor = join(runtimeRoot, 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
    disk.mkdirSync(join(runtimeRoot, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true });
    disk.writeFileSync(installAnchor, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }));

    const tavernDir = join(runtimeRoot, 'tavern-plugin');
    const assetDir = join(tavernDir, 'packages', 'dsh-asset-library');
    disk.mkdirSync(join(tavernDir, 'lib'), { recursive: true });
    disk.mkdirSync(join(assetDir, 'lib'), { recursive: true });
    disk.writeFileSync(
      join(tavernDir, 'package.json'),
      JSON.stringify({
        name: 'dsh-tavern-plugin',
        type: 'module',
        exports: { '.': './lib/index.js', './package.json': './package.json' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }),
    );
    disk.writeFileSync(
      join(tavernDir, 'cordis.patch.yml'),
      '- insert:\n    - id: dsh-tavern\n      name: dsh-tavern-plugin\n',
    );
    disk.writeFileSync(join(tavernDir, 'lib', 'index.js'), 'export const tag = "real-tavern";\n');

    disk.writeFileSync(
      join(assetDir, 'package.json'),
      JSON.stringify({
        name: 'dsh-asset-library',
        type: 'module',
        exports: { '.': './lib/index.js', './client': './lib/client.cjs', './package.json': './package.json' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }),
    );
    disk.writeFileSync(
      join(assetDir, 'cordis.patch.yml'),
      '- insert:\n    - id: dsh-asset-library\n      name: ./lib/index.js\n',
    );
    disk.writeFileSync(join(assetDir, 'lib', 'helper.js'), 'export const helper = "from-real-dir";\n');
    disk.writeFileSync(
      join(assetDir, 'lib', 'index.js'),
      'export { helper } from "./helper.js";\nexport const id = "real-asset";\n',
    );
    disk.writeFileSync(join(assetDir, 'lib', 'client.cjs'), 'module.exports = { client: true };\n');

    const redirects = boot.ensureWorkspaceBundleMarkers(profileDir, runtimeRoot);
    const assetMarkerDir = join(profileDir, 'node_modules', 'dsh-asset-library');
    assert.equal(redirects.get(assetMarkerDir), assetDir);
    assert.equal(disk.existsSync(join(assetMarkerDir, 'package.json')), true);
    assert.equal(disk.existsSync(join(assetMarkerDir, 'cordis.patch.yml')), true);
    assert.equal(disk.existsSync(join(assetMarkerDir, 'lib', 'index.js')), false);

    const patches = [
      { insert: [{ id: 'dsh-asset-library', name: pathToFileURL(join(assetMarkerDir, 'lib', 'index.js')).href }] },
    ];
    boot.rewriteMarkerPatchEntries(patches, redirects);
    assert.equal(patches[0].insert[0].name, pathToFileURL(join(assetDir, 'lib', 'index.js')).href);

    const hooks = boot.installProfileModuleResolution(
      join(sandbox, 'home', 'profiles'),
      installAnchor,
      runtimeRoot,
      redirects,
    );
    try {
      const markerEntryUrl = pathToFileURL(join(assetMarkerDir, 'lib', 'index.js')).href;
      const esmLoaded = await import(markerEntryUrl);
      assert.equal(esmLoaded.id, 'real-asset');
      assert.equal(esmLoaded.helper, 'from-real-dir');

      const bareLoaded = await import('dsh-tavern-plugin');
      assert.equal(bareLoaded.tag, 'real-tavern');

      const markerReq = createRequire(join(assetMarkerDir, 'package.json'));
      assert.equal(markerReq.resolve('./lib/client.cjs'), join(assetDir, 'lib', 'client.cjs'));
      assert.equal(markerReq.resolve('dsh-asset-library/client'), join(assetDir, 'lib', 'client.cjs'));
    } finally {
      hooks.deregister();
    }
  } finally {
    disk.rmSync(sandbox, { recursive: true, force: true });
  }
});
test('v3.6 鸿蒙沙箱 HOME/TMPDIR/AGENTS_HOME 兜底与细粒度错误码分类', () => {
  const boot = require('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/boot-server.cjs');
  const saved = {
    HOME: process.env.HOME,
    AGENTS_HOME: process.env.AGENTS_HOME,
    TMPDIR: process.env.TMPDIR,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    USER: process.env.USER,
  };
  const sandbox = disk.mkdtempSync(join(tmpdir(), 'dsh-v36-env-'));
  try {
    const homeDir = join(sandbox, 'dsh-home-harmony-v3');
    delete process.env.HOME;
    delete process.env.TMPDIR;
    const envInfo = boot.ensureSandboxEnvironment(homeDir);
    assert.equal(process.env.HOME, homeDir);
    assert.equal(process.env.AGENTS_HOME, join(homeDir, '.agents'));
    assert.equal(process.env.TMPDIR, join(homeDir, 'tmp'));
    assert.equal(homedir(), homeDir);
    assert.equal(disk.existsSync(envInfo.workspaceRoot), true);

    assert.equal(
      boot.classifyBootErrorCode(new Error('PROFILE_BUNDLES_SKIPPED'), 'profile'),
      'PROFILE_BUNDLES_SKIPPED',
    );
    assert.equal(
      boot.classifyBootErrorCode(new Error('SESSION_LIST_HTTP:404'), 'authentication'),
      'SESSION_LIST_HTTP_404',
    );
    assert.equal(
      boot.classifyBootErrorCode(
        Object.assign(new Error('uv_os_homedir returned ENOENT'), { code: 'ERR_SYSTEM_ERROR' }),
        'plugins',
      ),
      'HOST_PLUGINS_ERR_SYSTEM_ERROR',
    );
    assert.equal(
      boot.classifyBootErrorCode(new TypeError('cannot read /secret/path?token=abc'), 'client-graph'),
      'HOST_CLIENT_GRAPH_TYPE_ERROR',
    );
    assert.match(boot.classifyBootErrorCode(new Error('raw /path?token=123'), 'plugins'), /^[A-Z][A-Z0-9_]{0,80}$/);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    disk.rmSync(sandbox, { recursive: true, force: true });
  }
});
test('v3.6 纯 JS xxHash 替身与引擎内置 xxhash-wasm 逐位一致：导出对齐、一次性、流式与内存增长', async () => {
  const engine = disk.readFileSync(
    new URL('../tavern-plugin/lib/vendor/st-prompt-template/server-artifact/engine.js', import.meta.url),
    'utf8',
  );
  const destructure = /async function K\(\)\{return function\(e\)\{const\{exports:\{([^}]+)\}/.exec(engine);
  const embedded = /const D=new Uint8Array\(\[([\d,]+)\]\)/.exec(engine);
  assert.ok(destructure && embedded, 'engine.js 的 xxhash 加载器或 wasm 模块已变化');
  const names = destructure[1].split(',').map((part) => part.split(':')[0].trim());
  assert.deepEqual(names, [
    'mem',
    'xxh32',
    'xxh64',
    'init32',
    'update32',
    'digest32',
    'init64',
    'update64',
    'digest64',
  ]);

  const reference = (await WebAssembly.instantiate(Uint8Array.from(embedded[1].split(',').map(Number)))).instance
    .exports;
  const shim = (await createJitlessXxhashWebAssembly().instantiate()).instance.exports;
  for (const name of names) assert.equal(typeof shim[name], name === 'mem' ? 'object' : 'function', name);

  let state = 0x9e3779b9;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state & 0xff;
  };
  const DATA = 4096,
    STATE = 256,
    SAVE = 256;
  const prepare = (mem, length) => {
    while (mem.buffer.byteLength < DATA + length + 64) mem.grow(1);
  };
  // 引擎把状态结构体读出保存，每次更新前再写回内存。
  const streamed = (exports, bits, seed, chunks) => {
    exports['init' + bits](STATE, seed);
    let saved = new Uint8Array(exports.mem.buffer.slice(STATE, STATE + SAVE));
    for (const chunk of chunks) {
      new Uint8Array(exports.mem.buffer, STATE, SAVE).set(saved);
      new Uint8Array(exports.mem.buffer, DATA, chunk.length).set(chunk);
      exports['update' + bits](STATE, DATA, chunk.length);
      saved = new Uint8Array(exports.mem.buffer.slice(STATE, STATE + SAVE));
    }
    new Uint8Array(exports.mem.buffer, STATE, SAVE).set(saved);
    return exports['digest' + bits](STATE);
  };
  for (const length of [0, 1, 3, 4, 7, 8, 14, 15, 16, 17, 31, 32, 33, 63, 64, 65, 100, 1000, 4097]) {
    const bytes = Uint8Array.from({ length }, random);
    prepare(reference.mem, length);
    prepare(shim.mem, length);
    new Uint8Array(reference.mem.buffer, DATA, length).set(bytes);
    new Uint8Array(shim.mem.buffer, DATA, length).set(bytes);
    for (const seed of [0, 1, 4919, 0xffffffff]) {
      assert.equal(
        shim.xxh32(DATA, length, seed),
        reference.xxh32(DATA, length, seed),
        `xxh32 len=${length} seed=${seed}`,
      );
      assert.equal(
        shim.xxh64(DATA, length, seed),
        reference.xxh64(DATA, length, BigInt(seed)),
        `xxh64 len=${length} seed=${seed}`,
      );
    }
    assert.equal(
      shim.xxh64(DATA, length, 0xffffffffffffffffn),
      reference.xxh64(DATA, length, 0xffffffffffffffffn),
      `xxh64 max seed len=${length}`,
    );
    const chunks = [];
    for (let offset = 0; offset < length; offset += 7)
      chunks.push(bytes.subarray(offset, Math.min(offset + 7, length)));
    assert.equal(streamed(shim, 32, 4919, chunks), reference.xxh32(DATA, length, 4919), `streamed32 len=${length}`);
    assert.equal(streamed(shim, 64, 4919n, chunks), reference.xxh64(DATA, length, 4919n), `streamed64 len=${length}`);
  }
});

test('v3.6 鸿蒙沉浸式底部安全区只垫一次；窄窗口输入卡片居中', () => {
  const tavernCss = disk.readFileSync(
    new URL('../tavern-plugin/lib/client-assets/tavern.css', import.meta.url),
    'utf8',
  );
  // 外框的底部内边距取宿主下发的手势区高度，并盖过移动端布局包按 env() 加的 !important 声明。
  const frameRule =
    /:root\[data-dsh-host-edge-to-edge="true"\] :is\(\.pI_x6G_frame, \[data-mobile-nav="frame"\], \[data-slot="root"\] > \[class\*="_frame"\]\):has\(\[data-phase="active"\] \[data-composer-seat\]\) \{[^}]*\}/.exec(
      tavernCss,
    );
  assert.ok(frameRule, '缺少鸿蒙外框的底部安全区规则');
  assert.match(
    frameRule[0],
    /padding-bottom: var\(--dsh-host-gesture-bottom, var\(--dsh-host-safe-bottom, 0px\)\) !important;/,
  );
  // 输入座只保留键盘垫高：规则排在两条带 env() 的旧规则之后，特异性 (0,4,0) 也高于它们的 (0,2,1)。
  const seatRule =
    ':root[data-dsh-host-edge-to-edge="true"].dsh-tavern-viewport-pinned [data-composer-seat],\n:root[data-dsh-host-edge-to-edge="true"].dsh-tavern-coarse-play [data-composer-seat] {\n  padding-bottom: var(--dsh-keyboard-inset, 0px);\n}';
  assert.ok(tavernCss.includes(seatRule), '缺少鸿蒙输入座的底部规则');
  const envSeatRules = [
    ...tavernCss.matchAll(
      /html\.dsh-tavern-(?:viewport-pinned|coarse-play) \[data-composer-seat\] \{[^}]*env\(safe-area-inset-bottom[^}]*\}/g,
    ),
  ];
  assert.equal(envSeatRules.length, 2);
  for (const rule of envSeatRules)
    assert.ok(tavernCss.indexOf(rule[0]) < tavernCss.indexOf(seatRule), '鸿蒙规则必须排在带 env() 的输入座规则之后');
  assert.doesNotMatch(seatRule, /safe-area-inset-bottom/);
  // 窄窗口下宿主 InputBar 根节点被拍平成 display: contents，卡片靠 align-self 居中，否则贴到列的左缘。
  assert.match(
    tavernCss,
    /\[data-composer-seat\]:has\(\.dsh-tavern-dock-actions, \.dsh-tavern-mobile-dock-toggle\) \[data-slot="conversation\.composer\.bar"\] > :has\(> \[data-composer-card\]\) \{ display: contents; \}/,
  );
  assert.match(
    tavernCss,
    /\[data-composer-seat\]:has\(\.dsh-tavern-dock-actions, \.dsh-tavern-mobile-dock-toggle\) \[data-composer-card\] \{ order: 4; align-self: center; \}/,
  );
});
test('v3.6 鸿蒙横屏与键盘态：页面主体不为侧边挖孔整列让位，键盘弹出后外框不再垫手势区', () => {
  const stored = new Map();
  const areas = {
    0: { topRect: { height: 112 }, bottomRect: { height: 0 }, leftRect: { width: 0 }, rightRect: { width: 0 } },
    1: { topRect: { height: 0 }, bottomRect: { height: 0 }, leftRect: { width: 40 }, rightRect: { width: 0 } },
    4: { topRect: { height: 0 }, bottomRect: { height: 28 }, leftRect: { width: 6 }, rightRect: { width: 0 } },
  };
  const Ability = loadArkTs(readHost('entry/src/main/ets/entryability/EntryAbility.ets'), 'EntryAbility', {
    UIAbility: class {},
    HostBackgroundTask: class {},
    probe: {},
    fs: {},
    hilog: { warn() {}, error() {} },
    window: { AvoidAreaType: { TYPE_SYSTEM: 0, TYPE_CUTOUT: 1, TYPE_KEYBOARD: 3, TYPE_NAVIGATION_INDICATOR: 4 } },
    AppStorage: { setOrCreate: (key, value) => stored.set(key, value), get: (key) => stored.get(key) },
    console,
  });
  const ability = new Ability();
  ability.mainWindow = { getWindowAvoidArea: (type) => areas[type] };
  ability.freeWindowMode = false;
  ability.updateSafeAreas();
  assert.equal(stored.get('harmonySafeLeftPx'), 40);
  assert.equal(stored.get('harmonySideSystemLeftPx'), 6);
  assert.equal(stored.get('harmonySideSystemRightPx'), 0);
  assert.equal(stored.get('harmonySafeTopPx'), 112);
  assert.equal(stored.get('harmonyGestureBottomPx'), 28);
  ability.freeWindowMode = true;
  ability.updateSafeAreas();
  assert.equal(stored.get('harmonySideSystemLeftPx'), 0);
  assert.equal(stored.get('harmonySideSystemRightPx'), 0);

  const tavernCss = disk.readFileSync(
    new URL('../tavern-plugin/lib/client-assets/tavern.css', import.meta.url),
    'utf8',
  );
  const frameSelector =
    ':is\\(\\.pI_x6G_frame, \\[data-mobile-nav="frame"\\], \\[data-slot="root"\\] > \\[class\\*="_frame"\\]\\)';
  const gestureRule = new RegExp(
    ':root\\[data-dsh-host-edge-to-edge="true"\\] ' +
      frameSelector +
      ':has\\(\\[data-phase="active"\\] \\[data-composer-seat\\]\\) \\{[^}]*\\}',
  ).exec(tavernCss);
  assert.ok(gestureRule, '缺少鸿蒙外框的手势区规则');
  const keyboardRule = new RegExp(
    ':root\\[data-dsh-host-edge-to-edge="true"\\]\\[data-dsh-host-keyboard="shown"\\] ' +
      frameSelector +
      ' \\{[^}]*\\}',
  ).exec(tavernCss);
  assert.ok(keyboardRule, '缺少鸿蒙键盘弹出时的外框规则');
  assert.match(keyboardRule[0], /padding-bottom: 0px !important;/);
  assert.ok(tavernCss.indexOf(keyboardRule[0]) > tavernCss.indexOf(gestureRule[0]), '键盘规则必须排在手势区规则之后');
});
test('v3.6 鸿蒙构建期去重与白名单裁剪：扁平提升重复 zod 且保留许可证与运行期必需资源', async () => {
  const { hoistScopedDuplicatePackages, pruneRuntimeBloat } = await import(
    '../harmonyos/host/tools/stage-tavern-runtime.mjs'
  );
  const sandbox = disk.mkdtempSync(join(tmpdir(), 'dsh-v36-prune-'));
  try {
    const nm = join(sandbox, 'node_modules');
    const writeFileAt = (rel, content = 'x') => {
      const full = join(sandbox, rel);
      disk.mkdirSync(join(full, '..'), { recursive: true });
      disk.writeFileSync(full, content);
    };
    writeFileAt('node_modules/zod/package.json', JSON.stringify({ name: 'zod', version: '4.6.5' }));
    for (const pkg of ['dsh-a', 'dsh-b', 'dsh-c']) {
      writeFileAt(
        `node_modules/@deepseek-ai/${pkg}/node_modules/zod/package.json`,
        JSON.stringify({ name: 'zod', version: '4.6.6' }),
      );
      writeFileAt(`node_modules/@deepseek-ai/${pkg}/node_modules/zod/index.js`, 'export const v = "4.6.6";');
    }
    writeFileAt('node_modules/@deepseek-ai/dsh-a/src/index.ts', 'export const a: number = 1;');
    writeFileAt('node_modules/@deepseek-ai/dsh-a/lib/index.js', 'export const a = 1;');
    writeFileAt('node_modules/@deepseek-ai/dsh-a/README.md', '# readme');
    writeFileAt('node_modules/@deepseek-ai/dsh-a/LICENSE.md', 'MIT');
    writeFileAt('node_modules/@deepseek-ai/dsh-skill-badge/assets/dsh-badge.md', '# badge');
    writeFileAt('node_modules/@deepseek-ai/dsh-experimental-inspector/lib/devtools/issues/x.md', '# issue');
    writeFileAt('node_modules/bowser/README.md', '# bowser');
    writeFileAt('node_modules/dsh-web-mobile/assets/banner.png', 'png');
    writeFileAt('node_modules/react-dom/cjs/react-dom-profiling.profiling.js', 'prof');
    writeFileAt('node_modules/react-dom/cjs/react-dom.development.js', 'dev');
    writeFileAt('tavern-plugin/lib/vendor/st-prompt-template/upstream/settings.html', '<div/>');
    writeFileAt('tavern-plugin/lib/vendor/st-prompt-template/upstream/LICENSE', 'MIT');
    writeFileAt('tavern-plugin/lib/vendor/st-prompt-template/upstream/libs/faker.mjs', 'faker');

    const dedup = hoistScopedDuplicatePackages(nm);
    assert.deepEqual(dedup, { hoisted: 1, removedCopies: 2 });
    assert.equal(JSON.parse(disk.readFileSync(join(nm, 'zod/package.json'), 'utf8')).version, '4.6.5');
    assert.equal(
      JSON.parse(disk.readFileSync(join(nm, '@deepseek-ai/node_modules/zod/package.json'), 'utf8')).version,
      '4.6.6',
    );
    assert.equal(disk.existsSync(join(nm, '@deepseek-ai/dsh-b/node_modules/zod')), false);

    pruneRuntimeBloat(sandbox);
    assert.equal(disk.existsSync(join(nm, '@deepseek-ai/dsh-a/src/index.ts')), false);
    assert.equal(disk.existsSync(join(nm, '@deepseek-ai/dsh-a/lib/index.js')), true);
    assert.equal(disk.existsSync(join(nm, '@deepseek-ai/dsh-a/README.md')), false);
    assert.equal(disk.existsSync(join(nm, '@deepseek-ai/dsh-a/LICENSE.md')), true);
    assert.equal(disk.existsSync(join(nm, '@deepseek-ai/dsh-skill-badge/assets/dsh-badge.md')), true);
    assert.equal(disk.existsSync(join(nm, '@deepseek-ai/dsh-experimental-inspector/lib/devtools/issues/x.md')), true);
    assert.equal(disk.existsSync(join(nm, 'bowser/README.md')), true);
    assert.equal(disk.existsSync(join(nm, 'dsh-web-mobile/assets/banner.png')), false);
    assert.equal(disk.existsSync(join(nm, 'react-dom/cjs/react-dom-profiling.profiling.js')), false);
    assert.equal(disk.existsSync(join(nm, 'react-dom/cjs/react-dom.development.js')), true);
    assert.equal(
      disk.existsSync(join(sandbox, 'tavern-plugin/lib/vendor/st-prompt-template/upstream/settings.html')),
      true,
    );
    assert.equal(disk.existsSync(join(sandbox, 'tavern-plugin/lib/vendor/st-prompt-template/upstream/LICENSE')), true);
    assert.equal(
      disk.existsSync(join(sandbox, 'tavern-plugin/lib/vendor/st-prompt-template/upstream/libs/faker.mjs')),
      false,
    );
  } finally {
    disk.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('v3.6 鸿蒙宿主 P0 加速契约：100ms 轮询、载荷摘要缓存跳过重复哈希、异步存储占用统计', async () => {
  const sandbox = disk.mkdtempSync(join(tmpdir(), 'dsh-v36-index-p0-'));
  try {
    const archiveDir = join(sandbox, 'runtime-payload', 'a'.repeat(64));
    disk.mkdirSync(archiveDir, { recursive: true });
    disk.writeFileSync(join(archiveDir, 'runtime-payload.json'), '{"ok":1}');
    disk.writeFileSync(join(archiveDir, 'runtime-payload.tar.gz'), 'payload-bytes');
    disk.mkdirSync(join(sandbox, 'dsh-tavern-runtime-v69-deadbeef/deep'), { recursive: true });
    disk.writeFileSync(
      join(sandbox, 'dsh-tavern-runtime-v69-deadbeef/runtime-manifest.json'),
      JSON.stringify({ bytes: 630820914, files: 52260 }),
    );
    disk.writeFileSync(join(sandbox, 'dsh-tavern-runtime-v69-deadbeef/deep/unused.js'), 'x');
    disk.mkdirSync(join(sandbox, 'dsh-home-harmony-v3/profile-data/tavern/asset-packs'), { recursive: true });
    disk.writeFileSync(join(sandbox, 'dsh-home-harmony-v3/profile-data/tavern/asset-packs/a.bin'), Buffer.alloc(2048));
    const cacheDir = join(sandbox, 'app-cache');
    disk.mkdirSync(cacheDir, { recursive: true });
    disk.writeFileSync(join(cacheDir, 'web.bin'), Buffer.alloc(4096));

    let hashCalls = 0;
    let listedDeep = false;
    const toStat = (p) => {
      const st = disk.lstatSync(p, { bigint: true });
      return {
        ino: st.ino,
        size: Number(st.size),
        mtime: Number(st.mtimeMs),
        ctime: Number(st.ctimeMs),
        isDirectory: () => st.isDirectory(),
        isSymbolicLink: () => st.isSymbolicLink(),
      };
    };
    const mockFs = {
      OpenMode: { CREATE: 1, WRITE_ONLY: 2, TRUNC: 4 },
      accessSync: (p) => disk.existsSync(p),
      readTextSync: (p) => disk.readFileSync(p, 'utf8'),
      lstatSync: toStat,
      lstat: async (p) => toStat(p),
      listFileSync: (p) => disk.readdirSync(p),
      listFile: async (p) => {
        if (p.includes('dsh-tavern-runtime-v69-deadbeef')) listedDeep = true;
        return disk.readdirSync(p);
      },
      openSync: (p) => ({ fd: p }),
      writeSync: (p, data) => disk.writeFileSync(p, data),
      closeSync: () => {},
      renameSync: (a, b) => disk.renameSync(a, b),
      unlinkSync: (p) => disk.unlinkSync(p),
      rmdir: async (p) => disk.rmSync(p, { recursive: true, force: true }),
    };
    const Page = loadArkTs(readHost('entry/src/main/ets/pages/Index.ets'), 'Index', {
      MobileSaveWriter: class {},
      AppStorage: { get: (k) => (k === 'harmonyFilesRoot' ? sandbox : 'phone'), setOrCreate() {} },
      FileSelectorMode: { FileOpenMode: 0, FileOpenMultipleMode: 1 },
      picker: { DocumentViewPicker: class {} },
      webview: {
        // biome-ignore lint/complexity/noStaticOnlyClass: Index.ets constructs this mock with new, so it must stay a class
        WebviewController: class {
          static initializeWebEngine() {}
        },
      },
      storageStatistics: {
        getCurrentBundleStats: async () => ({ appSize: 253000000, dataSize: 1200000000, cacheSize: 4096 }),
      },
      fs: mockFs,
      hash: {
        hash: async () => {
          hashCalls++;
          return 'a'.repeat(64);
        },
      },
      setTimeout,
      clearTimeout,
      console,
    });
    const page = new Page();
    page.getUIContext = () => ({ getHostContext: () => ({ filesDir: sandbox, cacheDir }) });
    assert.equal(page.desiredPollInterval(), 100);
    assert.equal(await page.payloadValid(archiveDir, '{"ok":1}', 'a'.repeat(64), 13, false), true);
    assert.equal(hashCalls, 1);
    assert.equal(await page.payloadValid(archiveDir, '{"ok":1}', 'a'.repeat(64), 13, true), true);
    assert.equal(hashCalls, 1);
    await page.measureStorageUsage();
    assert.equal(page.storageScanning, false);
    assert.equal(listedDeep, false, '带 runtime-manifest.json 的运行时目录不应递归枚举内部小文件');
    assert.match(page.storageReport, /系统统计 应用／数据／缓存：/);
    assert.match(page.storageReport, /dsh-tavern-runtime-v69-deadbeef\[清单\]/);
    assert.match(page.storageReport, /其他沙箱目录：entry\/cache 4\.0 KB/);
    assert.match(page.storageReport, /asset-packs/);

    // 一键清理旧版本：只删淘汰的旧运行时与旧载荷，绝不碰 current/previous 与用户数据
    disk.mkdirSync(join(sandbox, 'dsh-tavern-runtime-v62-11111111'), { recursive: true });
    disk.mkdirSync(join(sandbox, 'dsh-tavern-runtime-v70-22222222'), { recursive: true });
    disk.mkdirSync(join(sandbox, 'runtime-payload', 'b'.repeat(64)), { recursive: true });
    disk.writeFileSync(
      join(sandbox, 'dsh-runtime-install-state.json'),
      JSON.stringify({
        schema: 2,
        phase: 'confirmed',
        current: { runtimeDirectory: 'dsh-tavern-runtime-v70-22222222', payloadSha256: 'a'.repeat(64) },
        previous: { runtimeDirectory: 'dsh-tavern-runtime-v69-deadbeef', payloadSha256: null },
      }),
    );
    await page.cleanOldVersions();
    assert.equal(page.storageCleaning, false);
    assert.equal(disk.existsSync(join(sandbox, 'dsh-tavern-runtime-v62-11111111')), false);
    assert.equal(disk.existsSync(join(sandbox, 'runtime-payload', 'b'.repeat(64))), false);
    assert.equal(disk.existsSync(join(sandbox, 'dsh-tavern-runtime-v70-22222222')), true);
    assert.equal(disk.existsSync(join(sandbox, 'dsh-tavern-runtime-v69-deadbeef')), true);
    assert.equal(disk.existsSync(join(sandbox, 'runtime-payload', 'a'.repeat(64))), true);
    assert.equal(disk.existsSync(join(sandbox, 'dsh-home-harmony-v3/profile-data/tavern/asset-packs/a.bin')), true);
    assert.match(page.storageReport, /已清理旧版本：2 项/);
    assert.match(page.storageReport, /当前版本：dsh-tavern-runtime-v70-22222222/);

    // resfile 零拷贝直读 + 同版本重复 repair 备胎清理
    const resDir = join(sandbox, 'resfile-root');
    disk.mkdirSync(join(resDir, 'runtime-payload'), { recursive: true });
    disk.writeFileSync(
      join(resDir, 'runtime-payload/runtime-payload.json'),
      JSON.stringify({ archive: { sha256: 'c'.repeat(64), bytes: 11 } }),
    );
    disk.writeFileSync(join(resDir, 'runtime-payload/runtime-payload.tar.gz'), 'res-payload');
    const resPayloadDir = await page.prepareRuntimePayload({ filesDir: sandbox, resourceDir: resDir });
    assert.equal(resPayloadDir, join(resDir, 'runtime-payload'));
    disk.mkdirSync(join(sandbox, 'dsh-tavern-runtime-v70-22222222-repair-99999999'), { recursive: true });
    disk.writeFileSync(
      join(sandbox, 'dsh-runtime-install-state.json'),
      JSON.stringify({
        schema: 2,
        phase: 'confirmed',
        current: { runtimeDirectory: 'dsh-tavern-runtime-v70-22222222-repair-99999999', payloadSha256: 'a'.repeat(64) },
        previous: { runtimeDirectory: 'dsh-tavern-runtime-v70-22222222', payloadSha256: 'a'.repeat(64) },
      }),
    );
    page.getUIContext = () => ({ getHostContext: () => ({ filesDir: sandbox, cacheDir, resourceDir: resDir }) });
    disk.mkdirSync(join(sandbox, 'reliability-verification-v1'), { recursive: true });
    disk.writeFileSync(join(sandbox, 'runtime-payload', 'legacy.tar.gz'), 'old');
    await page.cleanOldVersions();
    assert.equal(disk.existsSync(join(sandbox, 'runtime-payload')), false);
    assert.equal(disk.existsSync(join(sandbox, 'reliability-verification-v1')), false);
    assert.equal(disk.existsSync(join(sandbox, 'dsh-tavern-runtime-v70-22222222')), false);
    assert.equal(disk.existsSync(join(sandbox, 'dsh-tavern-runtime-v70-22222222-repair-99999999')), true);
    assert.equal(JSON.parse(disk.readFileSync(join(sandbox, 'dsh-runtime-install-state.json'), 'utf8')).previous, null);

    // 清理 v1/v2 历史数据：第一次仅确认提示不删除，第二次删除 dsh-home/v1/v2 且绝不动 v3
    disk.mkdirSync(join(sandbox, 'dsh-home'), { recursive: true });
    disk.mkdirSync(join(sandbox, 'dsh-home-harmony-v1'), { recursive: true });
    disk.mkdirSync(join(sandbox, 'dsh-home-harmony-v2'), { recursive: true });
    await page.cleanLegacyHomes();
    assert.equal(page.confirmLegacyHomeClean, true);
    assert.equal(disk.existsSync(join(sandbox, 'dsh-home-harmony-v2')), true);
    await page.cleanLegacyHomes();
    assert.equal(page.confirmLegacyHomeClean, false);
    assert.equal(disk.existsSync(join(sandbox, 'dsh-home')), false);
    assert.equal(disk.existsSync(join(sandbox, 'dsh-home-harmony-v1')), false);
    assert.equal(disk.existsSync(join(sandbox, 'dsh-home-harmony-v2')), false);
    assert.equal(disk.existsSync(join(sandbox, 'dsh-home-harmony-v3/profile-data/tavern/asset-packs/a.bin')), true);
  } finally {
    disk.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('v3.6 鸿蒙本地连接自愈：module.json5 声明 GET_NETWORK_INFO 且 host-readiness 在本机 disconnected 时自动重连', async () => {
  const mod = JSON.parse(readHost('entry/src/main/module.json5'));
  const perms = (mod.module?.requestPermissions || []).map((p) => p.name);
  assert.ok(
    perms.includes('ohos.permission.GET_NETWORK_INFO'),
    '必须声明 GET_NETWORK_INFO 避免 ArkWeb navigator.onLine 恒为 false',
  );

  const clientCode = readHost('entry/src/main/resources/rawfile/node-runtime/host-readiness/client.js');
  let pluginFactory = null;
  let reconnectCalls = 0;
  let effectCleanup = null;
  const timers = [];
  const sandboxCtx = {
    window: { location: { hostname: '127.0.0.1' } },
    globalThis: { __DSH_HARMONY_BOOT_ID__: 'boot-1', __DSH_HARMONY_CAPABILITIES__: { mode: 'harmonyos-phone' } },
    navigator: { onLine: false },
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
    setTimeout: (cb, ms) => {
      timers.push({ cb, ms });
      return timers.length;
    },
    clearTimeout: () => {},
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    console,
  };
  sandboxCtx.window.__ModuleLoader__ = {
    load(def) {
      pluginFactory = def.factory;
    },
  };
  vm.runInNewContext(clientCode, sandboxCtx);
  const plugin = pluginFactory((id) =>
    id === 'react'
      ? {
          useEffect: (fn) => {
            effectCleanup = fn();
          },
        }
      : {},
  );
  let overlayComponent = null;
  const listeners = new Set();
  const mockCtx = {
    connection: {
      state: {
        getSnapshot: () => 'disconnected',
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
      generation: { getSnapshot: () => ({ id: 0 }), subscribe: () => () => {} },
      reconnect: () => {
        reconnectCalls++;
      },
      rpc: { call: async () => ({ ok: true, value: { frontendReady: false } }) },
    },
    effect: (fn) => fn(),
    slots: {
      register: (_meta, comp) => {
        overlayComponent = comp;
      },
    },
  };
  plugin.apply(mockCtx);
  overlayComponent();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 50);
  timers[0].cb();
  assert.equal(reconnectCalls, 1);
  if (typeof effectCleanup === 'function') effectCleanup();
});

test('v3.6 鸿蒙启动加速缓存：resolve-cache 跨次持久化与版本隔离、fs-probe-cache 启动期生效且卸载即恢复', async () => {
  const { createRequire } = await import('node:module');
  const { pathToFileURL } = await import('node:url');
  const req = createRequire(import.meta.url);
  const { createResolveCache } = req(
    '../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/resolve-cache.cjs',
  );
  const { installFsProbeCache } = req(
    '../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/fs-probe-cache.cjs',
  );

  const sandbox = disk.mkdtempSync(join(tmpdir(), 'dsh-v36-p1-cache-'));
  try {
    const rt = join(sandbox, 'rt');
    const aPath = join(rt, 'a/index.js');
    const bPath = join(rt, 'b/mod.js');
    disk.mkdirSync(join(rt, 'a'), { recursive: true });
    disk.mkdirSync(join(rt, 'b'), { recursive: true });
    disk.writeFileSync(aPath, 'export const a = 1;');
    disk.writeFileSync(bPath, 'export const b = 2;');

    const cachePath = join(sandbox, 'resolve-cache.json');
    const ctx = { parentURL: pathToFileURL(aPath).href, conditions: ['node', 'import'] };
    const rc1 = createResolveCache({ runtimeRoot: rt, cachePath, cacheKey: 'v73-key' });
    assert.equal(rc1.lookup('../b/mod.js', ctx), null);
    rc1.record('../b/mod.js', ctx, { url: pathToFileURL(bPath).href, format: 'module' });
    assert.equal(rc1.flush().written, true);

    const rc2 = createResolveCache({ runtimeRoot: rt, cachePath, cacheKey: 'v73-key' });
    const hit = rc2.lookup('../b/mod.js', ctx);
    assert.equal(hit?.url, pathToFileURL(bPath).href);
    assert.equal(hit?.format, 'module');
    assert.equal(hit?.shortCircuit, true);

    const rcMismatch = createResolveCache({ runtimeRoot: rt, cachePath, cacheKey: 'v74-other' });
    assert.equal(rcMismatch.lookup('../b/mod.js', ctx), null);

    const probe = installFsProbeCache(rt);
    const ghost = join(rt, 'missing.js');
    assert.equal(disk.existsSync(ghost), false);
    disk.writeFileSync(ghost, 'later');
    assert.equal(disk.existsSync(ghost), false, '启动期间不可变树内应命中 ENOENT 负缓存');
    probe.uninstall();
    assert.equal(disk.existsSync(ghost), true, '卸载后必须立刻恢复原生 fs 实时视图');
  } finally {
    disk.rmSync(sandbox, { recursive: true, force: true });
  }
});
test('v3.6 鸿蒙内置叙事插件同步契约：路径与 resolveTavernDataRoot 严格一致、清理旧错位副本并支持灰度开关', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const boot = req('../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/boot-server.cjs');
  const { resolveTavernDataRoot } = await import('../tavern-plugin/lib/domain/tavern-data.js');

  const sandbox = disk.mkdtempSync(join(tmpdir(), 'dsh-v36-bundled-sync-'));
  const prevEnv = process.env.DSH_HARMONY_BUNDLED_PLUGINS;
  try {
    const homeRoot = join(sandbox, 'dsh-home-harmony-v3');
    assert.equal(
      boot.resolveHarmonyTavernDataRoot(homeRoot),
      resolveTavernDataRoot({ dshHome: homeRoot }),
      '鸿蒙同步根目录必须与 Tavern 运行时 resolveTavernDataRoot 一致',
    );

    // 伪造旧版错位目录 profile-data/tavern/plugins/：带内置标记的应被清理，用户自建的必须保留
    const legacyBuiltin = join(homeRoot, 'profile-data/tavern/plugins/dsh-tavern-fate-dice');
    const legacyCustom = join(homeRoot, 'profile-data/tavern/plugins/my-custom-plugin');
    disk.mkdirSync(legacyBuiltin, { recursive: true });
    disk.mkdirSync(legacyCustom, { recursive: true });
    disk.writeFileSync(join(legacyBuiltin, '.tavern-source.json'), '{"origin":"builtin"}');
    disk.writeFileSync(join(legacyCustom, 'package.json'), '{"name":"my-custom-plugin"}');

    delete process.env.DSH_HARMONY_BUNDLED_PLUGINS;
    const repoRoot = join(new URL('..', import.meta.url).pathname);
    await boot.syncBundledPluginsIfPresent(repoRoot, homeRoot);
    const pluginsDir = join(resolveTavernDataRoot({ dshHome: homeRoot }), 'plugins');
    for (const folder of [
      'dsh-tavern-fate-dice',
      'dsh-tavern-narrative-damper',
      'dsh-tavern-plot-compass',
      'dsh-tavern-story-director',
    ]) {
      assert.equal(disk.existsSync(join(pluginsDir, folder, 'package.json')), true, '缺少内置插件：' + folder);
      assert.equal(disk.existsSync(join(pluginsDir, folder, 'client.js')), true, '缺少前端产物：' + folder);
    }
    assert.equal(disk.existsSync(legacyBuiltin), false, '旧错位内置插件副本应被清理');
    assert.equal(disk.existsSync(legacyCustom), true, '无内置标记的用户目录绝不可被清理');

    // 启动前预写入 cordis.patch.yml，确保首启第一帧前端 HTML 即加载 4 个插件的 client.js（免二次重启）
    const profileDir = join(homeRoot, 'profiles', 'tavern');
    disk.mkdirSync(profileDir, { recursive: true });
    disk.writeFileSync(
      join(profileDir, 'package.json'),
      JSON.stringify({ dsh: { profile: { bundles: ['dsh-tavern-plugin'] } } }),
    );
    await boot.preSyncUserPluginsBeforeBoot(repoRoot, homeRoot);
    const patchText = disk.readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8');
    for (const id of [
      'tavern-user-plugin-dsh-tavern-fate-dice',
      'tavern-user-plugin-dsh-tavern-narrative-damper',
      'tavern-user-plugin-dsh-tavern-plot-compass',
      'tavern-user-plugin-dsh-tavern-story-director',
    ]) {
      assert.ok(patchText.includes(id), '启动前 cordis.patch.yml 应已包含 ' + id);
    }

    // 灰度开关 off：不写入任何新插件
    const homeOff = join(sandbox, 'dsh-home-off');
    process.env.DSH_HARMONY_BUNDLED_PLUGINS = 'off';
    await boot.syncBundledPluginsIfPresent(repoRoot, homeOff);
    assert.equal(
      disk.existsSync(join(resolveTavernDataRoot({ dshHome: homeOff }), 'plugins', 'dsh-tavern-fate-dice')),
      false,
    );
  } finally {
    if (prevEnv === undefined) delete process.env.DSH_HARMONY_BUNDLED_PLUGINS;
    else process.env.DSH_HARMONY_BUNDLED_PLUGINS = prevEnv;
    disk.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('v3.6 鸿蒙侧边导演适配契约：窄屏与手机态回退 registerPanel、宽屏走原生 Tab 且含移动端断点样式', () => {
  const code = disk.readFileSync(
    new URL('../tavern-plugin/packages/dsh-tavern-story-director/client.js', import.meta.url),
    'utf8',
  );
  const runCase = ({ narrow, harmonyMode }) => {
    let factory = null;
    const styles = [];
    const registeredTabs = [];
    const registeredPanels = [];
    const sandboxCtx = {
      window: { matchMedia: (query) => ({ matches: narrow && query.includes('767px') }) },
      globalThis: harmonyMode ? { __DSH_HARMONY_CAPABILITIES__: { mode: harmonyMode } } : {},
      document: {
        createElement: () => ({ textContent: '', remove() {} }),
        head: {
          append(el) {
            styles.push(el.textContent);
          },
        },
      },
      console,
    };
    sandboxCtx.window.__ModuleLoader__ = {
      load(def) {
        factory = def.factory;
      },
    };
    vm.runInNewContext(code, sandboxCtx);
    const mod = factory((id) => {
      if (id === 'react') return { createContext: () => ({}), createElement: () => null, Fragment: Symbol('F') };
      return {
        MarkdownText: () => null,
        Menu: () => null,
        IconSendOutlineRegular: () => null,
        IconStopFillRegular: () => null,
      };
    });
    const slots = { inject: () => () => {}, register: () => () => {}, registerFactory: () => () => {} };
    const tabTypes = {
      register: (def) => {
        registeredTabs.push(def);
        return () => {};
      },
    };
    const sessions = { retain: () => () => {} };
    const map = { slots, sidebarRightTabs: tabTypes, sessions };
    mod.apply({
      tavernUi: {
        registerPanel: (def) => {
          registeredPanels.push(def);
        },
      },
      get: (key) => map[key],
      effect: (fn) => fn(),
    });
    return { styles, registeredTabs, registeredPanels };
  };

  const phone = runCase({ narrow: true, harmonyMode: 'harmonyos-phone' });
  assert.equal(phone.registeredPanels.length, 1);
  assert.equal(phone.registeredTabs.length, 0);
  assert.match(phone.styles.join('\n'), /@media \(max-width: 767px\)/);
  assert.match(phone.styles.join('\n'), /@media \(max-width: 1023px\), \(pointer: coarse\)/);

  const desktop = runCase({ narrow: false, harmonyMode: 'harmonyos-desktop' });
  assert.equal(desktop.registeredTabs.length, 1);
  assert.equal(desktop.registeredPanels.length, 0);
});

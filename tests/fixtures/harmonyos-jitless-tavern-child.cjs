'use strict';
// 在 node --jitless（WebAssembly === undefined，即鸿蒙宿主真机环境）下验证酒馆运行时的无 WASM 降级：
// STcontext 预设脚本走 node:vm、裸说明符 undici 短路到纯 JS 替身、fetch 的 dispatcher.connect.lookup 透传、
// 服务端提示词模板 worker 用纯 JS xxHash 替身完成渲染与会话同步。最后一行输出 JSON 报告。
const { createServer } = require('node:http');
const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { installIfNeeded } = require('./harmonyos-jitless-compat-child-helper.cjs');

const repoRoot = join(__dirname, '..', '..');
const runtimeDir = join(repoRoot, 'harmonyos', 'host', 'entry', 'src', 'main', 'resources', 'rawfile', 'node-runtime');
const importRepo = rel => import(pathToFileURL(join(repoRoot, rel)).href);
const report = { webAssembly: typeof WebAssembly };
let executeScript = null;

async function sandboxAttempt(options, source, input) {
  try { await executeScript(source, input, options); return 'resolved'; }
  catch (error) { return String(error && error.message); }
}

async function checkSandbox() {
  ({ executeScript } = await importRepo('tavern-plugin/packages/dsh-tavern-STcontext/lib/sandbox.mjs'));
  const requestContext = { chat: [{ role: 'user', content: '你好', extra: { flag: 1 } }], chatMetadata: { tone: 'calm' }, chatId: 'chat-1',
    chatCompletionSettings: {}, variables: { chat: { favor: 7 } }, userName: '阿远', charName: '老板' };
  const withContext = executeScript('() => ({ named: SillyTavern.getContext().name1, favor: TavernHelper.getVariables().favor, chat: SillyTavern.getContext().chatId, sub: SillyTavern.getContext().substituteParams("{{char}} & {{user}}") })', {}, { requestContext });
  report.sandbox = {
    arrow: executeScript('(input) => input.n * 2', { n: 21 }),
    body: executeScript('return 21 * 2;', {}, { kind: 'body' }),
    template: executeScript('return [typeof Function, typeof eval, typeof process].join("/");', {}, { kind: 'body', template: true }),
    withContext,
    timeout: await sandboxAttempt({ timeout: 150 }, '() => { for (;;) {} }', {}),
    asyncScript: await sandboxAttempt({}, 'async () => 1', {}),
    hostEscape: await sandboxAttempt({}, '() => this.constructor.constructor("return process")().pid', {})
  };
}

async function checkUndici() {
  const boot = require(join(runtimeDir, 'boot-server.cjs'));
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-jitless-undici-'));
  const server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok-undici:' + req.url); });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = 'http://127.0.0.1:' + port;
    const profileDir = join(sandbox, 'home', 'profiles', 'tavern');
    // The runtime anchor lives outside <home>'s ancestor chain (on device the runtime tree and
    // DSH_HOME are siblings), so only the hook's fallback can resolve bare imports from it.
    const installAnchor = join(sandbox, 'runtime', 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
    mkdirSync(join(sandbox, 'runtime', 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true });
    writeFileSync(installAnchor, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }));
    const hooks = boot.installProfileModuleResolution(profileDir, installAnchor, null, new Map(), null, join(sandbox, 'home', 'profile-data', 'tavern', 'data'));
    try {
      const shimPath = join(runtimeDir, 'jitless', 'undici-shim.cjs');
      const resolved = createRequire(join(profileDir, 'anchor.cjs')).resolve('undici');
      const cjs = require('undici');
      const esm = await import('undici');
      const direct = await (await fetch(base + '/direct')).text();
      const viaCjs = await (await cjs.fetch(base + '/cjs')).text();
      const viaEsm = await (await esm.fetch(base + '/esm')).text();

      let lookups = 0;
      const lookup = (hostname, options, callback) => {
        lookups++;
        const address = { address: '127.0.0.1', family: 4 };
        if (options && options.all === true) callback(null, [address]);
        else callback(null, address.address, address.family);
      };
      const agent = new cjs.Agent({ connect: { lookup } });
      const pinned = await (await cjs.fetch('http://localhost:' + port + '/pinned', { dispatcher: agent })).text();
      const previous = cjs.getGlobalDispatcher();
      cjs.setGlobalDispatcher(agent);
      const globalSwapped = cjs.getGlobalDispatcher() === agent && typeof previous.close === 'function';
      cjs.setGlobalDispatcher(previous);

      // Tavern user plugins sit under <DSH_HOME>/profile-data/tavern/data/plugins (not profiles/):
      // their bare imports must fall back to the runtime anchor as well.
      const pluginDir = join(sandbox, 'home', 'profile-data', 'tavern', 'data', 'plugins', 'probe');
      const runtimeModules = join(sandbox, 'runtime', 'node_modules');
      mkdirSync(join(runtimeModules, 'probe-peer'), { recursive: true });
      writeFileSync(join(runtimeModules, 'probe-peer', 'package.json'), JSON.stringify({ name: 'probe-peer', type: 'module', main: 'index.js' }));
      writeFileSync(join(runtimeModules, 'probe-peer', 'index.js'), 'export const marker = "profile-data-fallback";');
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(join(pluginDir, 'entry.mjs'), 'import { marker } from "probe-peer"; export { marker };');
      let profileDataFallback;
      try { ({ marker: profileDataFallback } = await import(pathToFileURL(join(pluginDir, 'entry.mjs')).href)); }
      catch (error) { profileDataFallback = 'ERR:' + (error && error.code); }
      report.undici = {
        resolvedIsShim: resolved === shimPath,
        sameFetch: esm.fetch === cjs.fetch,
        kinds: ['Agent', 'Pool', 'Client', 'ProxyAgent', 'EnvHttpProxyAgent', 'Dispatcher', 'request'].every(name => typeof cjs[name] === 'function'),
        // ESM importers must see the same named exports (cjs-module-lexer drops the whole
        // object when one property value is a conditional expression).
        esmNamed: ['Agent', 'ProxyAgent', 'request', 'Headers'].every(name => typeof esm[name] === 'function'),
        direct, viaCjs, viaEsm,
        lookupWired: agent.connect.lookup === lookup,
        lookups, pinned, globalSwapped, profileDataFallback
      };
    } finally { hooks.deregister(); }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(sandbox, { recursive: true, force: true });
  }
}

async function checkTemplateWorker() {
  const { createServerTemplateRuntime } = await importRepo('tavern-plugin/lib/domain/server-template-runtime.js');
  const runtime = createServerTemplateRuntime({
    transport: 'worker',
    rpc: async (method, args) => {
      if (method === 'getFullPromptTemplateState') {
        return {
          state: { sessionId: args.sessionId, chatId: args.sessionId, stateRevision: 0, lifecycleRevision: 0, chat: [], chat_metadata: { variables: {} } },
          environment: {
            name1: '你', name2: 'Test', this_chid: '0',
            characters: [{ name: 'Test', mes_example: '', description: '', personality: '', scenario: '', data: { name: 'Test', extensions: {} } }],
            extension_settings: { regex: [], variables: { global: {} }, EjsTemplate: { enabled: true } },
            world_names: [], selected_world_info: [], worldbooks: {}, dsh: { model: 'first', regexScripts: [] }
          }
        };
      }
      if (method === 'countFullTemplateTokens') return { tokens: args.text.length };
      return { updated: true };
    }
  });
  try {
    const info = await runtime.inspect('s1');
    const first = await runtime.forSession('s1').render('<%= 21 * 2 %>');
    // 引擎在 100ms 后才异步加载 xxhash；会话同步会等待它。
    await new Promise(resolve => setTimeout(resolve, 400));
    await runtime.synchronize('s1');
    const second = await runtime.forSession('s1').render('<%= 40 + 2 %>');
    report.templateWorker = { executor: info.executor, first: first.text, second: second.text };
  } finally { await runtime.dispose(); }
}

async function main() {
  installIfNeeded();
  await checkSandbox();
  await checkUndici();
  await checkTemplateWorker();
  console.log(JSON.stringify(report));
}
main().catch((error) => {
  console.error(error && error.stack || error);
  process.exit(1);
});
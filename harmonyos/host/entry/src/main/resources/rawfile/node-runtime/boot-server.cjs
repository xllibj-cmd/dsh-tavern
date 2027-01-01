'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRequire, registerHooks, Module, enableCompileCache, flushCompileCache } = require('node:module');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { performance } = require('node:perf_hooks');
const { installIfNeeded } = require('./jitless/index.js');
const { runSelfCheck } = require('./jitless/selfcheck.js');
const { resolveHostWebPort } = require('./web-origin.cjs');
const { createBootTrace, registerHostReadiness } = require('./host-readiness.cjs');
const {
  resolveRuntime,
  commitRuntimeSelection,
  markRuntimeInstallFailed,
  pruneRetiredArtifactsAsync,
} = require('./runtime-installer.cjs');
const { createResolveCache } = require('./resolve-cache.cjs');
const { installFsProbeCache } = require('./fs-probe-cache.cjs');

const ADAPTED_DSH_VERSION = '0.2.2-rc.5';
const PROFILE_NAME = 'harmony';
const RUNTIME_SELECTION_PATTERN =
  /^dsh-(?:runtime|runtime-perf-v[0-9]+|tavern-runtime-(?:device|v[0-9]+(?:-[a-f0-9]{8,16})?))$/;
const TAVERN_V36_BUNDLES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  'dsh-web-mobile',
  'dsh-better-sidebar',
  'dsh-dream-skin',
  'dsh-tavern-plugin',
  'dsh-tavern-remote',
  'dsh-asset-library',
  'dsh-tavern-stage',
  'dsh-tavern-tts',
];
const PROFILE_ROOT_CONFIG = [
  '# dsh profile root — an empty entry list. The tree is composed as patches:',
  "# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any",
  '# host overlays. Edit cordis.patch.yml, not this file.',
  '[]',
  '',
].join('\n');

function writeJsonAtomicSync(filename, value) {
  const temporary = filename + '.tmp-' + process.pid;
  const fd = fs.openSync(temporary, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, filename);
}

function writeStatus(statusPath, value) {
  if (!statusPath) return;
  fs.mkdirSync(path.dirname(statusPath), { recursive: true });
  writeJsonAtomicSync(statusPath, value);
  const metrics = {
    schema: 1,
    status: value.status,
    stage: value.stage,
    runtime: value.runtime,
    profile: value.profile,
    coldStartId: value.coldStartId,
    startedAt: value.startedAt,
    readyAt: value.readyAt,
    timing: value.timing,
    clientGraph: value.clientGraph,
    runtimeSource: value.runtimeSource,
    runtimeInstall: value.runtimeInstall,
  };
  writeJsonAtomicSync(path.join(path.dirname(statusPath), 'boot-metrics.json'), metrics);
}

// Crash guard. On device Node's stdout/stderr are invisible, so without this any uncaught
// error inside a plugin, shim or worker just makes the app disappear with no trace. Every
// uncaught exception / unhandled rejection is appended to <hostRoot>/node-crash.log and the
// former also stamps node-status.json with stage "crashed". Default policy keeps Node's
// semantics (uncaught exception exits the process, rejection only logs); set
// DSH_HARMONY_CRASH_POLICY=continue to keep a host with uncaught exceptions alive instead.
const CRASH_LOG_NAME = 'node-crash.log';
const CRASH_DEDUPE_WINDOW_MS = 10000;
const crashGuard = { logPath: '', statusPath: '', report: null, policy: 'exit', recent: new Map(), installed: false };

function recordCrash(kind, error) {
  const message = String((error && error.message) || error);
  const now = Date.now();
  const key = kind + '\u0000' + message;
  const last = crashGuard.recent.get(key);
  crashGuard.recent.set(key, now);
  if (last && now - last < CRASH_DEDUPE_WINDOW_MS) return;
  const entry = {
    at: new Date().toISOString(),
    kind,
    message,
    stack: String((error && error.stack) || ''),
    stage: crashGuard.report ? crashGuard.report.stage : '',
    coldStartId: crashGuard.report ? crashGuard.report.coldStartId : '',
    pid: process.pid,
    node: process.version,
  };
  try {
    fs.appendFileSync(crashGuard.logPath, JSON.stringify(entry) + '\n');
  } catch {
    // The crash log itself must never throw.
  }
  try {
    process.stderr.write('[harmony-boot] ' + kind + ': ' + message + '\n' + entry.stack + '\n');
  } catch {
    // stderr may already be closed; nothing is left to report to.
  }
  const fatal = kind === 'uncaughtException' && crashGuard.policy !== 'continue';
  if (fatal && crashGuard.report && crashGuard.statusPath) {
    crashGuard.report.stage = 'crashed';
    crashGuard.report.crash = { kind, message, at: entry.at };
    try {
      writeStatus(crashGuard.statusPath, crashGuard.report);
    } catch {
      // Best effort: the crash status is advisory.
    }
  }
}

function installCrashGuard({ root, statusPath, report }) {
  crashGuard.logPath = path.join(root, CRASH_LOG_NAME);
  crashGuard.statusPath = statusPath;
  crashGuard.report = report;
  crashGuard.policy = process.env.DSH_HARMONY_CRASH_POLICY === 'continue' ? 'continue' : 'exit';
  if (crashGuard.installed) return;
  crashGuard.installed = true;
  process.on('unhandledRejection', (reason) => recordCrash('unhandledRejection', reason));
  process.on('uncaughtException', (error) => {
    recordCrash('uncaughtException', error);
    if (crashGuard.policy !== 'continue') process.exit(1);
  });
}

const LINK_DENIED_CODES = new Set(['EACCES', 'EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS']);

function absoluteLinkTarget(target, destination) {
  return path.isAbsolute(target) ? target : path.resolve(path.dirname(destination), target);
}

function installNoSymlinkFallback() {
  const copyTarget = (target, destination) => {
    const absoluteTarget = absoluteLinkTarget(target, destination);
    fs.cpSync(absoluteTarget, destination, { recursive: true, force: false });
  };
  const originalSymlinkSync = fs.symlinkSync;
  fs.symlinkSync = function symlinkOrCopy(target, destination, ...rest) {
    try {
      return originalSymlinkSync.apply(fs, [target, destination, ...rest]);
    } catch (error) {
      if (!LINK_DENIED_CODES.has(error && error.code)) throw error;
      try {
        copyTarget(target, destination);
      } catch (copyError) {
        if (copyError && (copyError.code === 'EEXIST' || copyError.code === 'ENOTEMPTY')) {
          fs.rmSync(destination, { recursive: true, force: true });
          copyTarget(target, destination);
        } else throw copyError;
      }
      return undefined;
    }
  };
  const originalSymlinkPromise = fs.promises.symlink;
  fs.promises.symlink = async function symlinkOrCopy(target, destination, ...rest) {
    try {
      return await originalSymlinkPromise.apply(fs.promises, [target, destination, ...rest]);
    } catch (error) {
      if (!LINK_DENIED_CODES.has(error && error.code)) throw error;
      try {
        await fs.promises.cp(absoluteLinkTarget(target, destination), destination, { recursive: true, force: false });
      } catch (copyError) {
        if (copyError && (copyError.code === 'EEXIST' || copyError.code === 'ENOTEMPTY')) {
          await fs.promises.rm(destination, { recursive: true, force: true });
          await fs.promises.cp(absoluteLinkTarget(target, destination), destination, { recursive: true });
        } else throw copyError;
      }
      return undefined;
    }
  };
  const originalSymlink = fs.symlink;
  fs.symlink = function symlinkOrCopy(target, destination, callback) {
    originalSymlink.call(fs, target, destination, (error) => {
      if (!error) return callback(null);
      if (!LINK_DENIED_CODES.has(error && error.code)) return callback(error);
      fs.promises
        .cp(absoluteLinkTarget(target, destination), destination, { recursive: true, force: false })
        .then(() => callback(null), callback);
    });
  };
}

function installNoHardLinkFallback() {
  const eexist = (dest) =>
    Object.assign(new Error(`EEXIST: file already exists, link -> '${dest}'`), {
      code: 'EEXIST',
      errno: -17,
      syscall: 'link',
      dest,
    });
  const sibling = (dest) =>
    path.join(path.dirname(dest), `.${path.basename(dest)}.${crypto.randomBytes(6).toString('hex')}.linktmp`);

  function linkFallbackSync(src, dest) {
    if (fs.existsSync(dest)) throw eexist(dest);
    const tmp = sibling(dest);
    try {
      fs.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
      const fd = fs.openSync(tmp, 'r');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (fs.existsSync(dest)) throw eexist(dest);
      fs.renameSync(tmp, dest);
    } catch (error) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // Best effort: drop the temp file before rethrowing.
      }
      throw error;
    }
  }
  async function linkFallback(src, dest) {
    const p = fs.promises;
    if (
      await p.access(dest).then(
        () => true,
        () => false,
      )
    )
      throw eexist(dest);
    const tmp = sibling(dest);
    try {
      await p.copyFile(src, tmp, fs.constants.COPYFILE_EXCL);
      const handle = await p.open(tmp, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (
        await p.access(dest).then(
          () => true,
          () => false,
        )
      )
        throw eexist(dest);
      await p.rename(tmp, dest);
    } catch (error) {
      await p.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }
  const originalLinkSync = fs.linkSync;
  fs.linkSync = function linkOrCopy(existingPath, newPath, ...rest) {
    try {
      return originalLinkSync.apply(fs, [existingPath, newPath, ...rest]);
    } catch (error) {
      if (!LINK_DENIED_CODES.has(error && error.code)) throw error;
      return linkFallbackSync(existingPath, newPath);
    }
  };
  const originalLinkPromise = fs.promises.link;
  fs.promises.link = async function linkOrCopy(existingPath, newPath, ...rest) {
    try {
      return await originalLinkPromise.apply(fs.promises, [existingPath, newPath, ...rest]);
    } catch (error) {
      if (!LINK_DENIED_CODES.has(error && error.code)) throw error;
      return await linkFallback(existingPath, newPath);
    }
  };
  const originalLink = fs.link;
  fs.link = function linkOrCopy(existingPath, newPath, callback) {
    originalLink.call(fs, existingPath, newPath, (error) => {
      if (!error) return callback(null);
      if (!LINK_DENIED_CODES.has(error && error.code)) return callback(error);
      linkFallback(existingPath, newPath).then(() => callback(null), callback);
    });
  };
}

const PLATFORM_PATCHES = [
  { id: 'subprocess', disabled: true },
  { id: 'sandbox', disabled: true },
  { id: 'bash-sandbox', disabled: true },
  { id: 'pwsh-sandbox', disabled: true },
  { id: 'permission', disabled: true },
  { id: 'ui-permission', disabled: true },
  { id: 'open-in-app', disabled: true },
  { id: 'ui-open-in-app', disabled: true },

  { id: 'shell-env', disabled: true },

  {
    id: 'web-runtime',
    config: { openBrowser: false, printUrl: false, surfaceContext: true, trustedHosts: [] },
  },
];

function resolveDeviceType(launch, configuration) {
  const value = String(configuration?.deviceType || launch?.deviceType || 'phone');
  return value === '2in1' || value === 'tablet' ? value : 'phone';
}

function normalizeBootError(error, port) {
  const code = error?.code || error?.cause?.code;
  const message = String((error && error.message) || error || '');
  if (code === 'EADDRINUSE' || /\bEADDRINUSE\b/.test(message)) {
    const suffix = Number.isInteger(port) && port > 0 ? '_' + port + '_IN_USE' : '_IN_USE';
    return Object.assign(new Error('WEB_ORIGIN_PORT' + suffix), { code: 'EADDRINUSE', cause: error });
  }
  return error;
}

function classifyBootErrorCode(error, stageName) {
  const rawMessage = String((error && error.message) || error || '');
  if (/^[A-Z][A-Z0-9_]{0,80}$/.test(rawMessage)) return rawMessage;
  const colonMatch = /^([A-Z][A-Z0-9_]{2,48}):([A-Za-z0-9._-]{1,24})$/.exec(rawMessage);
  if (colonMatch) {
    const prefix = colonMatch[1];
    const detail = colonMatch[2]
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return (detail ? prefix + '_' + detail : prefix).slice(0, 80);
  }
  const stageTag =
    String(stageName || 'STARTUP')
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 24) || 'STARTUP';
  const rawCode = error?.code || error?.cause?.code;
  const codeTag =
    typeof rawCode === 'string' && /^[A-Za-z][A-Za-z0-9_]{1,36}$/.test(rawCode) ? rawCode.toUpperCase() : '';
  const nameTag =
    !codeTag &&
    typeof error?.name === 'string' &&
    error.name !== 'Error' &&
    /^[A-Za-z][A-Za-z0-9]{1,30}$/.test(error.name)
      ? error.name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()
      : '';
  const suffix = codeTag || nameTag;
  return (suffix ? 'HOST_' + stageTag + '_' + suffix : 'HOST_STARTUP_FAILED_' + stageTag).slice(0, 80);
}

let sandboxOsOriginals = null;
function ensureSandboxEnvironment(homeRoot) {
  const resolvedHome = path.resolve(homeRoot);
  const tmpRoot = path.join(resolvedHome, 'tmp');
  const workspaceRoot = path.join(resolvedHome, 'workspace');
  const agentsRoot = path.join(resolvedHome, '.agents');
  fs.mkdirSync(resolvedHome, { recursive: true });
  fs.mkdirSync(tmpRoot, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(agentsRoot, { recursive: true });
  process.env.HOME = resolvedHome;
  process.env.AGENTS_HOME = agentsRoot;
  process.env.TMPDIR = tmpRoot;
  process.env.TEMP = tmpRoot;
  process.env.TMP = tmpRoot;
  if (!process.env.USER) process.env.USER = 'harmony';
  if (!sandboxOsOriginals) {
    sandboxOsOriginals = { homedir: os.homedir, userInfo: os.userInfo };
  }
  os.homedir = function harmonyHomedir() {
    try {
      const value = sandboxOsOriginals.homedir.call(os);
      if (typeof value === 'string' && value.length > 0) return value;
    } catch {
      // Fall through to the sandbox home below.
    }
    return process.env.HOME || resolvedHome;
  };
  os.userInfo = function harmonyUserInfo(options) {
    try {
      return sandboxOsOriginals.userInfo.call(os, options);
    } catch {
      const username = process.env.USER || 'harmony';
      const homedir = process.env.HOME || resolvedHome;
      const encoding = options && options.encoding;
      if (encoding === 'buffer') {
        return { uid: -1, gid: -1, username: Buffer.from(username), homedir: Buffer.from(homedir), shell: null };
      }
      return { uid: -1, gid: -1, username, homedir, shell: null };
    }
  };
  let needsChdir = false;
  try {
    const currentCwd = process.cwd();
    if (!currentCwd || currentCwd === '/') needsChdir = true;
    else fs.accessSync(currentCwd, fs.constants.W_OK);
  } catch {
    needsChdir = true;
  }
  if (needsChdir) {
    try {
      process.chdir(workspaceRoot);
    } catch {
      // The cwd is cosmetic for the host; keep going.
    }
  }
  return { homeRoot: resolvedHome, tmpRoot, workspaceRoot, agentsRoot };
}

function createHarmonyOverlayPatches(homeRoot) {
  return [
    {
      id: 'session-persistence-jsonl',
      config: { root: path.join(homeRoot, 'profile-data', 'tavern', 'sessions') },
    },
    {
      id: 'storage-json',
      config: { root: path.join(homeRoot, 'profile-data', 'tavern', 'storages') },
    },
    {
      id: 'dsh-tavern',
      inject: [
        'fs',
        'llm',
        'webServer',
        'tools',
        'skills',
        'agentDefaultModel',
        'sandboxPolicy',
        'agentPresets',
        'settings',
        'tokenMeter',
        'connection',
      ],
    },
  ];
}

function createHostOverlayPatches({ tavern, homeRoot, readinessModule }) {
  if (typeof readinessModule !== 'string' || !path.isAbsolute(readinessModule)) {
    throw new Error('HOST_OVERLAY_READINESS_MODULE_INVALID');
  }
  return [
    ...PLATFORM_PATCHES.map((patch) => structuredClone(patch)),
    { insert: [{ id: 'harmony-readiness', name: pathToFileURL(readinessModule).href }] },
    ...(tavern ? createHarmonyOverlayPatches(homeRoot) : []),
  ];
}

// Tavern scans user plugins under `<DSH_HOME>/profile-data/tavern/data/plugins` (resolveTavernDataRoot in
// tavern-plugin/lib/domain/tavern-data.js). The bundled installers below take that data root and append
// `plugins/` themselves, exactly as bin/profile-installation.mjs does on CLI and desktop. Earlier builds
// passed the level above and left every bundled plugin (plot compass, narrative damper, fate dice, story
// director, ...) in a directory the running Tavern never scanned.
function resolveHarmonyTavernDataRoot(homeRoot) {
  return path.join(homeRoot, 'profile-data', 'tavern', 'data');
}

function removeMisplacedBundledPlugins(homeRoot) {
  const legacyRoot = path.join(homeRoot, 'profile-data', 'tavern', 'plugins');
  let removed = 0;
  try {
    const info = fs.lstatSync(legacyRoot);
    if (info.isSymbolicLink() || !info.isDirectory()) return 0;
    for (const entry of fs.readdirSync(legacyRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const marker = path.join(legacyRoot, entry.name, '.tavern-source.json');
      if (!fs.existsSync(marker)) continue;
      // Only directories this host installed through the bundled installer are reclaimed; anything a user
      // dropped here by hand stays untouched.
      fs.rmSync(path.join(legacyRoot, entry.name), { recursive: true, force: true });
      removed++;
    }
    if (fs.readdirSync(legacyRoot).length === 0) fs.rmdirSync(legacyRoot);
  } catch (error) {
    // Best effort: a failed reclaim must not block startup, but it leaves a trace.
    process.stderr.write(
      '[harmony-boot] bundled plugin reclaim warning: ' + String((error && error.message) || error) + '\n',
    );
  }
  return removed;
}

function bundledPluginSelection() {
  const raw = String(process.env.DSH_HARMONY_BUNDLED_PLUGINS || '').trim();
  if (raw === '' || raw === 'all') return { all: true, names: new Set() };
  if (raw === 'off' || raw === 'none') return { all: false, names: new Set() };
  return {
    all: false,
    names: new Set(
      raw
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  };
}

async function syncBundledPluginsIfPresent(runtimeRoot, homeRoot) {
  const binRoot = path.join(runtimeRoot, 'bin');
  const tavernRoot = path.join(runtimeRoot, 'tavern-plugin');
  if (!fs.existsSync(binRoot) || !fs.existsSync(tavernRoot)) return;
  const dataRoot = resolveHarmonyTavernDataRoot(homeRoot);
  fs.mkdirSync(dataRoot, { recursive: true });
  removeMisplacedBundledPlugins(homeRoot);
  const selection = bundledPluginSelection();
  if (!selection.all && selection.names.size === 0) {
    process.stderr.write('[harmony-boot] bundled tavern plugins disabled by DSH_HARMONY_BUNDLED_PLUGINS\n');
    return;
  }
  try {
    const imageMod = await import(pathToFileURL(path.join(binRoot, 'bundled-scene-image-plugin.mjs')).href);
    if (typeof imageMod.installBundledSceneImagePlugin === 'function') {
      imageMod.installBundledSceneImagePlugin({ sourceRoot: runtimeRoot, dataRoot, logger: silentLogger });
    }
  } catch (error) {
    process.stderr.write('[harmony-boot] bundled scene-image sync warning: ' + String(error?.message || error) + '\n');
  }
  try {
    const pluginsMod = await import(pathToFileURL(path.join(binRoot, 'bundled-tavern-plugins.mjs')).href);
    if (typeof pluginsMod.installBundledTavernPlugins === 'function') {
      if (selection.all) {
        pluginsMod.installBundledTavernPlugins({ sourceRoot: runtimeRoot, dataRoot, logger: silentLogger });
      } else {
        for (const packageName of selection.names) {
          pluginsMod.installBundledTavernPlugins({
            sourceRoot: runtimeRoot,
            dataRoot,
            packageName,
            logger: silentLogger,
          });
        }
      }
    }
  } catch (error) {
    process.stderr.write(
      '[harmony-boot] bundled tavern plugins sync warning: ' + String(error?.message || error) + '\n',
    );
  }
}

async function preSyncUserPluginsBeforeBoot(runtimeRoot, homeRoot) {
  const userPluginsPath = path.join(runtimeRoot, 'tavern-plugin', 'lib', 'domain', 'user-plugins.js');
  if (!fs.existsSync(userPluginsPath)) return;
  try {
    const mod = await import(pathToFileURL(userPluginsPath).href);
    if (typeof mod.syncUserPlugins === 'function') {
      await mod.syncUserPlugins({
        dataRoot: resolveHarmonyTavernDataRoot(homeRoot),
        dshHome: homeRoot,
        cardPaths: async () => [],
        logger: silentLogger,
      });
    }
  } catch (error) {
    process.stderr.write(
      '[harmony-boot] pre-boot user plugins sync warning: ' + String(error?.message || error) + '\n',
    );
  }
}

// Bundled-plugin sync runs before the logger service exists; it stays silent on device unless
// DSH_HARMONY_BOOT_LOG=1 is set (there is no console to read on device).
const silentLogger =
  process.env.DSH_HARMONY_BOOT_LOG === '1'
    ? { info: console.log, warn: console.warn, error: console.error, debug: console.debug }
    : { info() {}, warn() {}, error() {}, debug() {} };

function summarizeCompat(compat) {
  return {
    active: compat.active,
    webAssembly: compat.webAssembly,
    httpLazy: compat.httpLazy,
    fetch: compat.fetch,
    sealed: [...compat.sealed],
  };
}

function summarizeSelfCheck(check) {
  return {
    status: check.status,
    durationMs: check.durationMs,
    cases: check.cases.map((item) => ({ name: item.name, ok: item.ok === true })),
  };
}

function cookieHeader(response) {
  const getter =
    response.headers && typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  const values =
    Array.isArray(getter) && getter.length > 0
      ? getter
      : String((response.headers && response.headers.get('set-cookie')) || '').split(',\n');
  return values
    .filter((value) => value !== '')
    .map((value) => value.split(';')[0])
    .join('; ');
}

async function verifyRemoteReady(origin, cookie, WebSocket) {
  return await new Promise((resolve, reject) => {
    const socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/remote.mux', {
      headers: { cookie, origin },
      handshakeTimeout: 8000,
    });
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        socket.terminate();
        reject(error);
      } else {
        socket.close();
        resolve(true);
      }
    };
    const timer = setTimeout(() => finish(new Error('REMOTE_READY_TIMEOUT')), 8000);
    socket.on('error', () => finish(new Error('REMOTE_UPGRADE_FAILED')));
    socket.on('close', () => {
      if (!settled) finish(new Error('REMOTE_CLOSED_BEFORE_READY'));
    });
    socket.on('open', () =>
      socket.send(
        JSON.stringify({
          type: 'open',
          streamId: 'host-readiness',
          endpoint: '$events',
          payload: { args: {} },
        }),
      ),
    );
    socket.on('message', (bytes) => {
      try {
        const message = JSON.parse(String(bytes));
        if (
          message.type !== 'item' ||
          message.streamId !== 'host-readiness' ||
          message.value?.type !== 'ready' ||
          typeof message.value?.host?.home !== 'string'
        ) {
          finish(new Error('REMOTE_READY_INVALID'));
        } else finish();
      } catch {
        finish(new Error('REMOTE_READY_INVALID'));
      }
    });
  });
}

async function verifyAuthenticatedEntry(entryUrl, bootstrapUrls = [], WebSocket, options = {}) {
  const lightBootstrap = options.lightBootstrap === true;
  const parsed = new URL(entryUrl);
  const origin = parsed.origin;
  const exchange = await fetch(entryUrl, { redirect: 'manual' });
  if (![301, 302, 303, 307, 308].includes(exchange.status)) {
    throw new Error('AUTH_EXCHANGE_STATUS:' + exchange.status);
  }
  const cookie = cookieHeader(exchange);
  if (cookie === '') throw new Error('AUTH_COOKIE_MISSING');
  const authenticated = await fetch(origin + '/', { headers: { cookie }, redirect: 'manual' });
  if (authenticated.status !== 200) throw new Error('AUTH_PAGE_STATUS:' + authenticated.status);
  const body = await authenticated.text();
  if (body === '') throw new Error('AUTH_PAGE_EMPTY');
  const normalizedHtml = body.replaceAll('&amp;', '&');
  for (const source of bootstrapUrls) {
    const url = new URL(source, origin);
    if (url.origin !== origin || !normalizedHtml.includes(source)) {
      throw new Error('BOOTSTRAP_NOT_IN_HTML');
    }
    if (!lightBootstrap) {
      const asset = await fetch(url, { headers: { cookie }, redirect: 'manual' });
      if (asset.status !== 200 || (await asset.text()).length === 0) throw new Error('BOOTSTRAP_ASSET_FAILED');
    }
  }
  const endpoint = 'session/list';
  const [remoteReady, rpc] = await Promise.all([
    WebSocket ? verifyRemoteReady(origin, cookie, WebSocket) : Promise.resolve(false),
    fetch(origin + '/api/' + endpoint, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'host-readiness',
        method: endpoint,
        payload: { args: { _request: {} } },
      }),
      signal: AbortSignal.timeout(8000),
    }),
  ]);
  if (rpc.status !== 200) throw new Error('SESSION_LIST_HTTP:' + rpc.status);
  const result = await rpc.json();
  if (result.rpcId !== 'host-readiness' || result.result?.ok !== true) throw new Error('SESSION_LIST_RPC_FAILED');
  return {
    remoteReady,
    sessionListRpc: true,
    bootstrapAssets: bootstrapUrls.length,
    exchangeStatus: exchange.status,
    pageStatus: authenticated.status,
    pageBytes: Buffer.byteLength(body),
    tokenLength: String(parsed.searchParams.get('token') || '').length,
  };
}

async function importRuntimeModule(requireRuntime, name) {
  const entry = requireRuntime.resolve(name);
  return await import(pathToFileURL(entry).href);
}

function workspacePackageRoots(runtimeRoot) {
  const tavernRoot = path.join(runtimeRoot, 'tavern-plugin');
  if (!fs.existsSync(path.join(tavernRoot, 'package.json'))) return null;
  return new Map([
    ['dsh-tavern-plugin', tavernRoot],
    ['dsh-tavern-remote', path.join(tavernRoot, 'packages', 'dsh-tavern-remote')],
    ['dsh-dream-skin', path.join(tavernRoot, 'packages', 'dsh-dream-skin')],
    ['dsh-asset-library', path.join(tavernRoot, 'packages', 'dsh-asset-library')],
    ['dsh-tavern-stage', path.join(tavernRoot, 'packages', 'dsh-tavern-stage')],
    ['dsh-tavern-tts', path.join(tavernRoot, 'packages', 'dsh-tavern-tts')],
  ]);
}

function resolveWorkspaceSpecifier(specifier, roots) {
  if (!roots || typeof specifier !== 'string') return null;
  for (const [pkgName, pkgDir] of roots.entries()) {
    if (specifier !== pkgName && !specifier.startsWith(pkgName + '/')) continue;
    const sub = specifier === pkgName ? '.' : './' + specifier.slice(pkgName.length + 1);
    if (sub === './package.json') return path.join(pkgDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    const exp = pkg.exports;
    if (typeof exp === 'string' && sub === '.') return path.resolve(pkgDir, exp);
    if (exp && typeof exp === 'object' && Object.hasOwn(exp, sub)) {
      const target = exp[sub];
      const rel = typeof target === 'string' ? target : target?.import || target?.default || target?.node;
      if (typeof rel === 'string') return path.resolve(pkgDir, rel);
    }
    if (sub === '.' && typeof pkg.main === 'string') return path.resolve(pkgDir, pkg.main);
    const direct = path.resolve(pkgDir, sub);
    if (fs.existsSync(direct)) return direct;
  }
  return null;
}

function writeFileIfChangedSync(targetPath, content) {
  try {
    if (fs.readFileSync(targetPath, 'utf8') === content) return;
  } catch {
    // Missing or different content: write it below.
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const temporary = targetPath + '.tmp-' + process.pid;
  const fd = fs.openSync(temporary, 'w', 0o600);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, targetPath);
}

function ensureWorkspaceBundleMarkers(profileDir, runtimeRoot) {
  const roots = runtimeRoot ? workspacePackageRoots(runtimeRoot) : null;
  const markerRedirects = new Map();
  if (!roots) return markerRedirects;
  for (const [pkgName, realDirRaw] of roots.entries()) {
    const realDir = path.resolve(realDirRaw);
    const pkgJsonPath = path.join(realDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;
    const rawManifest = fs.readFileSync(pkgJsonPath, 'utf8');
    const markerDir = path.resolve(profileDir, 'node_modules', pkgName);
    writeFileIfChangedSync(path.join(markerDir, 'package.json'), rawManifest);
    let parsed = null;
    try {
      parsed = JSON.parse(rawManifest);
    } catch {
      // A malformed manifest is treated as having no patch.
    }
    const patchDecl = parsed?.dsh?.bundle?.patch;
    const patchFiles = typeof patchDecl === 'string' ? [patchDecl] : Array.isArray(patchDecl) ? patchDecl : [];
    for (const relPatch of patchFiles) {
      if (typeof relPatch !== 'string' || relPatch === '') continue;
      const srcPatch = path.resolve(realDir, relPatch);
      if (!fs.existsSync(srcPatch)) continue;
      const dstPatch = path.resolve(markerDir, relPatch);
      writeFileIfChangedSync(dstPatch, fs.readFileSync(srcPatch, 'utf8'));
    }
    markerRedirects.set(markerDir, realDir);
  }
  return markerRedirects;
}

function mapMarkerPath(candidatePath, markerRedirects) {
  if (!markerRedirects || markerRedirects.size === 0 || typeof candidatePath !== 'string') return null;
  const normalized = path.resolve(candidatePath);
  for (const [markerDir, realDir] of markerRedirects.entries()) {
    if (normalized === markerDir) return realDir;
    if (normalized.startsWith(markerDir + path.sep)) {
      return path.join(realDir, normalized.slice(markerDir.length + 1));
    }
  }
  return null;
}

function mapMarkerFileUrl(fileUrl, markerRedirects) {
  if (!markerRedirects || markerRedirects.size === 0 || typeof fileUrl !== 'string' || !fileUrl.startsWith('file:'))
    return null;
  let parsed;
  try {
    parsed = new URL(fileUrl);
  } catch {
    return null;
  }
  let fsPath;
  try {
    fsPath = fileURLToPath(parsed);
  } catch {
    return null;
  }
  const remapped = mapMarkerPath(fsPath, markerRedirects);
  if (!remapped) return null;
  const targetUrl = pathToFileURL(remapped);
  targetUrl.search = parsed.search;
  targetUrl.hash = parsed.hash;
  return targetUrl.href;
}

function rewriteMarkerPatchEntries(patches, markerRedirects) {
  if (!Array.isArray(patches) || !markerRedirects || markerRedirects.size === 0) return patches;
  const visit = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    if (typeof entry.name === 'string') {
      if (entry.name.startsWith('file:')) {
        const remappedUrl = mapMarkerFileUrl(entry.name, markerRedirects);
        if (remappedUrl) entry.name = remappedUrl;
      } else if (path.isAbsolute(entry.name)) {
        const remapped = mapMarkerPath(entry.name, markerRedirects);
        if (remapped) entry.name = pathToFileURL(remapped).href;
      }
    }
    if (entry.group && Array.isArray(entry.config)) entry.config.forEach(visit);
  };
  for (const patch of patches) {
    if (Array.isArray(patch?.insert)) patch.insert.forEach(visit);
  }
  return patches;
}

function isRelativeSpecifier(specifier) {
  return specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../');
}

function installProfileModuleResolution(
  profileRoot,
  installAnchor,
  runtimeRoot,
  markerRedirects,
  resolveCache = null,
  userPluginRoot = '',
) {
  if (typeof registerHooks !== 'function') throw new Error('SYNC_MODULE_HOOKS_UNAVAILABLE');
  const profileUrl = pathToFileURL(path.resolve(profileRoot) + path.sep).href;
  const anchorUrl = pathToFileURL(installAnchor).href;
  const roots = runtimeRoot ? workspacePackageRoots(runtimeRoot) : null;
  const runtimeUrl = runtimeRoot ? pathToFileURL(path.resolve(runtimeRoot) + path.sep).href : '';
  // Tavern user plugins live under the data root (<DSH_HOME>/profile-data/tavern/data), not under
  // <DSH_HOME>/profiles, so their bare imports (DSH peer packages) need the same anchor fallback.
  const dataUrl = userPluginRoot ? pathToFileURL(path.resolve(userPluginRoot) + path.sep).href : '';
  const redirects = markerRedirects instanceof Map && markerRedirects.size > 0 ? markerRedirects : null;
  const jitlessUndiciPath =
    typeof WebAssembly === 'undefined' ? path.join(__dirname, 'jitless', 'undici-shim.cjs') : null;
  const patchCjs = Boolean(roots || redirects || jitlessUndiciPath);
  const originalResolveFilename = Module && Module._resolveFilename;
  if (patchCjs && typeof originalResolveFilename === 'function') {
    Module._resolveFilename = function harmonyResolve(request, parent, isMain, options) {
      if (jitlessUndiciPath && request === 'undici') return jitlessUndiciPath;
      const mapped = resolveWorkspaceSpecifier(request, roots);
      if (mapped) return mapped;
      let nextRequest = request;
      let nextParent = parent;
      if (redirects && typeof request === 'string') {
        if (request.startsWith('file:')) {
          const remappedUrl = mapMarkerFileUrl(request, redirects);
          if (remappedUrl) nextRequest = fileURLToPath(remappedUrl);
        } else if (path.isAbsolute(request)) {
          const remapped = mapMarkerPath(request, redirects);
          if (remapped) nextRequest = remapped;
        } else if (isRelativeSpecifier(request) && parent && typeof parent.filename === 'string') {
          const remappedParent = mapMarkerPath(parent.filename, redirects);
          if (remappedParent) {
            nextParent = {
              ...parent,
              filename: remappedParent,
              paths:
                typeof Module._nodeModulePaths === 'function'
                  ? Module._nodeModulePaths(path.dirname(remappedParent))
                  : parent.paths,
            };
          }
        }
      }
      return originalResolveFilename.call(this, nextRequest, nextParent, isMain, options);
    };
  }
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (jitlessUndiciPath && specifier === 'undici') {
        return { url: pathToFileURL(jitlessUndiciPath).href, shortCircuit: true };
      }
      const mapped = resolveWorkspaceSpecifier(specifier, roots);
      if (mapped) return { url: pathToFileURL(mapped).href, shortCircuit: true };
      let nextSpecifier = specifier;
      let nextContext = context;
      let redirected = false;
      if (redirects && typeof specifier === 'string') {
        if (specifier.startsWith('file:')) {
          const remappedUrl = mapMarkerFileUrl(specifier, redirects);
          if (remappedUrl) {
            nextSpecifier = remappedUrl;
            redirected = true;
          }
        } else if (path.isAbsolute(specifier)) {
          const remapped = mapMarkerPath(specifier, redirects);
          if (remapped) {
            nextSpecifier = pathToFileURL(remapped).href;
            redirected = true;
          }
        } else if (isRelativeSpecifier(specifier)) {
          const remappedParent = mapMarkerFileUrl(String(context.parentURL || ''), redirects);
          if (remappedParent) {
            nextContext = { ...context, parentURL: remappedParent };
            redirected = true;
          }
        }
      }
      if (!redirected && resolveCache?.active) {
        const cached = resolveCache.lookup(nextSpecifier, nextContext);
        if (cached) return cached;
      }
      try {
        const resolved = nextResolve(nextSpecifier, nextContext);
        if (!redirected && resolveCache?.active) resolveCache.record(nextSpecifier, nextContext, resolved);
        return resolved;
      } catch (error) {
        const bare =
          !nextSpecifier.startsWith('.') &&
          !nextSpecifier.startsWith('/') &&
          !nextSpecifier.startsWith('#') &&
          !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(nextSpecifier);
        const parentUrl = String(nextContext.parentURL || '');
        const inScope =
          parentUrl.startsWith(profileUrl) ||
          (runtimeUrl !== '' && parentUrl.startsWith(runtimeUrl)) ||
          (dataUrl !== '' && parentUrl.startsWith(dataUrl));
        if (!bare || !inScope || !['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'].includes(error && error.code))
          throw error;
        return nextResolve(nextSpecifier, { ...nextContext, parentURL: anchorUrl });
      }
    },
  });
  return {
    deregister() {
      try {
        hook.deregister();
      } catch {
        // Best effort: the hook is being replaced anyway.
      }
      if (patchCjs && typeof originalResolveFilename === 'function') {
        Module._resolveFilename = originalResolveFilename;
      }
    },
  };
}

function isIsolatedStartupBlock(root, launch, decision) {
  return (
    typeof root === 'string' &&
    path.isAbsolute(root) &&
    path.resolve(root) === root &&
    path.basename(path.dirname(root)) === 'reliability-verification-v1' &&
    /^host-[0-9]+$/.test(path.basename(root)) &&
    launch?.harmonyVerificationFault === 'block-startup-js' &&
    decision?.candidate === true
  );
}

function ensureProfileManifestBundles(profileDir, bundles) {
  const manifestPath = path.join(profileDir, 'package.json');
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    // Missing or malformed manifest: start from an empty bundle list.
  }
  const existing = Array.isArray(current?.dsh?.profile?.bundles) ? current.dsh.profile.bundles : [];
  const merged = [...bundles];
  for (const extra of existing) {
    if (typeof extra === 'string' && extra !== '' && extra !== 'dsh-profile-tavern' && !merged.includes(extra)) {
      merged.push(extra);
    }
  }
  const next = {
    ...current,
    name: current.name || 'dsh-profile-tavern',
    private: true,
    dependencies: current.dependencies || {},
    dsh: { ...(current.dsh || {}), profile: { ...(current.dsh?.profile || {}), bundles: merged } },
  };
  writeJsonAtomicSync(manifestPath, next);
}

async function startHost(options) {
  const configuration = options && typeof options === 'object' ? options : {};
  const root = String(configuration.root || '');
  const statusPath = String(configuration.statusPath || '');
  if (!root || !path.isAbsolute(root)) throw new Error('INVALID_HOST_ROOT');
  const trace = createBootTrace();
  const bootStarted = performance.now();
  const runtime = { node: process.version, platform: process.platform, arch: process.arch };
  const report = {
    runtime,
    root,
    schema: 1,
    startedAt: new Date().toISOString(),
    status: 'running',
    stage: 'compat',
  };
  const launchPath = path.join(root, 'launch.json');
  const launch = fs.existsSync(launchPath) ? JSON.parse(fs.readFileSync(launchPath, 'utf8')) : {};
  const deviceType = resolveDeviceType(launch, configuration);
  report.deviceType = deviceType;
  report.coldStartId =
    typeof launch.coldStartId === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(launch.coldStartId) ? launch.coldStartId : '';
  report.timing = trace.stage('compat');
  installCrashGuard({ root, statusPath, report });
  const stage = (name) => {
    report.stage = name;
    report.timing = trace.stage(name);
    writeStatus(statusPath, report);
  };
  const settleFailure = (error) => {
    let port = 0;
    try {
      port = resolveHostWebPort(root);
    } catch {
      // The port is only used to enrich the error message.
    }
    const normalized = normalizeBootError(error, port);
    report.timing = trace.snapshot();
    report.status = 'failed';
    report.error = String((normalized && normalized.message) || normalized);
    const fixedCode = classifyBootErrorCode(normalized, report.stage);
    report.runtimeInstall = { ...report.runtimeInstall, phase: 'failed', errorCode: fixedCode };
    writeStatus(statusPath, report);
    throw Object.assign(new Error(report.error), { stage: report.stage, code: fixedCode });
  };

  let profileHooks = null;
  let fsProbeCache = null;
  let resolveCache = null;
  let activeCacheKey = '';
  let activeHomeRoot = '';
  let compileCacheEnabled = false;
  let compileCacheError = null;
  let bootedContext = null;
  let stopReadiness = null;
  let runtimeDecision = null;
  let candidateCommitted = false;
  let cleanupScheduled = false;
  let cleanupTimer = null;
  let startupTimer = null;
  let expired = false;
  let latestTiming = null;
  let startupComplete = false;
  const flushStartupCaches = () => {
    try {
      resolveCache?.flush?.();
    } catch {
      // Best effort flush before exit.
    }
    if (compileCacheEnabled && typeof flushCompileCache === 'function') {
      try {
        flushCompileCache();
      } catch {
        // Best effort flush; the compile cache is optional by design.
      }
    }
  };
  const scheduleStorageCleanup = () => {
    if (cleanupScheduled || configuration.runtimeRoot) return;
    cleanupScheduled = true;
    const payloadPath = typeof launch.runtimePayload === 'string' ? launch.runtimePayload : '';
    const parentDir = path.dirname(root);
    const payloadInFiles =
      payloadPath !== '' && path.resolve(payloadPath).startsWith(path.resolve(parentDir, 'runtime-payload') + path.sep);
    const activePayloadSha256 = payloadInFiles ? path.basename(path.dirname(payloadPath)) : '';
    cleanupTimer = setTimeout(async () => {
      cleanupTimer = null;
      try {
        report.storageCleanup = await pruneRetiredArtifactsAsync(parentDir, {
          activeHostDirectory: path.basename(root),
          activePayloadSha256: /^[a-f0-9]{64}$/.test(activePayloadSha256) ? activePayloadSha256 : '',
          clearLegacyPayloads: !payloadInFiles,
          homeRoot: activeHomeRoot,
          activeCacheKey,
        });
        writeStatus(statusPath, report);
      } catch (error) {
        process.stderr.write(
          '[harmony-boot] storage cleanup warning: ' + String((error && error.message) || error) + '\n',
        );
      }
    }, 3000);
    cleanupTimer.unref();
  };
  const launchOffset =
    Number.isFinite(launch.preNodeElapsedMs) && launch.preNodeElapsedMs >= 0 ? launch.preNodeElapsedMs : 0;
  const elapsed = () => Math.round(launchOffset + performance.now() - bootStarted);
  const checkDeadline = () => {
    if (expired || elapsed() > 360000 || fs.existsSync(path.join(root, 'startup-timeout.json')))
      throw Error('STARTUP_TIMEOUT');
  };
  const confirmReady = (timing) => {
    latestTiming = timing;
    if (timing.frontendReady !== true) {
      report.timing = timing;
      writeStatus(statusPath, report);
      return;
    }
    if (!startupComplete) checkDeadline();
    if (report.authentication?.remoteReady !== true || report.authentication?.sessionListRpc !== true) return;
    if (runtimeDecision?.candidate && !candidateCommitted) {
      report.runtimeInstall = {
        ...report.runtimeInstall,
        ...commitRuntimeSelection(root, runtimeDecision.payload, {
          bootId: timing.bootId,
          authenticated: true,
          frontendReady: true,
          businessReady: timing.businessReady === true,
        }),
      };
      candidateCommitted = true;
    }
    startupComplete = true;
    clearTimeout(startupTimer);
    flushStartupCaches();
    report.timing = { ...timing, totalElapsedMs: elapsed() };
    writeStatus(statusPath, report);
    scheduleStorageCleanup();
  };
  try {
    startupTimer = setTimeout(
      async () => {
        expired = true;
        markRuntimeInstallFailed(root, Error('STARTUP_TIMEOUT'));
        report.status = 'failed';
        report.stage = 'startup-timeout';
        report.timing = { ...trace.snapshot(), frontendReady: false, totalElapsedMs: elapsed() };
        writeStatus(statusPath, report);
        try {
          if (stopReadiness) await stopReadiness();
          if (bootedContext) await bootedContext.fiber.dispose();
        } catch {
          // Best effort: shutdown continues even if dispose fails.
        }
      },
      Math.max(1, 360000 - launchOffset),
    );
    startupTimer.unref();
    installNoSymlinkFallback();
    installNoHardLinkFallback();
    const homeRoot = path.join(path.dirname(root), 'dsh-home-harmony-v3');
    const sandboxEnv = ensureSandboxEnvironment(homeRoot);

    const compat = installIfNeeded((line) => process.stderr.write(line + '\n'));
    report.compat = summarizeCompat(compat);
    const selfCheck = await runSelfCheck((line) => process.stderr.write(line + '\n'), {
      fetch: compat.fetchImpl,
      budgetMs: 8000,
      timeoutMs: 5000,
    });
    report.networkSelfCheck = summarizeSelfCheck(selfCheck);
    if (selfCheck.status !== 'ok') throw new Error('NETWORK_SELF_CHECK_FAILED');

    stage('runtime-install');
    writeStatus(statusPath, report);
    const verifyMode = process.env.DSH_HARMONY_VERIFY_MODE === 'full' ? 'full' : 'fast';
    runtimeDecision = await resolveRuntime({
      root,
      launch,
      configuration,
      bootId: trace.snapshot().bootId,
      verifyMode,
      onProgress(progress) {
        checkDeadline();
        report.runtimeInstall = { ...report.runtimeInstall, ...progress };
        writeStatus(statusPath, report);
      },
    });
    checkDeadline();
    const runtimeRoot = runtimeDecision.runtimeRoot;
    report.runtimeRoot = runtimeRoot;
    report.runtimeSource = runtimeDecision.source;
    report.runtimeInstall = runtimeDecision.installState || null;
    if (runtimeDecision.candidate) {
      report.runtimeCandidate = {
        runtimeDirectory: runtimeDecision.payload.runtimeDirectory,
        payloadSha256: runtimeDecision.payload.archive.sha256,
      };
    }
    if (isIsolatedStartupBlock(root, launch, runtimeDecision)) {
      stage('verification-blocking-js');
      writeStatus(statusPath, report);
      while (true) {}
    }
    stage('runtime-manifest');
    writeStatus(statusPath, report);
    const manifest = JSON.parse(fs.readFileSync(path.join(runtimeRoot, 'runtime-manifest.json'), 'utf8'));
    if (manifest.dshVersion !== ADAPTED_DSH_VERSION) {
      throw new Error('MANIFEST_VERSION_MISMATCH:' + manifest.dshVersion);
    }

    const tavern =
      (configuration.mode || runtimeDecision.mode || (manifest.kind === 'harmony-tavern-v36' ? 'tavern' : 'web')) ===
      'tavern';
    const desktopFull = tavern && deviceType === '2in1';
    if (tavern && (manifest.kind !== 'harmony-tavern-v36' || manifest.profile?.name !== 'harmony-tavern')) {
      throw new Error('INVALID_TAVERN_RUNTIME_MANIFEST');
    }
    report.profile = desktopFull ? 'harmony-tavern-desktop' : tavern ? 'harmony-tavern' : PROFILE_NAME;
    if (tavern) trace.requireBusinessReadiness();

    stage('dsh-tree');
    const dshManifest = path.join(runtimeRoot, 'node_modules/@deepseek-ai/dsh/package.json');
    const dshPackage = JSON.parse(fs.readFileSync(dshManifest, 'utf8'));
    if (dshPackage.version !== ADAPTED_DSH_VERSION) {
      throw new Error('DSH_TREE_VERSION_MISMATCH:' + dshPackage.version);
    }

    stage('home');

    activeHomeRoot = homeRoot;
    report.homeRoot = homeRoot;
    fs.mkdirSync(homeRoot, { recursive: true });
    process.env.DSH_HOME = homeRoot;
    activeCacheKey = (
      path.basename(runtimeRoot) +
      '-' +
      String(manifest.treeSha256 || '').slice(0, 12) +
      '-' +
      process.version
    ).replace(/[^a-zA-Z0-9._-]/g, '_');
    const cacheRoot = path.join(homeRoot, '.cache');
    if (process.env.DSH_HARMONY_COMPILE_CACHE !== 'off' && typeof enableCompileCache === 'function') {
      try {
        const ccDir = path.join(cacheRoot, 'v8-cc-' + activeCacheKey);
        fs.mkdirSync(ccDir, { recursive: true });
        const ccStatus = enableCompileCache(ccDir);
        compileCacheEnabled = ccStatus?.status === 1 || ccStatus?.status === 2;
      } catch (error) {
        compileCacheError = String((error && error.message) || error);
      }
    }
    resolveCache = createResolveCache({
      runtimeRoot,
      cachePath: path.join(cacheRoot, 'resolve-cache-' + activeCacheKey + '.json'),
      cacheKey: activeCacheKey,
      enabled: process.env.DSH_HARMONY_RESOLVE_CACHE !== 'off',
    });
    fsProbeCache = installFsProbeCache(runtimeRoot, {
      enabled: process.env.DSH_HARMONY_FS_PROBE_CACHE !== 'off',
    });
    if (tavern) {
      process.env.DSH_TAVERN_RUNTIME_HOST = desktopFull ? 'harmonyos-desktop' : 'harmonyos';
      process.env.DSH_TAVERN_DATA_PROFILE = 'tavern';
      process.env.DSH_TAVERN_SERVER_SCRIPTS = '0';
      process.env.DSH_TAVERN_TEMPLATE_TRANSPORT = 'worker';
      process.env.DSH_TAVERN_HARMONY_DEVICE = deviceType;
      process.env.DSH_TAVERN_MOBILE_LAYOUT = '1';
      await syncBundledPluginsIfPresent(runtimeRoot, homeRoot);
    }
    process.env.DSH_TELEMETRY_DISABLED = process.env.DSH_TELEMETRY_DISABLED || '1';

    stage('profile');
    writeStatus(statusPath, report);
    const requireRuntime = createRequire(dshManifest);
    process.env.DSH_BOOT_MODULE = requireRuntime.resolve('@deepseek-ai/dsh-app-boot');
    const appBoot = await importRuntimeModule(requireRuntime, '@deepseek-ai/dsh-app-boot');
    const cmdline = await importRuntimeModule(requireRuntime, '@deepseek-ai/dsh-cmdline');
    const launchEnvironment = await importRuntimeModule(requireRuntime, '@deepseek-ai/dsh-launch-environment');
    const bundles = tavern
      ? Array.isArray(manifest.profile?.bundles)
        ? manifest.profile.bundles
        : TAVERN_V36_BUNDLES
      : ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'];
    const profileName = tavern ? 'tavern' : PROFILE_NAME;
    const profileDir = path.join(homeRoot, 'profiles', profileName);
    appBoot.initProfile(profileDir, bundles);
    ensureProfileManifestBundles(profileDir, bundles);
    const markerRedirects = tavern ? ensureWorkspaceBundleMarkers(profileDir, runtimeRoot) : new Map();
    profileHooks = installProfileModuleResolution(
      path.join(homeRoot, 'profiles'),
      dshManifest,
      runtimeRoot,
      markerRedirects,
      resolveCache,
      tavern ? resolveHarmonyTavernDataRoot(homeRoot) : '',
    );
    if (tavern) await preSyncUserPluginsBeforeBoot(runtimeRoot, homeRoot);
    const profile = appBoot.loadProfileDirectory('dsh', profileDir, dshManifest);
    for (const layer of profile.layers) rewriteMarkerPatchEntries(layer.patches, markerRedirects);
    report.profileLayers = profile.layers.map((layer) => layer.packageName);
    report.skippedBundles = profile.skippedBundles;
    if (tavern && profile.skippedBundles.length > 0) {
      process.stderr.write('[harmony-boot] skipped bundles: ' + JSON.stringify(profile.skippedBundles) + '\n');
      throw new Error('PROFILE_BUNDLES_SKIPPED');
    }
    stage('profile-resolution');
    report.moduleResolution = 'scoped-runtime-hook';
    writeStatus(statusPath, report);
    const rootConfig = path.join(profileDir, 'cordis.yml');
    fs.writeFileSync(rootConfig, PROFILE_ROOT_CONFIG);

    stage('plugins');
    writeStatus(statusPath, report);
    const homePatches = appBoot.loadOptionalPatches('dsh', path.join(homeRoot, 'cordis.patch.yml')) || [];
    // One source for both the boot patch list and profileContext.overlays: dsh-hmr and
    // dsh-config-editor recompose the root Include from readProfilePatches(), which keeps
    // only bundle layers, the user patch, the home patch and context.overlays. Overlays
    // passed to boot() alone are silently dropped by that first recompose.
    const hostOverlays = createHostOverlayPatches({
      tavern,
      homeRoot,
      readinessModule: path.join(__dirname, 'host-readiness/index.mjs'),
    });
    const patches = [
      ...profile.layers.flatMap((layer) => layer.patches),
      ...profile.patches,
      ...homePatches,
      ...hostOverlays,
    ];
    const requestExit = async (exitCode) => {
      clearTimeout(startupTimer);
      stage('stopping');
      report.exitCode = exitCode;
      writeStatus(statusPath, report);
      try {
        if (stopReadiness) {
          await stopReadiness();
          stopReadiness = null;
        }
        if (bootedContext !== null) await bootedContext.fiber.dispose();
      } finally {
        if (profileHooks) {
          profileHooks.deregister();
          profileHooks = null;
        }
        stage('stopped');
        report.status = 'stopped';
        writeStatus(statusPath, report);
      }
    };
    const environment = launchEnvironment.createLaunchEnvironmentSnapshot([
      {
        source: 'process',
        values: {
          DSH_HOME: homeRoot,
          HOME: sandboxEnv.homeRoot,
          AGENTS_HOME: sandboxEnv.agentsRoot,
          TMPDIR: sandboxEnv.tmpRoot,
          DSH_TELEMETRY_DISABLED: '1',
        },
      },
    ]);
    const webPortArg =
      Number.isInteger(configuration.port) && configuration.port >= 0
        ? String(configuration.port)
        : String(resolveHostWebPort(root));
    const webPort = Number(webPortArg);
    const createAppReady = () => {
      let ready = false;
      const listeners = new Set();
      return {
        service: {
          onReady(listener) {
            if (ready) {
              listener();
              return () => {};
            }
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
        },
        commit() {
          if (ready) return;
          ready = true;
          for (const listener of [...listeners]) listener();
          listeners.clear();
        },
      };
    };
    const appReady = createAppReady();
    const profileContext = {
      name: profileName,
      dir: profileDir,
      patchPath: path.join(profileDir, 'cordis.patch.yml'),
      installAnchor: dshManifest,
      startedBundles: profile.layers.map((layer) => layer.packageName),
      cwd: process.cwd(),
      home: homeRoot,
      overlays: structuredClone(hostOverlays),
      telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
    };
    const context = await appBoot.boot(
      'dsh',
      rootConfig,
      structuredClone(patches),
      (hostContext) => {
        bootedContext = hostContext;
        hostContext.provide('profileContext', profileContext);
        hostContext.provide(launchEnvironment.DSH_LAUNCH_ENVIRONMENT_KEY, environment);
        cmdline.provideCmdline(hostContext, {
          args: ['--host', '127.0.0.1', '--port', webPortArg, '--no-open'],
          exit: requestExit,
          ready: appReady.service,
        });
      },
      pathToFileURL(dshManifest).href,
    );
    appReady.commit();
    bootedContext = context;
    const hostCapabilities = tavern
      ? {
          mode: desktopFull ? 'harmonyos-desktop' : 'harmonyos-phone',
          deviceType,
          v36: true,
          javascript: true,
          ejs: true,
          mvu: true,
          userPlugins: true,
        }
      : null;
    stopReadiness = registerHostReadiness(context, trace, confirmReady, hostCapabilities);
    const port = context.webServer && context.webServer.port;
    if (!Number.isInteger(port) || port <= 0) throw new Error('WEB_SERVER_PORT_INVALID:' + String(port));
    if (process.platform === 'openharmony' && webPort > 0 && port !== webPort)
      throw new Error('WEB_ORIGIN_PORT_CHANGED');
    const entryUrl = context.connection.authenticatedUrl('http://127.0.0.1:' + port);

    stage('client-graph');
    const graph = context.clientModules && context.clientModules.graph();
    report.clientGraph = {
      entries: graph && graph.entries ? graph.entries.length : 0,
      batches: graph && graph.batches ? graph.batches.length : 0,
    };
    if (
      !report.clientGraph.entries ||
      !report.clientGraph.batches ||
      !graph.entries.some((entry) => entry.id === '@deepseek-ai/dsh-client-connection')
    ) {
      throw new Error('CLIENT_GRAPH_EMPTY');
    }
    if (!graph.entries.some((entry) => entry.id === 'dsh-harmony-host-readiness')) {
      throw new Error('HOST_READINESS_CLIENT_MISSING');
    }
    const bootstrapUrls = graph.batches.filter((batch) => batch.phase === 'bootstrap').map((batch) => batch.url);
    if (!bootstrapUrls.length) throw new Error('CLIENT_BOOTSTRAP_MISSING');
    stage('authentication');
    writeStatus(statusPath, report);
    const lightBootstrap = !runtimeDecision.candidate && process.env.DSH_HARMONY_VERIFY_MODE !== 'full';
    report.authentication = await verifyAuthenticatedEntry(entryUrl, bootstrapUrls, requireRuntime('ws'), {
      lightBootstrap,
    });
    checkDeadline();
    if (latestTiming?.frontendReady) confirmReady(latestTiming);
    if (fsProbeCache) {
      fsProbeCache.uninstall();
    }
    const resolveFlush = resolveCache?.flush?.() || { written: false, entries: 0 };
    if (compileCacheEnabled && typeof flushCompileCache === 'function') {
      try {
        flushCompileCache();
      } catch {
        // Best effort flush on exit; nothing left to do on failure.
      }
    }
    report.startupCache = {
      compileCache: compileCacheEnabled,
      resolveCache: { ...(resolveCache?.stats?.() || {}), written: resolveFlush.written },
      fsProbeCache: fsProbeCache?.stats?.() || null,
      compileCacheError,
    };
    report.entryUrl = entryUrl;
    report.entryOrigin = new URL(entryUrl).origin;
    report.port = port;
    report.readyAt = new Date().toISOString();
    report.timing = trace.snapshot();
    stage('ready');
    report.status = 'passed';
    writeStatus(statusPath, report);

    const stop = async () => {
      clearTimeout(startupTimer);
      if (cleanupTimer) {
        clearTimeout(cleanupTimer);
        cleanupTimer = null;
      }
      if (fsProbeCache) {
        fsProbeCache.uninstall();
        fsProbeCache = null;
      }
      flushStartupCaches();
      try {
        if (stopReadiness) {
          await stopReadiness();
          stopReadiness = null;
        }
        await context.fiber.dispose();
      } finally {
        if (profileHooks) {
          profileHooks.deregister();
          profileHooks = null;
        }
      }
    };
    return { report, context, stop };
  } catch (error) {
    clearTimeout(startupTimer);
    if (cleanupTimer) {
      clearTimeout(cleanupTimer);
      cleanupTimer = null;
    }
    if (fsProbeCache) {
      fsProbeCache.uninstall();
      fsProbeCache = null;
    }
    let port = 0;
    try {
      port = resolveHostWebPort(root);
    } catch {
      // The port is only used to enrich the error message.
    }
    const normalized = normalizeBootError(error, port);
    const classified = classifyBootErrorCode(normalized, report.stage);
    markRuntimeInstallFailed(root, Object.assign(new Error(classified), { cause: normalized }));
    try {
      if (stopReadiness) await stopReadiness();
    } catch {
      // Best effort: the readiness server is going away anyway.
    }
    try {
      if (bootedContext !== null) await bootedContext.fiber.dispose();
    } catch {
      // Best effort: shutdown continues even if dispose fails.
    }
    if (profileHooks) {
      profileHooks.deregister();
      profileHooks = null;
    }
    settleFailure(normalized);
  }
}

module.exports = {
  startHost,
  resolveDeviceType,
  normalizeBootError,
  classifyBootErrorCode,
  ensureSandboxEnvironment,
  createHostOverlayPatches,
  createHarmonyOverlayPatches,
  createHarmonyDesktopPatches: createHarmonyOverlayPatches,
  isIsolatedStartupBlock,
  ADAPTED_DSH_VERSION,
  TAVERN_V36_BUNDLES,
  RUNTIME_SELECTION_PATTERN,
  PLATFORM_PATCHES,
  installNoSymlinkFallback,
  installNoHardLinkFallback,
  ensureWorkspaceBundleMarkers,
  rewriteMarkerPatchEntries,
  installProfileModuleResolution,
  resolveHarmonyTavernDataRoot,
  removeMisplacedBundledPlugins,
  syncBundledPluginsIfPresent,
  preSyncUserPluginsBeforeBoot,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--self') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-harmony-host-'));
    const statusPath = path.join(root, 'node-status.json');
    startHost({
      root,
      statusPath,
      runtimeRoot: process.env.DSH_HOST_RUNTIME,
      port: 0,
      mode: process.env.DSH_HOST_MODE,
      deviceType: process.env.DSH_HOST_DEVICE || '2in1',
    })
      .then(async ({ report, stop }) => {
        const redacted = { ...report, entryUrl: report.entryUrl ? '[redacted]' : undefined };
        process.stdout.write(JSON.stringify(redacted, null, 2) + '\n');
        await stop();
        fs.rmSync(root, { recursive: true, force: true });
      })
      .catch((error) => {
        process.stderr.write(String((error && error.stack) || error) + '\n');
        process.exitCode = 1;
      });
  } else {
    const root = args[0] || process.env.DSH_HOST_ROOT || process.cwd();
    const statusPath = path.join(root, 'node-status.json');
    startHost({ root, statusPath }).catch(() => {
      process.exitCode = 1;
    });
  }
}

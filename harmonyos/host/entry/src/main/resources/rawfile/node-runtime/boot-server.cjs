'use strict';

// DSH HarmonyOS host boot (P2): runs the pinned DSH runtime in-process through the
// public dsh-app-boot API. No CLI spawn and no native child process is used.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire, registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');
const { performance } = require('node:perf_hooks');
const { installIfNeeded } = require('./jitless/index.js');
const { runSelfCheck } = require('./jitless/selfcheck.js');
const { resolveHostWebPort } = require('./web-origin.cjs');
const { createBootTrace, registerHostReadiness } = require('./host-readiness.cjs');
const { resolveRuntime, commitRuntimeSelection, markRuntimeInstallFailed } = require('./runtime-installer.cjs');

const ADAPTED_DSH_VERSION = '0.1.5-rc.2';
const PROFILE_NAME = 'harmony';
const RUNTIME_SELECTION_PATTERN = /^dsh-(?:runtime|runtime-perf-v[0-9]+|tavern-runtime-(?:device|v[0-9]+(?:-[a-f0-9]{8,16})?))$/;
const PROFILE_ROOT_CONFIG = [
  '# dsh profile root — an empty entry list. The tree is composed as patches:',
  "# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any",
  '# host overlays. Edit cordis.patch.yml, not this file.',
  '[]',
  ''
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
  const metrics = { schema: 1, status: value.status, stage: value.stage,
    runtime: value.runtime, profile: value.profile, coldStartId: value.coldStartId, startedAt: value.startedAt, readyAt: value.readyAt,
    timing: value.timing, clientGraph: value.clientGraph, runtimeSource: value.runtimeSource, runtimeInstall: value.runtimeInstall };
  writeJsonAtomicSync(path.join(path.dirname(statusPath), 'boot-metrics.json'), metrics);
}

const LINK_DENIED_CODES = new Set(['EACCES', 'EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS']);

function absoluteLinkTarget(target, destination) {
  return path.isAbsolute(target) ? target : path.resolve(path.dirname(destination), target);
}

/**
 * OHOS rejects symlink(2). DSH's module fallback materialises package links, so replace
 * a rejected symlink with a recursive copy. The runtime tree itself stays immutable.
 */
function installNoSymlinkFallback() {
  const copyTarget = (target, destination) => {
    const absoluteTarget = absoluteLinkTarget(target, destination);
    fs.cpSync(absoluteTarget, destination, { recursive: true, force: false });
  };
  const originalSymlinkSync = fs.symlinkSync;
  fs.symlinkSync = function symlinkOrCopy(target, destination) {
    try {
      return originalSymlinkSync.apply(fs, arguments);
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
  fs.promises.symlink = async function symlinkOrCopy(target, destination) {
    try {
      return await originalSymlinkPromise.apply(fs.promises, arguments);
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
      fs.promises.cp(absoluteLinkTarget(target, destination), destination, { recursive: true, force: false })
        .then(() => callback(null), callback);
    });
  };
}

/**
 * OHOS also rejects hard links. Copy-on-publish preserves link()'s two load-bearing
 * properties: the source remains intact and an existing target is never overwritten.
 */
function installNoHardLinkFallback() {
  const originalLinkSync = fs.linkSync;
  fs.linkSync = function linkOrCopy(existingPath, newPath) {
    try {
      return originalLinkSync.apply(fs, arguments);
    } catch (error) {
      if (!LINK_DENIED_CODES.has(error && error.code)) throw error;
      fs.copyFileSync(existingPath, newPath, fs.constants.COPYFILE_EXCL);
      return undefined;
    }
  };
  const originalLinkPromise = fs.promises.link;
  fs.promises.link = async function linkOrCopy(existingPath, newPath) {
    try {
      return await originalLinkPromise.apply(fs.promises, arguments);
    } catch (error) {
      if (!LINK_DENIED_CODES.has(error && error.code)) throw error;
      return await fs.promises.copyFile(existingPath, newPath, fs.constants.COPYFILE_EXCL);
    }
  };
  const originalLink = fs.link;
  fs.link = function linkOrCopy(existingPath, newPath, callback) {
    originalLink.call(fs, existingPath, newPath, (error) => {
      if (!error) return callback(null);
      if (!LINK_DENIED_CODES.has(error && error.code)) return callback(error);
      fs.promises.copyFile(existingPath, newPath, fs.constants.COPYFILE_EXCL)
        .then(() => callback(null), callback);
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
  { id: 'directory-picker', disabled: true },
  {
    id: 'web-runtime',
    config: { openBrowser: false, printUrl: false, surfaceContext: true, trustedHosts: [] }
  }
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

function createHarmonyDesktopPatches(homeRoot) {
  return [
    { id: 'shell-env', disabled: true },
    { id: 'tool-bash', disabled: true },
    { id: 'tool-pwsh', disabled: true },
    { id: 'tool-jobs', disabled: true },
    {
      id: 'session-persistence-jsonl',
      config: { root: path.join(homeRoot, 'profile-data', 'tavern', 'sessions') }
    },
    {
      id: 'storage-json',
      config: { root: path.join(homeRoot, 'profile-data', 'tavern', 'storages') }
    },
    {
      id: 'agent-presets',
      config: { default: 'tavern', includeUserRoot: true, includeShippedRoot: true }
    },
    {
      id: 'dsh-tavern',
      inject: [
        'fs', 'llm', 'webServer', 'tools', 'skills',
        'agentDefaultModel', 'sandboxPolicy', 'agentPresets', 'settings', 'tokenMeter'
      ]
    }
  ];
}

function summarizeCompat(compat) {
  return {
    active: compat.active,
    webAssembly: compat.webAssembly,
    httpLazy: compat.httpLazy,
    fetch: compat.fetch,
    sealed: [...compat.sealed]
  };
}

function summarizeSelfCheck(check) {
  return {
    status: check.status,
    durationMs: check.durationMs,
    cases: check.cases.map(item => ({ name: item.name, ok: item.ok === true }))
  };
}

function cookieHeader(response) {
  const getter = response.headers && typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie() : [];
  const values = Array.isArray(getter) && getter.length > 0
    ? getter : String(response.headers && response.headers.get('set-cookie') || '').split(',\n');
  return values.filter(value => value !== '').map(value => value.split(';')[0]).join('; ');
}

async function verifyRemoteReady(origin, cookie, WebSocket) {
  return await new Promise((resolve, reject) => {
    const socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/remote.mux', {
      headers: { cookie, origin }, handshakeTimeout: 8000
    });
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) { socket.terminate(); reject(error); }
      else { socket.close(); resolve(true); }
    };
    const timer = setTimeout(() => finish(new Error('REMOTE_READY_TIMEOUT')), 8000);
    socket.on('error', () => finish(new Error('REMOTE_UPGRADE_FAILED')));
    socket.on('close', () => { if (!settled) finish(new Error('REMOTE_CLOSED_BEFORE_READY')); });
    socket.on('open', () => socket.send(JSON.stringify({
      type: 'open', streamId: 'host-readiness', endpoint: '$events', payload: { args: {} }
    })));
    socket.on('message', bytes => {
      try {
        const message = JSON.parse(String(bytes));
        if (message.type !== 'item' || message.streamId !== 'host-readiness'
            || message.value?.type !== 'ready' || typeof message.value?.host?.home !== 'string') {
          finish(new Error('REMOTE_READY_INVALID'));
        } else finish();
      } catch { finish(new Error('REMOTE_READY_INVALID')); }
    });
  });
}

async function verifyAuthenticatedEntry(entryUrl, bootstrapUrls = [], WebSocket) {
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
  for (const source of bootstrapUrls) {
    const url = new URL(source, origin);
    if (url.origin !== origin || !body.replaceAll('&amp;', '&').includes(source)) {
      throw new Error('BOOTSTRAP_NOT_IN_HTML');
    }
    const asset = await fetch(url, { headers: { cookie }, redirect: 'manual' });
    if (asset.status !== 200 || (await asset.text()).length === 0) throw new Error('BOOTSTRAP_ASSET_FAILED');
  }
  const remoteReady = WebSocket ? await verifyRemoteReady(origin, cookie, WebSocket) : false;
  const endpoint = 'session/list';
  const rpc = await fetch(origin + '/api/' + endpoint, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'host-readiness', method: endpoint, payload: { args: { _request: {} } } }),
    signal: AbortSignal.timeout(8000)
  });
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
    tokenLength: String(parsed.searchParams.get('token') || '').length
  };
}

async function importRuntimeModule(requireRuntime, name) {
  const entry = requireRuntime.resolve(name);
  return await import(pathToFileURL(entry).href);
}

/**
 * Resolve out-of-tree phone profile imports through the pinned installation.
 * Copying node_modules breaks Cordis singleton identity and upstream healing
 * rejects copied directories on the next launch. A scoped Node 24 sync hook
 * preserves canonical module URLs without pretending OS symlinks exist.
 */
function installProfileModuleResolution(profileRoot, installAnchor) {
  if (typeof registerHooks !== 'function') throw new Error('SYNC_MODULE_HOOKS_UNAVAILABLE');
  const profileUrl = pathToFileURL(path.resolve(profileRoot) + path.sep).href;
  const anchorUrl = pathToFileURL(installAnchor).href;
  return registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        const bare = !specifier.startsWith('.') && !specifier.startsWith('/')
          && !specifier.startsWith('#') && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(specifier);
        if (!bare || !String(context.parentURL || '').startsWith(profileUrl)
            || !['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'].includes(error && error.code)) throw error;
        return nextResolve(specifier, { ...context, parentURL: anchorUrl });
      }
    }
  });
}

// Fixed fault injection for the DEBUG-only native verification Want. Even a
// forged launch flag cannot select a normal home or an already-confirmed boot.
function isIsolatedStartupBlock(root, launch, decision) {
  return typeof root === 'string' && path.isAbsolute(root) && path.resolve(root) === root &&
    path.basename(path.dirname(root)) === 'reliability-verification-v1' &&
    /^host-[0-9]+$/.test(path.basename(root)) &&
    launch?.harmonyVerificationFault === 'block-startup-js' && decision?.candidate === true;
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
    stage: 'compat'
  };
  const launchPath = path.join(root, 'launch.json');
  const launch = fs.existsSync(launchPath) ? JSON.parse(fs.readFileSync(launchPath, 'utf8')) : {};
  const deviceType = resolveDeviceType(launch, configuration);
  report.deviceType = deviceType;
  report.coldStartId = typeof launch.coldStartId === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(launch.coldStartId) ? launch.coldStartId : '';
  report.timing = trace.stage('compat');
  const stage = name => {
    report.stage = name;
    report.timing = trace.stage(name);
    writeStatus(statusPath, report);
  };
  const settleFailure = (error) => {
    let port = 0;
    try { port = resolveHostWebPort(root); } catch {}
    const normalized = normalizeBootError(error, port);
    report.timing = trace.snapshot();
    report.status = 'failed';
    report.error = String((normalized && normalized.message) || normalized);
    const fixedCode=/^[A-Z][A-Z0-9_]{0,80}$/.test(report.error) ? report.error : 'HOST_STARTUP_FAILED';
    report.runtimeInstall={...report.runtimeInstall,phase:'failed',errorCode:fixedCode};
    writeStatus(statusPath, report);
    throw Object.assign(new Error(report.error), { stage: report.stage });
  };

  let profileHooks = null;
  let bootedContext = null;
  let stopReadiness = null;
  let runtimeDecision = null;
  let candidateCommitted = false;
  let startupTimer = null;
  let expired = false;
  let latestTiming = null;
  let startupComplete = false;
  const launchOffset = Number.isFinite(launch.preNodeElapsedMs) && launch.preNodeElapsedMs >= 0 ? launch.preNodeElapsedMs : 0;
  const elapsed = () => Math.round(launchOffset + performance.now()-bootStarted);
  const checkDeadline = () => { if(expired || elapsed()>180000 || fs.existsSync(path.join(root,'startup-timeout.json'))) throw Error('STARTUP_TIMEOUT'); };
  const confirmReady = timing => {
    latestTiming=timing;
    if(timing.frontendReady !== true) { report.timing=timing;writeStatus(statusPath,report);return; }
    if(!startupComplete) checkDeadline();
    if(report.authentication?.remoteReady !== true || report.authentication?.sessionListRpc !== true) return;
    if(runtimeDecision?.candidate && !candidateCommitted) {
      report.runtimeInstall={...report.runtimeInstall,...commitRuntimeSelection(root,runtimeDecision.payload,{bootId:timing.bootId,authenticated:true,frontendReady:true,businessReady:timing.businessReady === true})};
      candidateCommitted=true;
    }
    startupComplete=true;
    clearTimeout(startupTimer);
    report.timing={...timing,totalElapsedMs:elapsed()};
    writeStatus(statusPath,report);
  };
  try {
    startupTimer=setTimeout(async () => {
      expired=true;
      markRuntimeInstallFailed(root,Error('STARTUP_TIMEOUT'));
      report.status='failed';report.stage='startup-timeout';report.timing={...trace.snapshot(),frontendReady:false,totalElapsedMs:elapsed()};
      writeStatus(statusPath,report);
      try { if(stopReadiness) await stopReadiness();if(bootedContext) await bootedContext.fiber.dispose(); } catch {}
    },Math.max(1,180000-launchOffset));
    startupTimer.unref();
    installNoSymlinkFallback();
    installNoHardLinkFallback();

    const compat = installIfNeeded(line => process.stderr.write(line + '\n'));
    report.compat = summarizeCompat(compat);
    const selfCheck = await runSelfCheck(
      line => process.stderr.write(line + '\n'),
      { fetch: compat.fetchImpl, budgetMs: 8000, timeoutMs: 5000 }
    );
    report.networkSelfCheck = summarizeSelfCheck(selfCheck);
    if (selfCheck.status !== 'ok') throw new Error('NETWORK_SELF_CHECK_FAILED');

    stage('runtime-install');
    writeStatus(statusPath, report);
    runtimeDecision = await resolveRuntime({ root, launch, configuration, bootId:trace.snapshot().bootId, onProgress(progress) {
      checkDeadline();report.runtimeInstall={...report.runtimeInstall,...progress};writeStatus(statusPath,report);
    } });
    checkDeadline();
    const runtimeRoot = runtimeDecision.runtimeRoot;
    report.runtimeRoot = runtimeRoot;
    report.runtimeSource = runtimeDecision.source;
    report.runtimeInstall = runtimeDecision.installState || null;
    if (runtimeDecision.candidate) {
      report.runtimeCandidate = {
        runtimeDirectory: runtimeDecision.payload.runtimeDirectory,
        payloadSha256: runtimeDecision.payload.archive.sha256
      };
    }
    if (isIsolatedStartupBlock(root, launch, runtimeDecision)) {
      stage('verification-blocking-js');
      writeStatus(statusPath, report);
      // Deliberately block ONLY the candidate Node thread. ArkUI's independent
      // monotonic 180s supervisor must persist its marker and stop the isolate.
      // No timer/Promise in this thread may make the test pass on its behalf.
      while (true) { /* native node::Stop must interrupt V8 */ }
    }
    stage('runtime-manifest');
    writeStatus(statusPath, report);
    const manifest = JSON.parse(fs.readFileSync(path.join(runtimeRoot, 'runtime-manifest.json'), 'utf8'));
    if (manifest.dshVersion !== ADAPTED_DSH_VERSION) {
      throw new Error('MANIFEST_VERSION_MISMATCH:' + manifest.dshVersion);
    }

    const tavern = (configuration.mode || runtimeDecision.mode || (manifest.kind === 'harmony-tavern-candidate' ? 'tavern' : 'web')) === 'tavern';
    const desktopFull = tavern && deviceType === '2in1';
    if (tavern && (manifest.kind !== 'harmony-tavern-candidate' || manifest.profile?.name !== 'harmony-tavern'
        || manifest.profile?.dataProfile !== 'tavern-mobile' || manifest.profile?.mobileCapabilities !== 'harmonyos-basic')) {
      throw new Error('INVALID_TAVERN_RUNTIME_MANIFEST');
    }
    report.profile = desktopFull ? 'harmony-tavern-desktop' : (tavern ? 'harmony-tavern' : PROFILE_NAME);
    if (tavern) trace.requireBusinessReadiness();
    stage('dsh-tree');
    const dshManifest = path.join(runtimeRoot, 'node_modules/@deepseek-ai/dsh/package.json');
    const dshPackage = JSON.parse(fs.readFileSync(dshManifest, 'utf8'));
    if (dshPackage.version !== ADAPTED_DSH_VERSION) {
      throw new Error('DSH_TREE_VERSION_MISMATCH:' + dshPackage.version);
    }

    stage('home');
    const homeRoot = path.join(path.dirname(root), 'dsh-home-harmony-v2');
    report.homeRoot = homeRoot;
    fs.mkdirSync(homeRoot, { recursive: true });
    process.env.DSH_HOME = homeRoot;
    if (tavern) {
      process.env.DSH_TAVERN_RUNTIME_HOST = desktopFull ? 'harmonyos-desktop' : 'harmonyos';
      process.env.DSH_TAVERN_DATA_PROFILE = desktopFull ? 'tavern' : 'tavern-mobile';
      process.env.DSH_TAVERN_SERVER_SCRIPTS = '0';
      if (desktopFull) process.env.DSH_TAVERN_TEMPLATE_TRANSPORT = 'worker';
    }
    process.env.DSH_TELEMETRY_DISABLED = process.env.DSH_TELEMETRY_DISABLED || '1';

    stage('profile');
    writeStatus(statusPath, report);
    const requireRuntime = createRequire(dshManifest);
    const appBoot = await importRuntimeModule(requireRuntime, '@deepseek-ai/dsh-app-boot');
    const cmdline = await importRuntimeModule(requireRuntime, '@deepseek-ai/dsh-cmdline');
    const launchEnvironment = await importRuntimeModule(requireRuntime, '@deepseek-ai/dsh-launch-environment');
    const bundles = tavern ? ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-web-mobile', 'dsh-profile-tavern']
      : appBoot.PROFILE_TEMPLATES.web.bundles;
    const profileDir = path.join(homeRoot, 'profiles', desktopFull ? 'harmony-tavern-desktop' : (tavern ? 'harmony-tavern' : PROFILE_NAME));
    appBoot.initProfile(profileDir, bundles, 'startup');
    profileHooks = process.platform === 'openharmony' || configuration.moduleResolution === 'runtime-hook'
      ? installProfileModuleResolution(path.join(homeRoot, 'profiles'), dshManifest) : null;
    const profile = appBoot.loadProfileDirectory('dsh', profileDir, dshManifest);
    stage('profile-resolution');
    report.moduleResolution = profileHooks ? 'scoped-runtime-hook' : 'upstream-fallback';
    writeStatus(statusPath, report);
    if (!profileHooks) await appBoot.healProfilesModuleFallback({ installAnchor: dshManifest, profile });
    const rootConfig = path.join(profileDir, 'cordis.yml');
    fs.writeFileSync(rootConfig, PROFILE_ROOT_CONFIG);

    stage('plugins');
    writeStatus(statusPath, report);
    const homePatches = appBoot.loadOptionalPatches('dsh', path.join(homeRoot, 'cordis.patch.yml')) || [];
    const patches = [
      ...profile.layers.flatMap(layer => layer.patches),
      ...profile.patches,
      ...homePatches,
      ...PLATFORM_PATCHES.map(patch => structuredClone(patch)),
      { insert: [{ id: 'harmony-readiness', name: path.join(__dirname, 'host-readiness/index.mjs') }] },
      ...(desktopFull ? createHarmonyDesktopPatches(homeRoot)
        : (tavern ? appBoot.loadOverlayPatches('dsh', path.join(runtimeRoot, 'phone-restrictions.patch.yml')) : []))
    ];
    const requestExit = async exitCode => {
      clearTimeout(startupTimer);
      stage('stopping');
      report.exitCode = exitCode;
      writeStatus(statusPath, report);
      try {
        if (stopReadiness) { await stopReadiness(); stopReadiness = null; }
        if (bootedContext !== null) await bootedContext.fiber.dispose();
      } finally {
        if (profileHooks) { profileHooks.deregister(); profileHooks = null; }
        stage('stopped');
        report.status = 'stopped';
        writeStatus(statusPath, report);
      }
    };
    const environment = launchEnvironment.createLaunchEnvironmentSnapshot([{
      source: 'process', values: { DSH_HOME: homeRoot, DSH_TELEMETRY_DISABLED: '1' }
    }]);
    const context = await appBoot.boot(
      'dsh',
      rootConfig,
      structuredClone(patches),
      hostContext => {
        bootedContext = hostContext;
        hostContext.provide(launchEnvironment.DSH_LAUNCH_ENVIRONMENT_KEY, environment);
        cmdline.provideCmdline(hostContext, {
          args: ['--host', '127.0.0.1', '--port', String(resolveHostWebPort(root)), '--no-open'],
          exit: requestExit
        });
      }
    );
    bootedContext = context;
    const hostCapabilities = desktopFull
      ? { mode: 'harmonyos-desktop', deviceType: '2in1', javascript: true, ejs: true, mvu: true, userPlugins: true }
      : (tavern ? { mode: 'harmonyos-basic', deviceType, javascript: false, ejs: false, mvu: false, userPlugins: false } : null);
    stopReadiness = registerHostReadiness(context, trace, confirmReady, hostCapabilities);
    const port = context.webServer && context.webServer.port;
    if (!Number.isInteger(port) || port <= 0) throw new Error('WEB_SERVER_PORT_INVALID:' + String(port));
    if (process.platform === 'openharmony' && port !== resolveHostWebPort(root)) throw new Error('WEB_ORIGIN_PORT_CHANGED');
    const entryUrl = context.connection.authenticatedUrl('http://127.0.0.1:' + port);

    stage('client-graph');
    const graph = context.clientModules && context.clientModules.graph();
    report.clientGraph = {
      entries: graph && graph.entries ? graph.entries.length : 0,
      batches: graph && graph.batches ? graph.batches.length : 0
    };
    if (!report.clientGraph.entries || !report.clientGraph.batches
        || !graph.entries.some(entry => entry.id === '@deepseek-ai/dsh-client-connection')) {
      throw new Error('CLIENT_GRAPH_EMPTY');
    }
    const bootstrapUrls = graph.batches.filter(batch => batch.phase === 'bootstrap').map(batch => batch.url);
    if (!bootstrapUrls.length) throw new Error('CLIENT_BOOTSTRAP_MISSING');
    stage('authentication');
    writeStatus(statusPath, report);
    report.authentication = await verifyAuthenticatedEntry(entryUrl, bootstrapUrls, requireRuntime('ws'));
    checkDeadline();
    if(latestTiming?.frontendReady) confirmReady(latestTiming);
    report.entryUrl = entryUrl;
    report.entryOrigin = 'http://127.0.0.1:' + port;
    report.status = 'passed';
    stage('ready');
    report.readyAt = new Date().toISOString();
    writeStatus(statusPath, report);
    return Object.freeze({
      root,
      statusPath,
      url: entryUrl,
      close: requestExit
    });
  } catch (error) {
    clearTimeout(startupTimer);
    if (runtimeDecision?.candidate && !candidateCommitted) markRuntimeInstallFailed(root, error);
    try {
      if (stopReadiness) await stopReadiness();
      if (bootedContext) await bootedContext.fiber.dispose();
    } catch (cleanupError) {
      report.cleanupError = String(cleanupError && cleanupError.message || cleanupError);
    } finally {
      if (profileHooks) profileHooks.deregister();
    }
    settleFailure(error);
  }
}

if (process.argv[1] && process.argv[1].endsWith('boot-server.cjs') && process.argv[2] === '--self') {
  const root = process.env.DSH_HOST_ROOT || path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-host-'))), 'host');
  startHost({
    root,
    statusPath: path.join(root, 'node-status.json'),
    runtimeRoot: process.env.DSH_HOST_RUNTIME,
    mode: process.env.DSH_HOST_MODE
  }).then(host => {
    console.log('BOOT_PASSED ' + host.url.replace(/token=[^&]+/, 'token=<redacted>'));
    setTimeout(() => process.exit(0), 250);
  }).catch(error => {
    console.error('BOOT_FAILED stage=' + (error.stage || 'unknown') + ' ' + error.message);
    process.exit(1);
  });
}

module.exports = {
  startHost,
  resolveDeviceType,
  normalizeBootError,
  createHarmonyDesktopPatches,
  isIsolatedStartupBlock,
  verifyAuthenticatedEntry,
  verifyRemoteReady,
  installProfileModuleResolution,
  installNoHardLinkFallback,
  installNoSymlinkFallback,
  ADAPTED_DSH_VERSION,
  PROFILE_NAME
};

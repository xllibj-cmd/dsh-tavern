'use strict';

// DSH HarmonyOS host boot (P2): runs the pinned DSH runtime in-process through the
// public dsh-app-boot API. No CLI spawn and no native child process is used.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { installIfNeeded } = require('./jitless/index.js');
const { runSelfCheck } = require('./jitless/selfcheck.js');

const ADAPTED_DSH_VERSION = '0.1.5-rc.2';
const PROFILE_NAME = 'harmony';
const PROFILE_ROOT_CONFIG = [
  '# dsh profile root — an empty entry list. The tree is composed as patches:',
  "# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any",
  '# host overlays. Edit cordis.patch.yml, not this file.',
  '[]',
  ''
].join('\n');

function writeStatus(statusPath, value) {
  const file = statusPath || '/dev/null';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.tmp-' + process.pid;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(temporary, file);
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

// Rows that require a shell/PTY, an external opener, or a native desktop picker.
// The phone host reports these as unavailable instead of providing a fake service.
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

async function verifyAuthenticatedEntry(entryUrl) {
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
  return {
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

async function startHost(options) {
  const configuration = options && typeof options === 'object' ? options : {};
  const root = String(configuration.root || '');
  const statusPath = String(configuration.statusPath || '');
  if (!root || !path.isAbsolute(root)) throw new Error('INVALID_HOST_ROOT');
  const runtime = { node: process.version, platform: process.platform, arch: process.arch };
  const report = {
    runtime,
    root,
    schema: 1,
    startedAt: new Date().toISOString(),
    status: 'running',
    stage: 'compat'
  };
  const settleFailure = (error) => {
    report.status = 'failed';
    report.error = String((error && error.message) || error);
    writeStatus(statusPath, report);
    throw Object.assign(new Error(report.error), { stage: report.stage });
  };

  try {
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

    report.stage = 'runtime-manifest';
    const runtimeRoot = configuration.runtimeRoot && path.isAbsolute(String(configuration.runtimeRoot))
      ? path.normalize(String(configuration.runtimeRoot))
      : path.join(path.dirname(root), 'dsh-runtime');
    report.runtimeRoot = runtimeRoot;
    const manifest = JSON.parse(fs.readFileSync(path.join(runtimeRoot, 'runtime-manifest.json'), 'utf8'));
    if (manifest.dshVersion !== ADAPTED_DSH_VERSION) {
      throw new Error('MANIFEST_VERSION_MISMATCH:' + manifest.dshVersion);
    }

    report.stage = 'dsh-tree';
    const dshManifest = path.join(runtimeRoot, 'node_modules/@deepseek-ai/dsh/package.json');
    const dshPackage = JSON.parse(fs.readFileSync(dshManifest, 'utf8'));
    if (dshPackage.version !== ADAPTED_DSH_VERSION) {
      throw new Error('DSH_TREE_VERSION_MISMATCH:' + dshPackage.version);
    }

    report.stage = 'home';
    const homeRoot = path.join(path.dirname(root), 'dsh-home');
    fs.mkdirSync(homeRoot, { recursive: true });
    process.env.DSH_HOME = homeRoot;
    process.env.DSH_TELEMETRY_DISABLED = process.env.DSH_TELEMETRY_DISABLED || '1';

    report.stage = 'profile';
    const requireRuntime = createRequire(dshManifest);
    const appBoot = await importRuntimeModule(requireRuntime, '@deepseek-ai/dsh-app-boot');
    const cmdline = await importRuntimeModule(requireRuntime, '@deepseek-ai/dsh-cmdline');
    const launchEnvironment = await importRuntimeModule(requireRuntime, '@deepseek-ai/dsh-launch-environment');
    const bundles = appBoot.PROFILE_TEMPLATES.web.bundles;
    const profileDir = path.join(homeRoot, 'profiles', PROFILE_NAME);
    appBoot.initProfile(profileDir, bundles, 'startup');
    const profile = appBoot.loadProfileDirectory('dsh', profileDir, dshManifest);
    await appBoot.healProfilesModuleFallback({ installAnchor: dshManifest, profile });
    const rootConfig = path.join(profileDir, 'cordis.yml');
    fs.writeFileSync(rootConfig, PROFILE_ROOT_CONFIG);

    report.stage = 'plugins';
    const homePatches = appBoot.loadOptionalPatches('dsh', path.join(homeRoot, 'cordis.patch.yml')) || [];
    const patches = [
      ...profile.layers.flatMap(layer => layer.patches),
      ...profile.patches,
      ...homePatches,
      ...PLATFORM_PATCHES.map(patch => structuredClone(patch))
    ];
    let bootedContext = null;
    const requestExit = async exitCode => {
      report.stage = 'stopping';
      report.exitCode = exitCode;
      writeStatus(statusPath, report);
      try {
        if (bootedContext !== null) await bootedContext.fiber.dispose();
      } finally {
        report.stage = 'stopped';
        report.status = 'stopped';
        writeStatus(statusPath, report);
      }
    };
    const environment = appBoot.loadLayeredEnv('dsh');
    const context = await appBoot.boot(
      'dsh',
      rootConfig,
      structuredClone(patches),
      hostContext => {
        bootedContext = hostContext;
        hostContext.provide(launchEnvironment.DSH_LAUNCH_ENVIRONMENT_KEY, environment);
        cmdline.provideCmdline(hostContext, {
          args: ['--host', '127.0.0.1', '--port', '0', '--no-open'],
          exit: requestExit
        });
      }
    );
    bootedContext = context;
    const port = context.webServer && context.webServer.port;
    if (!Number.isInteger(port) || port <= 0) throw new Error('WEB_SERVER_PORT_INVALID:' + String(port));
    const entryUrl = context.connection.authenticatedUrl('http://127.0.0.1:' + port);

    report.stage = 'authentication';
    report.authentication = await verifyAuthenticatedEntry(entryUrl);
    report.entryUrl = entryUrl;
    report.entryOrigin = 'http://127.0.0.1:' + port;
    report.status = 'passed';
    report.stage = 'ready';
    report.readyAt = new Date().toISOString();
    writeStatus(statusPath, report);
    return Object.freeze({
      root,
      statusPath,
      url: entryUrl,
      close: requestExit
    });
  } catch (error) {
    settleFailure(error);
  }
}

if (process.argv[1] && process.argv[1].endsWith('boot-server.cjs') && process.argv[2] === '--self') {
  const root = process.env.DSH_HOST_ROOT || fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-host-'));
  startHost({
    root,
    statusPath: path.join(root, 'node-status.json'),
    runtimeRoot: process.env.DSH_HOST_RUNTIME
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
  verifyAuthenticatedEntry,
  installNoHardLinkFallback,
  installNoSymlinkFallback,
  ADAPTED_DSH_VERSION,
  PROFILE_NAME
};

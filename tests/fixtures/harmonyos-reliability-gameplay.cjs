'use strict';
// Real host/Playwright/Tavern/Session, synthetic model only. Model protocol,
// ordinary-card/static-worldbook scenario and RPC assertions are reused from
// harmonyos-basic-gameplay.cjs. Unlike that fixture, each boot is a fresh process
// and goes through launch.json + the real installation transaction (no runtimeRoot override).
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createGunzip, createGzip } = require('node:zlib');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { fork } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { pathToFileURL } = require('node:url');
const repo = path.resolve(__dirname, '../..');
const runtimeSource = '/private/tmp/dsh-harmony-runtime-v15';
const sidecars = path.join(repo, 'harmonyos/host/entry/src/main/resources/rawfile/node-runtime');
const rawPayload = path.join(repo, 'harmonyos/host/entry/src/main/resources/rawfile/runtime-payload');
const read = name => JSON.parse(fs.readFileSync(name, 'utf8'));
const write = (name, value) => fs.writeFileSync(name, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function coldStartPlan() {
  return [
    { name: 'baseline', budgetMs: 180000, browser: true },
    { name: 'upgrade', budgetMs: 180000, browser: true },
    { name: 'unconfirmed', budgetMs: 180000, browser: false },
    { name: 'fallback', budgetMs: 60000, browser: true },
    { name: 'blocked-again', budgetMs: 60000, browser: true }
  ];
}
module.exports = { coldStartPlan };

async function hashFile(filename) {
  const hash = createHash('sha256'); let bytes = 0;
  for await (const chunk of fs.createReadStream(filename)) { hash.update(chunk); bytes += chunk.length; }
  return { sha256: hash.digest('hex'), bytes };
}
async function recompressPayload(source, trusted, destination, sequence, level) {
  const actual = await hashFile(source);
  assert.equal(actual.sha256, trusted.archive.sha256, 'TRUSTED_PAYLOAD_HASH_MISMATCH');
  assert.equal(actual.bytes, trusted.archive.bytes, 'TRUSTED_PAYLOAD_BYTES_MISMATCH');
  fs.mkdirSync(destination, { recursive: true });
  const archive = path.join(destination, 'runtime-payload.tar.gz');
  const before = createHash('sha256');
  await pipeline(fs.createReadStream(source), createGunzip(), new Transform({
    transform(chunk, encoding, done) { before.update(chunk); done(null, chunk); }
  }), createGzip({ level }), fs.createWriteStream(archive, { flags: 'wx', mode: 0o600 }));
  const after = createHash('sha256');
  for await (const chunk of fs.createReadStream(archive).pipe(createGunzip())) after.update(chunk);
  assert.equal(after.digest('hex'), before.digest('hex'), 'RECOMPRESSED_TAR_CHANGED');
  const compressed = await hashFile(archive);
  assert.notEqual(compressed.sha256, trusted.archive.sha256, 'RECOMPRESSED_HASH_UNCHANGED');
  const manifest = { ...trusted, runtimeSequence: sequence,
    runtimeDirectory: `dsh-tavern-runtime-v${sequence}-${compressed.sha256.slice(0, 8)}`,
    archive: { ...trusted.archive, name: 'runtime-payload.tar.gz', ...compressed } };
  const manifestPath = path.join(destination, 'runtime-payload.json');
  write(manifestPath, manifest);
  return { archive, manifestPath, manifest };
}
module.exports.recompressPayload = recompressPayload;

// Synthetic provider and ordinary gameplay steps mirror harmonyos-basic-gameplay.cjs.
// The adapter imports from THIS boot's selected runtime, preserving module identity.
function prepareSyntheticModel(parent, activeRuntime, phase) {
  const modelPath = path.join(parent, `fixed-model-${phase}.mjs`);
  const evidence = path.join(parent, `model-${phase}.jsonl`);
  const adapterURL = pathToFileURL(path.join(activeRuntime, 'node_modules/@deepseek-ai/dsh-llm/lib/index.js')).href;
  fs.writeFileSync(modelPath, `
import { LlmAdapter } from ${JSON.stringify(adapterURL)};
import { appendFile } from 'node:fs/promises';
export const inject = ['llm'];
export function apply(ctx) {
  class Model extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: 'Synthetic phone protocol test', context: { contextWindow: 64000 } }; }
    async *stream(input) {
      const request = JSON.stringify({ system: input.system, messages: input.messages });
      await appendFile(${JSON.stringify(evidence)}, JSON.stringify({ worldbook: request.includes('城门日落后关闭'), user: request.includes('城门关了吗') }) + '\\n');
      const text = '城门已经关闭。你决定留在酒馆，等待天明。';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      for (const part of ['城门已经关闭。', '你决定留在酒馆，等待天明。']) {
        await new Promise(resolve => setTimeout(resolve, part.startsWith('城门') ? 150 : 700));
        input.signal?.throwIfAborted();
        yield { type: 'text-delta', index: 0, text: part };
      }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['harmony-test'], new Model());
}
`);
  const home = path.join(parent, 'dsh-home-harmony-v2');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'cordis.patch.yml'), `- id: agent-default-model\n  config:\n    provider: harmony-test\n    model: fixed\n- insert:\n    - id: harmony-test-model\n      name: ${JSON.stringify(modelPath)}\n`);
  return evidence;
}
async function rpc(page, method, args) {
  return await page.evaluate(async ({ method, args }) => {
    const response = await fetch('/api/dsh-tavern/' + method, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args || {}) });
    const result = await response.json();
    if (!response.ok || !result.ok) throw Error('SYNTHETIC_BUSINESS_RPC_FAILED:' + method);
    return result;
  }, { method, args });
}
async function dismissOnboarding(page) {
  // React may paint the first-run modal AFTER DOMContentLoaded/readiness.
  // Wait for that specific UI condition instead of clicking through its mask.
  const button = page.getByRole('button', { name: /^(继续|Continue|稍后配置|Configure later)$/ }).first();
  for (let round = 0; round < 5; round++) {
    const visible = await button.waitFor({ state: 'visible', timeout: round === 0 ? 1500 : 500 }).then(() => true, () => false);
    if (!visible) return;
    // A first-run modal may disappear between the visibility probe and click
    // (the profile bootstrap also updates onboarding state). Do not wait 12s
    // for a button which has already been successfully dismissed.
    try { await button.click({ timeout: 1000 }); }
    catch (error) { if (!await button.isVisible()) return; throw error; }
  }
}
async function createSavedGameplay(page, evidence) {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await dismissOnboarding(page);
  const picker = page.getByRole('button', { name: /选择人物卡.*新开游玩/ });
  if (await picker.isVisible().catch(() => false)) await picker.click();
  else await page.getByTitle('新建对话（跟随当前模式）').click();
  // The picker row is not necessarily a button. Its exact text is rendered
  // after the sidebar's same-name group, so select the final matching node.
  await page.getByText('鸿蒙普通卡验收', { exact: true }).last().click();
  await page.getByRole('button', { name: '开始新游戏', exact: true }).click();
  const composer = page.getByRole('textbox', { name: /发消息|Message/ });
  await composer.waitFor();
  await composer.fill('<% run() %> 城门关了吗？');
  await composer.press('Enter');
  await page.getByText('城门已经关闭。', { exact: true }).first().waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: '重新生成正文', exact: true }).first().waitFor({ timeout: 20000 });
  await pause(1000);
  assert.ok(fs.readFileSync(evidence, 'utf8').trim().split('\n').map(line => JSON.parse(line)).some(row => row.worldbook && row.user), 'STATIC_WORLDBOOK_NOT_IN_MODEL_INPUT');
  const sessions = (await rpc(page, 'listSessions')).sessions;
  const saved = [];
  for (const row of sessions) {
    const session = await rpc(page, 'getSession', { sessionId: row.sessionId });
    assert.ok(JSON.stringify(session).includes('城门已经关闭'), 'SYNTHETIC_REPLY_NOT_SAVED');
    assert.equal(typeof session.view.chatId, 'string');
    assert.notEqual(session.view.chatId, '');
    saved.push({ sessionId: row.sessionId, chatId: session.view.chatId });
  }
  return saved;
}
async function verifySavedGameplay(page, saved) {
  const cards = (await rpc(page, 'listCards')).cards;
  const books = (await rpc(page, 'listWorldBooks')).standalone;
  assert.equal(cards.length, 1, 'CARD_NOT_PRESERVED');
  assert.equal(books.length, 1, 'STATIC_WORLDBOOK_NOT_PRESERVED');
  assert.equal(cards[0].path, saved.cardPath, 'CARD_IDENTITY_CHANGED');
  assert.equal(books[0].path, saved.bookPath, 'WORLDBOOK_IDENTITY_CHANGED');
  const sessions = (await rpc(page, 'listSessions')).sessions;
  assert.equal(sessions.length, saved.sessions.length, 'SESSION_COUNT_CHANGED');
  for (const before of saved.sessions) {
    const after = await rpc(page, 'getSession', { sessionId: before.sessionId });
    assert.equal(after.view.chatId, before.chatId, 'NATIVE_CHAT_ID_CHANGED');
    assert.ok(JSON.stringify(after).includes('城门已经关闭'), 'SAVED_REPLY_LOST');
  }
}
async function runColdWorker(config) {
  const { parent, step, offered, expectedRuntime, expectedPrevious } = config;
  assert.ok(parent.startsWith('/private/tmp/harmony-reliability-gameplay-'), 'ISOLATED_PARENT_REQUIRED');
  const root = path.join(parent, 'host-' + step.name);
  fs.mkdirSync(root);
  write(path.join(root, 'launch.json'), { runtimePayload: offered.archive, runtimePayloadManifest: offered.manifestPath, preNodeElapsedMs: 0 });
  const evidence = prepareSyntheticModel(parent, path.join(parent, expectedRuntime), step.name);
  const statePath = path.join(parent, 'dsh-runtime-install-state.json');
  const before = fs.existsSync(statePath) ? read(statePath) : null;
  const started = performance.now();
  const { startHost } = require(path.join(sidecars, 'boot-server.cjs'));
  let host, browser, page;
  let stage = 'host-start';
  const browserErrors = [];
  try {
    host = await startHost({ root, statusPath: path.join(root, 'node-status.json'), moduleResolution: 'runtime-hook' });
    const metricsPath = path.join(root, 'boot-metrics.json');
    const status = read(path.join(root, 'node-status.json'));
    assert.equal(path.basename(status.runtimeRoot), expectedRuntime, 'WRONG_SELECTED_RUNTIME');
    assert.equal(status.authentication?.remoteReady, true);
    assert.equal(status.authentication?.sessionListRpc, true);
    if (!step.browser) {
      const state = read(statePath);
      assert.equal(state.phase, 'booting');
      assert.equal(state.current.runtimeDirectory, expectedPrevious);
      assert.equal(state.candidate.runtimeDirectory, offered.manifest.runtimeDirectory);
      assert.notEqual(read(metricsPath).timing?.frontendReady, true);
      // Deliberately exit the process without host.close or a frontend receipt.
      return { name: step.name, status: 'passed', pid: process.pid, elapsedMs: Math.round(performance.now() - started), phase: state.phase, current: state.current.runtimeDirectory, candidate: state.candidate.runtimeDirectory, attempts: state.attempts, noBusinessReceipt: true };
    }
    stage = 'browser-readiness';
    const { chromium } = require(config.playwrightModule);
    browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
    page = await browser.newPage({ viewport: { width: 412, height: 915 } });
    page.setDefaultTimeout(12000);
    page.on('pageerror', () => browserErrors.push('PAGE_ERROR'));
    // No external model/network is part of this test; prevent accidental egress.
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      return ['127.0.0.1', 'localhost'].includes(url.hostname) || ['data:', 'about:', 'blob:'].includes(url.protocol) ? route.continue() : route.abort();
    });
    await page.goto(host.url, { waitUntil: 'domcontentloaded' });
    await dismissOnboarding(page);
    const readyDeadline = performance.now() + 20000;
    while (read(metricsPath).timing?.frontendReady !== true) {
      if (performance.now() >= readyDeadline) throw Error('BROWSER_BUSINESS_READINESS_TIMEOUT');
      await pause(100);
    }
    const readyMs = Math.round(performance.now() - started);
    const state = read(statePath);
    assert.equal(state.current.runtimeDirectory, expectedRuntime, 'CANDIDATE_NOT_CONFIRMED');
    if (expectedPrevious) assert.equal(state.previous?.runtimeDirectory, expectedPrevious, 'PREVIOUS_NOT_PINNED');
    if (['baseline', 'upgrade'].includes(step.name)) {
      assert.equal(state.phase, 'confirmed');
      assert.equal(state.candidate, null);
    } else {
      assert.ok(state.blocked.includes(offered.manifest.archive.sha256), 'FAILED_PAYLOAD_NOT_BLOCKED');
      assert.equal(state.attempts, before.attempts, 'FAILED_PAYLOAD_RETRIED');
      assert.equal(status.runtimeSource, 'confirmed');
      assert.ok(Number.isFinite(status.runtimeInstall?.verifyMs), 'COLD_VERIFICATION_MISSING');
    }
    const savedPath = path.join(parent, 'saved-business.json');
    stage = 'saved-business';
    let saved;
    if (step.name === 'baseline') {
      const card = (await rpc(page, 'importCard', { payload: { kind: 'text', name: 'ordinary.json', text: JSON.stringify({ name: '鸿蒙普通卡验收', first_mes: '你来到城门口的酒馆。', description: '一位普通旅人。', extensions: {} }) } })).card;
      const book = (await rpc(page, 'importWorldBook', { payload: { name: 'static.json', kind: 'text', text: JSON.stringify({ name: '城门规则', entries: { 0: { uid: 0, content: '城门日落后关闭，天明才开。', key: ['城门'], constant: true, disable: false } } }) } })).worldBook;
      await rpc(page, 'bindWorldBook', { cardPath: card.path, source: { kind: 'standalone', path: book.path } });
      saved = { cardPath: card.path, bookPath: book.path, sessions: [] };
    } else {
      saved = read(savedPath);
      await verifySavedGameplay(page, saved);
    }
    if (step.name === 'baseline') {
      stage = 'synthetic-gameplay';
      const count = saved.sessions.length;
      saved.sessions = await createSavedGameplay(page, evidence);
      assert.equal(saved.sessions.length, count + 1, 'SESSION_NOT_CREATED');
      write(savedPath, saved);
    }
    assert.equal(browserErrors.length, 0, 'BROWSER_ERRORS');
    return { name: step.name, status: 'passed', pid: process.pid, readyMs, elapsedMs: Math.round(performance.now() - started), phase: state.phase,
      current: state.current.runtimeDirectory, previous: state.previous?.runtimeDirectory || null,
      attempts: state.attempts, verifyMs: status.runtimeInstall?.verifyMs,
      business: { cards: 1, staticWorldbooks: 1, savedSessions: saved.sessions.length, nativeChatIdsPreserved: true, syntheticReply: step.name === 'baseline', worldbookReachedModel: step.name === 'baseline' } };
  } catch (error) {
    if (page) {
      await page.screenshot({ path: path.join(parent, 'failure-' + step.name + '.png') }).catch(() => {});
      process.stderr.write('SYNTHETIC_UI_BUTTONS ' + JSON.stringify(await page.getByRole('button').allTextContents().catch(() => [])) + '\n');
    }
    process.stderr.write('SYNTHETIC_FAILURE ' + String(error.message || '').slice(0, 1600)
      .replace(/https?:\/\/[^\s"']+/g, '<url>')
      .replace(/(?:token|secret|password|authorization|cookie)[=:]\s*[^\s,;]+/gi, '<redacted>') + '\n');
    // Never copy authenticated URLs, cookies, model inputs or arbitrary logs into reports.
    throw Object.assign(Error(/^[A-Z][A-Z0-9_]{0,100}$/.test(error.message || '') ? error.message : 'REAL_HOST_GAMEPLAY_FAILED'), { stage, assertion: error.code === 'ERR_ASSERTION', causeName: error.name });
  } finally {
    if (step.browser) {
      if (page) await page.goto('about:blank').catch(() => {});
      if (browser) await browser.close();
      if (host) await host.close(0);
    }
  }
}

function runColdProcess(config) {
  return new Promise((resolve, reject) => {
    const osHome = path.join(config.parent, 'isolated-os-home');
    fs.mkdirSync(osHome, { recursive: true });
    const child = fork(__filename, ['--cold-worker'], { cwd: repo, detached: true,
      // Match the native embedder's loader prerequisite, not the developer's
      // NODE_OPTIONS/preload hooks. Without this, core client metadata silently
      // falls back to out-of-tree require resolution and the graph is incomplete.
      execArgv: ['--expose-internals'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      // Do not inherit provider credentials, proxy settings, NODE_OPTIONS or the real HOME.
      env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: osHome, TMPDIR: '/private/tmp', LANG: 'en_US.UTF-8', TZ: 'Asia/Shanghai', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' } });
    let result, timedOut = false, stdoutBytes = 0, stderrBytes = 0;
    child.stdout.on('data', chunk => { stdoutBytes += chunk.length; });
    child.stderr.on('data', chunk => {
      stderrBytes += chunk.length;
      // Debug only the credential-free isolated worker, never persist raw logs.
      if (process.env.HARMONY_GAMEPLAY_DIAGNOSTICS === '1' && stderrBytes <= 8192) {
        const text = String(chunk).replace(/https?:\/\/[^\s"']+/g, '<url>')
          .replace(/(?:token|secret|password|authorization|cookie)[=:]\s*[^\s,;]+/gi, '<redacted>');
        process.stderr.write('HARMONY_COLD_DIAGNOSTIC ' + text);
      }
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }, config.step.budgetMs);
    child.on('message', message => { result = message; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      const details = { name: config.step.name, pid: child.pid, exitCode: code, signal, stdoutBytes, stderrBytes, ...(result || {}) };
      if (timedOut || code !== 0 || result?.status !== 'passed') {
        details.status = 'failed';
        details.errorCode = timedOut ? 'COLD_PHASE_DEADLINE_EXCEEDED' : result?.errorCode || 'COLD_WORKER_FAILED';
        reject(Object.assign(Error(details.errorCode), { details }));
      } else resolve(details);
    });
    child.send(config);
  });
}
async function runReliabilityGameplay() {
  const parent = fs.mkdtempSync('/private/tmp/harmony-reliability-gameplay-');
  const reportPath = path.join(parent, 'report.json');
  const report = { schema: 1, status: 'running', parent, sourceRuntime: runtimeSource,
    startedAt: new Date().toISOString(), phases: [],
    boundaries: ['macOS real app-boot/Tavern/Chromium/native Session; synthetic model only',
      'upgrade payloads have identical tar/code; gzip transport identity differs',
      'no HarmonyOS device/native watchdog or production model validation',
      'two fallback cold boots, not the full five-run daily acceptance',
      'no extraction power-loss or deadline fault injection in this business suite'] };
  write(reportPath, report);
  console.log('HARMONY_RELIABILITY_REPORT ' + reportPath);
  try {
    let playwrightModule;
    for (const candidate of [process.env.HARMONY_PLAYWRIGHT_MODULE, 'playwright',
      path.join(require('node:os').homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')].filter(Boolean)) {
      try {
        const resolved = require.resolve(candidate);
        assert.equal(typeof require(resolved).chromium.launch, 'function');
        playwrightModule = resolved; break;
      } catch { /* A broken workspace tool dependency must not alter the runtime. */ }
    }
    assert.ok(playwrightModule, 'WORKING_PLAYWRIGHT_REQUIRED');
    report.browserDriver = playwrightModule;
    report.hostSourceRevision = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', timeout: 5000 }).trim();
    report.nodeVersion = process.version;
    report.workerNodeArguments = ['--expose-internals'];
    const original = read(path.join(rawPayload, 'runtime-payload.json'));
    report.payloadSourceRevision = original.sourceRevision;
    assert.equal(original.runtimeSequence, 15, 'EXPECTED_PAYLOAD15');
    const staged = read(path.join(runtimeSource, 'runtime-manifest.json'));
    assert.equal(staged.treeSha256, original.runtime.treeSha256, 'CLEAN_SOURCE_TREE_MISMATCH');
    await require(path.join(sidecars, 'runtime-integrity.cjs')).verifyRuntimeTree(runtimeSource, original.runtime);
    const baseDir = path.join(parent, 'payload15');
    fs.mkdirSync(baseDir);
    const baseArchive = path.join(baseDir, 'runtime-payload.tar.gz');
    fs.copyFileSync(path.join(rawPayload, original.archive.name), baseArchive, fs.constants.COPYFILE_EXCL);
    const hash = await hashFile(baseArchive);
    assert.equal(hash.sha256, original.archive.sha256, 'TRUSTED_PAYLOAD_HASH_MISMATCH');
    const baseManifest = path.join(baseDir, 'runtime-payload.json');
    write(baseManifest, original);
    const baseline = { archive: baseArchive, manifestPath: baseManifest, manifest: original };
    const upgrade = await recompressPayload(baseArchive, original, path.join(parent, 'payload16'), 16, 1);
    const candidate = await recompressPayload(baseArchive, original, path.join(parent, 'payload17'), 17, 6);
    assert.notEqual(upgrade.manifest.archive.sha256, candidate.manifest.archive.sha256);
    report.payloads = [baseline, upgrade, candidate].map(value => ({ runtimeDirectory: value.manifest.runtimeDirectory, archiveSha256: value.manifest.archive.sha256, treeSha256: value.manifest.runtime.treeSha256 }));
    write(reportPath, report);
    for (const step of coldStartPlan()) {
      const offered = step.name === 'baseline' ? baseline : step.name === 'upgrade' ? upgrade : candidate;
      const expectedRuntime = step.name === 'baseline' ? baseline.manifest.runtimeDirectory : step.name === 'unconfirmed' ? candidate.manifest.runtimeDirectory : upgrade.manifest.runtimeDirectory;
      const expectedPrevious = step.name === 'unconfirmed' ? upgrade.manifest.runtimeDirectory : step.name === 'baseline' ? null : baseline.manifest.runtimeDirectory;
      console.log('HARMONY_RELIABILITY_PHASE ' + step.name);
      const result = await runColdProcess({ parent, step, offered, expectedRuntime, expectedPrevious, playwrightModule });
      assert.ok(!report.phases.some(previous => previous.pid === result.pid), 'SAME_PROCESS_RESTART');
      report.phases.push(result);
      write(reportPath, report);
      console.log('HARMONY_RELIABILITY_PHASE_RESULT ' + JSON.stringify(result));
    }
    report.status = 'passed';
    report.finishedAt = new Date().toISOString();
    write(reportPath, report);
    return report;
  } catch (error) {
    report.status = 'failed';
    report.errorCode = /^[A-Z][A-Z0-9_]{0,100}$/.test(error.message || '') ? error.message : 'RELIABILITY_GAMEPLAY_FAILED';
    if (error.details) report.phases.push(error.details);
    report.finishedAt = new Date().toISOString();
    write(reportPath, report);
    throw Object.assign(Error(report.errorCode + '; report=' + reportPath), { reportPath });
  }
}
module.exports.runReliabilityGameplay = runReliabilityGameplay;

if (require.main === module) {
  if (process.argv[2] === '--cold-worker') {
    process.once('message', async config => {
      try {
        const result = await runColdWorker(config);
        process.send(result, () => process.exit(0));
      } catch (error) {
        process.send({ status: 'failed', errorCode: error.message, stage: error.stage, assertion: error.assertion, causeName: error.causeName }, () => process.exit(1));
      }
    });
  } else {
    runReliabilityGameplay().then(result => { console.log('HARMONY_RELIABILITY_GAMEPLAY_PASSED ' + result.parent); }, error => { console.error(error.message); process.exitCode = 1; });
  }
}

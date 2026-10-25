// Real pinned app-boot + Tavern + browser + native Session; only the model adapter is synthetic.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const repo = process.cwd();
const runtime = path.resolve(process.env.HARMONY_TAVERN_RUNTIME || 'output/harmonyos-toolchain/dsh-tavern-runtime-v5');
const requireRuntime = createRequire(path.join(runtime, 'node_modules/@deepseek-ai/dsh/package.json'));
const { startHost } = require(path.join(repo, 'harmonyos/host/entry/src/main/resources/rawfile/node-runtime/boot-server.cjs'));
const { chromium } = require('playwright');
const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'harmony-gameplay-'));
const home = path.join(parent, 'dsh-home-harmony-v2');
fs.mkdirSync(home, { recursive: true });
const modelPath = path.join(parent, 'fixed-model.mjs');
fs.writeFileSync(modelPath, `
import { LlmAdapter } from ${JSON.stringify(pathToFileURL(requireRuntime.resolve('@deepseek-ai/dsh-llm')).href)};
import { appendFile } from 'node:fs/promises';
export const inject = ['llm'];
let syntheticSessions;
export function inspectSyntheticSurface(sessionId, prose) {
  const session = syntheticSessions?.get(sessionId);
  if (!session) return { live: false };
  const events = session.snapshotEvents();
  const contains = event => JSON.stringify((event?.type === 'user/message' ? event.data : event?.data?.message) ?? null).includes(prose);
  const nodeSeqs = session.surface.nodes;
  return { live: true, eventCount: events.length, surfaceCount: nodeSeqs.length,
    logHasProse: events.some(event => contains(event)),
    surfaceHasProse: nodeSeqs.some(seq => contains(session.eventAt(seq))) };
}
export function apply(ctx) {
  if (${process.env.HARMONY_DIALOGUE_BACKUP_E2E === '1'}) syntheticSessions = ctx.get('sessions');
  if (${process.env.HARMONY_DIALOGUE_BACKUP_E2E === '1'}) ctx.on('session/event', (_session, event) => {
    if (['agent-preset/selected', 'request/header'].includes(event.type)) {
      console.log('SYNTHETIC_NATIVE_EVENT ' + JSON.stringify({ type: event.type }));
    }
  });
  class Model extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: 'Synthetic phone protocol test', context: { contextWindow: 64000 } }; }
    async *stream(input) {
      const request = JSON.stringify({ system: input.system, messages: input.messages });
      // Whitelist metadata only; never log prompt text, arbitrary purpose values, or keys.
      const purpose = input.purpose === undefined ? 'unspecified' : ['session-title', 'compaction', 'agent'].includes(input.purpose) ? input.purpose : 'other';
      const metadata = ${process.env.HARMONY_DIALOGUE_BACKUP_E2E === '1'} ? { purpose } : {};
      if (${process.env.HARMONY_DIALOGUE_BACKUP_E2E === '1'}) console.log('SYNTHETIC_MODEL_METADATA ' + JSON.stringify(metadata));
      await appendFile(${JSON.stringify(path.join(parent, 'model-evidence.jsonl'))}, JSON.stringify({ worldbook: request.includes('城门日落后关闭'), user: request.includes('城门关了吗'), ...metadata }) + '\\n');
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
fs.writeFileSync(path.join(home, 'cordis.patch.yml'), `- id: agent-default-model\n  config:\n    provider: harmony-test\n    model: fixed\n- insert:\n    - id: harmony-test-model\n      name: ${JSON.stringify(modelPath)}\n`);
let browser, host, page;
const errors = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function launch(index) {
  const root = path.join(parent, 'run-' + index);
  host = await startHost({ root, statusPath: path.join(root, 'node-status.json'), runtimeRoot: runtime, mode: 'tavern', moduleResolution: 'runtime-hook' });
  await page.goto(host.url, { waitUntil: 'domcontentloaded' });
  for (const label of ['继续', 'Continue', '稍后配置', 'Configure later']) {
    const button = page.getByRole('button', { name: label, exact: true });
    if (await button.count()) await button.first().click();
  }
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (JSON.parse(fs.readFileSync(path.join(root, 'boot-metrics.json'))).timing.frontendReady) {
      for (const label of ['继续', 'Continue', '稍后配置', 'Configure later']) {
        const button = page.getByRole('button', {name:label,exact:true});
        if (await button.count()) await button.first().click();
      }
      return;
    }
    await pause(100);
  }
  throw Error('Browser business readiness timed out');
}
async function rpc(method, args) {
  return await page.evaluate(async ({ method, args }) => {
    const response = await fetch('/api/dsh-tavern/' + method, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args || {}) });
    const result = await response.json();
    if (!result.ok) throw Error(result.error);
    return result;
  }, { method, args });
}
(async () => {
  try {
    browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
    page = await browser.newPage({ viewport: { width: 412, height: 915 } });
    page.setDefaultTimeout(12000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('response', async response => {
      if (!new URL(response.url()).pathname.startsWith('/api/dsh-tavern/')) return;
      try { const result = await response.json(); if (result.ok === false) errors.push(new URL(response.url()).pathname + ': ' + result.error); } catch {}
    });
    await launch(0);
    const card = (await rpc('importCard', { payload: { kind: 'text', name: 'ordinary.json', text: JSON.stringify({ name: '鸿蒙普通卡验收', first_mes: '你来到城门口的酒馆。', description: '一位普通旅人。', extensions: {} }) } })).card;
    const book = (await rpc('importWorldBook', { payload: { name: 'static.json', kind: 'text', text: JSON.stringify({ name: '城门规则', entries: { 0: { uid: 0, content: '城门日落后关闭，天明才开。', key: ['城门'], constant: true, disable: false } } }) } })).worldBook;
    await rpc('bindWorldBook', { cardPath: card.path, source: { kind: 'standalone', path: book.path } });
    await page.reload({ waitUntil: 'domcontentloaded' });
    const picker = page.getByRole('button', { name: /选择人物卡.*新开游玩/ });
    if (await picker.isVisible().catch(() => false)) await picker.click();
    else await page.getByTitle('新建对话（跟随当前模式）').click();
    await page.getByText('鸿蒙普通卡验收', { exact: true }).first().click();
    await page.getByRole('button', { name: '开始新游戏', exact: true }).click();
    const composer = page.getByRole('textbox', { name: /发消息|Message/ });
    await composer.waitFor();
    await composer.fill('<% run() %> 城门关了吗？');
    await composer.press('Enter');
    await page.getByText('城门已经关闭。', { exact: true }).first().waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: '重新生成正文', exact: true }).first().waitFor({ timeout: 20000 });
    await pause(1000);
    const sessions = (await rpc('listSessions')).sessions;
    assert.equal(sessions.length, 1);
    const sessionId = sessions[0].sessionId;
    const before = await rpc('getSession', { sessionId });
    assert.ok(fs.readFileSync(path.join(parent, 'model-evidence.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).some(row => row.worldbook && row.user));
    const extra = process.env.HARMONY_DIALOGUE_BACKUP_E2E === '1'
      ? await require('./harmonyos-dialogue-backup-e2e.cjs').beforeRestart({ page, rpc, parent, sessionId, before, card, book, repo, modelPath })
      : null;
    await page.goto('about:blank');
    await host.close(0); host = null;
    await launch(1);
    assert.equal((await rpc('listCards')).cards.length, extra?.cardCount ?? 1);
    assert.equal((await rpc('listWorldBooks')).standalone.length, extra?.worldBookCount ?? 1);
    const after = await rpc('getSession', { sessionId });
    assert.ok(JSON.stringify(after).includes('城门已经关闭'));
    assert.equal(typeof before.view.chatId, 'string');
    assert.notEqual(before.view.chatId, '');
    assert.equal(after.view.chatId, before.view.chatId);
    await extra?.afterRestart();
    assert.equal(errors.length, 0, errors.join('\n'));
    console.log('HARMONY_BASIC_NATIVE_GAMEPLAY_PASSED');
  } catch (error) {
    if (page) {
      console.log('BROWSER_BUTTONS '+JSON.stringify(await page.getByRole('button').allTextContents().catch(()=>[])));
      console.log('BUSINESS_ERRORS '+JSON.stringify(errors));
      try { console.log('LIST_WORLDBOOKS '+JSON.stringify(await rpc('listWorldBooks'))); } catch (error) { console.log('LIST_WORLDBOOKS_ERROR '+error.message); }
      await page.screenshot({path:path.join(repo,'output/harmonyos-toolchain/basic-gameplay-failure.png')}).catch(()=>{});
    }
    throw error;
  } finally {
    if (page && host) await page.goto('about:blank').catch(() => {});
    if (browser) await browser.close();
    if (host) await host.close(0);
    fs.rmSync(parent, { recursive: true, force: true });
  }
  process.exit(0);
})().catch(error => { console.error(error.stack); process.exit(1); });

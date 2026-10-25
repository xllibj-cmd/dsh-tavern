// Opt-in extension of the real basic host/browser fixture. No production hooks,
// picker integration, credentials, or pre-existing profile are used here.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

function modelEvidence(parent) {
  const text = fs.readFileSync(path.join(parent, 'model-evidence.jsonl'), 'utf8');
  // The baseline fixture writes escaped line separators; also accept ordinary
  // JSONL so the evidence counter is independent of that transport detail.
  return text.split(/\\n|\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}
function modelCount(parent) { return modelEvidence(parent).length; }
function completed(result, label) {
  assert.equal(result.command?.status, 'completed', label + ': ' + JSON.stringify(result.command));
  assert.ok(result.command.resultId, label + ' must have a stable result identity');
}
async function download(page, ticket) {
  const response = await page.evaluate(async ticket => {
    const result = await fetch('/api/dsh-tavern/mobile-save/download/' + ticket, { credentials: 'same-origin' });
    return { status: result.status, contentType: result.headers.get('content-type'), bytes: Array.from(new Uint8Array(await result.arrayBuffer())) };
  }, ticket);
  assert.equal(response.status, 200, 'authenticated binary download');
  assert.match(response.contentType, /application\/octet-stream/);
  assert.ok(response.bytes.length > 0);
  return Buffer.from(response.bytes);
}
async function upload(page, ticket, bytes) {
  const response = await page.evaluate(async ({ ticket, bytes }) => {
    const result = await fetch('/api/dsh-tavern/mobile-save/upload/' + ticket, {
      method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/octet-stream' }, body: Uint8Array.from(bytes)
    });
    return { status: result.status, result: await result.json() };
  }, { ticket, bytes: Array.from(bytes) });
  assert.equal(response.status, 200, 'authenticated binary upload');
  assert.equal(response.result.ok, true, JSON.stringify(response.result));
}

async function beforeRestart({ page, rpc, parent, sessionId, before, card, book, repo, modelPath }) {
  assert.equal(process.env.HARMONY_DIALOGUE_BACKUP_E2E, '1');
  assert.ok(process.execArgv.includes('--expose-internals'), 'real host fixture requires Node --expose-internals');
  const baseline = modelEvidence(parent);
  // Native first-prompt title generation is a separate, legitimate model call.
  // Do not confuse it with replay of the player's foreground request.
  assert.deepEqual(baseline.map(row => row.purpose).sort(), ['session-title', 'unspecified']);
  assert.ok(baseline.some(row => row.purpose === 'unspecified' && row.worldbook && row.user));
  console.log('DIALOGUE_BACKUP_E2E_BASELINE ' + JSON.stringify({ title: 1, foreground: 1 }));
  const originalChatId = before.view.chatId;
  const oldReferences = [originalChatId, sessionId, card.path, book.path].join(' | ');
  const prose = '城门已经关闭。正文保留旧身份引用：' + oldReferences;
  async function edit(requestId) {
    const editor = await rpc('getBodyEdit', { sessionId });
    assert.ok(editor.dialogueTarget, 'editor must expose a versioned dialogue target');
    const envelope = { sessionId, requestId, kind: 'saveBodyEdit', target: editor.dialogueTarget,
      payload: { token: editor.edit.token, texts: [prose] } };
    const beforeEdit = modelCount(parent);
    const result = await rpc('submitDialogueCommand', envelope);
    completed(result, 'body edit');
    assert.equal(modelCount(parent) - beforeEdit, 0, 'body edit must not request a model');
    const beforeDuplicate = modelCount(parent);
    const duplicate = await rpc('submitDialogueCommand', envelope);
    completed(duplicate, 'duplicate body edit');
    assert.equal(duplicate.command.resultId, result.command.resultId);
    assert.equal(modelCount(parent) - beforeDuplicate, 0, 'identical body edit duplicate must add zero model requests');
    return result;
  }
  await edit('basic-e2e-edit-1');
  assert.equal(modelCount(parent), baseline.length, 'body edit and duplicate must not call a model');
  console.log('DIALOGUE_BACKUP_E2E_EDIT_PASSED modelDelta=0 duplicateDelta=0');

  const current = await rpc('getSession', { sessionId });
  assert.ok(current.view.dialogueTarget, 'session view must expose a versioned dialogue target');
  const regen = { sessionId, requestId: 'basic-e2e-regen-1', kind: 'regenBody', target: current.view.dialogueTarget, payload: { guidance: '' } };
  const beforeRegen = modelCount(parent);
  const regenerated = await rpc('submitDialogueCommand', regen);
  completed(regenerated, 'live native regeneration');
  assert.equal(modelCount(parent) - beforeRegen, 1, 'active regen must execute exactly one real synthetic model request');
  assert.equal(modelEvidence(parent).at(-1).purpose, 'unspecified', 'regen increment must be a foreground request');
  const afterRegen = modelCount(parent);
  const duplicateRegen = await rpc('submitDialogueCommand', regen);
  completed(duplicateRegen, 'duplicate regeneration');
  assert.equal(duplicateRegen.command.resultId, regenerated.command.resultId);
  assert.equal(modelCount(parent) - afterRegen, 0, 'duplicate regen must only query its original receipt');
  console.log('DIALOGUE_BACKUP_E2E_REGEN_PASSED modelDelta=1 duplicateDelta=0');

  // Regeneration intentionally replaced the edited body. Put literal old IDs
  // back into prose so import remapping cannot accidentally rewrite story text.
  await edit('basic-e2e-edit-2');
  assert.equal(modelCount(parent), afterRegen);
  const capabilities = await import(pathToFileURL(path.join(repo, 'tavern-plugin/lib/domain/mobile-capabilities.js')).href);
  const { readMobileGameSave } = await import(pathToFileURL(path.join(repo, 'tavern-plugin/lib/domain/mobile-game-save.js')).href);
  const { version: tavernVersion } = JSON.parse(fs.readFileSync(path.join(repo, 'tavern-plugin/package.json'), 'utf8'));
  function checkArchive(bytes, expectedChatId) {
    const archive = readMobileGameSave(bytes, { capabilities: capabilities.createMobileCapabilities('harmonyos-basic'), tavernVersion });
    assert.equal(archive.chat.id, expectedChatId);
    const selected = archive.session.events.find(event => event.type === 'agent-preset/selected');
    assert.ok(selected, 'real pinned preset selection must survive export/import');
    assert.deepEqual(selected.data, { agentPreset: 'tavern' });
    assert.equal(archive.chat.messages.at(-1).text, prose, 'literal original IDs in prose must never be remapped');
    assert.ok(JSON.stringify(archive.chat.openingWorldbookSnapshot?.document).includes('城门日落后关闭'), 'static worldbook must survive the archive');
    return archive;
  }
  const prepared = await rpc('prepareMobileSaveExport', { sessionId });
  const bytes = await download(page, prepared.transfer.ticket);
  checkArchive(bytes, originalChatId);
  const ticket = (await rpc('createMobileSaveUpload')).ticket;
  await upload(page, ticket, bytes);
  const preview = (await rpc('inspectMobileSaveImport', { ticket })).preview;
  assert.equal(preview.duplicate, false);
  const request = { requestId: 'basic-e2e-import-1', ticket, digest: preview.digest };
  const imported = (await rpc('commitMobileSaveImport', request)).imported;
  assert.equal(imported.phase, 'completed', JSON.stringify(imported));
  assert.notEqual(imported.chatId, originalChatId);
  assert.notEqual(imported.sessionId, sessionId);
  assert.notEqual(imported.cardPath, card.path);
  const repeated = (await rpc('commitMobileSaveImport', request)).imported;
  assert.equal(repeated.phase, 'completed');
  assert.equal(repeated.chatId, imported.chatId);
  assert.equal(repeated.sessionId, imported.sessionId);
  assert.equal(modelCount(parent), afterRegen, 'export/import/repeated import must not request a model');

  async function verifyBoth() {
    const sessions = (await rpc('listSessions')).sessions;
    assert.equal(sessions.length, 2);
    assert.equal(new Set(sessions.map(row => row.sessionId)).size, 2);
    assert.ok(sessions.some(row => row.sessionId === sessionId));
    assert.ok(sessions.some(row => row.sessionId === imported.sessionId));
    const cards = (await rpc('listCards')).cards;
    assert.equal(cards.length, 2);
    assert.ok(cards.some(row => row.path === card.path));
    assert.ok(cards.some(row => row.path === imported.cardPath));
    assert.equal((await rpc('listWorldBooks')).standalone.length, 2);
    // Cold getSession metadata is not a native open: ordinary Markdown need
    // not be duplicated in replyProjections. Exercise the real sidebar selector.
    for (const [label, id, cardPath, chatId] of [
      ['original', sessionId, card.path, originalChatId],
      ['copy', imported.sessionId, imported.cardPath, imported.chatId]
    ]) {
      const beforeOpen = modelCount(parent);
      // Native keeps the wide subtree mounted during its collapse transition.
      // The toggle's label reflects actual state; subtree visibility does not.
      const openSidebar = page.getByRole('button', { name: '打开侧边栏', exact: true });
      if (await openSidebar.isVisible()) await openSidebar.click();
      await page.getByRole('button', { name: '收起侧边栏', exact: true }).waitFor({ state: 'visible' });
      const toggle = page.getByTitle(cardPath, { exact: true });
      await toggle.waitFor({ state: 'visible' });
      if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
      const group = toggle.locator('..');
      const row = group.locator('.dsh-tavern-side-row-main');
      await row.waitFor({ state: 'visible' });
      assert.equal(await row.count(), 1, 'one synthetic game per card group');
      await row.click();
      await group.locator('.dsh-tavern-side-row.active').waitFor({ state: 'visible' });
      const close = page.getByRole('button', { name: '收起侧边栏', exact: true });
      if (await close.isVisible()) await close.click();
      const selectedExport = await rpc('prepareMobileSaveExport', { sessionId: id });
      checkArchive(await download(page, selectedExport.transfer.ticket), chatId);
      const exactProse = page.getByText(prose, { exact: true });
      try {
        await exactProse.filter({ visible: true }).first().waitFor({ state: 'visible' });
      } catch (error) {
        await page.screenshot({ path: '/private/tmp/dialogue-backup-ui-' + label + '.png' });
        console.log('DIALOGUE_BACKUP_UI_FAILURE ' + JSON.stringify({ label,
          exactCount: await exactProse.count(), visibleCount: await exactProse.filter({ visible: true }).count(),
          modelDelta: modelCount(parent) - beforeOpen }));
        throw error;
      }
      await page.screenshot({ path: '/private/tmp/dialogue-backup-ui-' + label + '.png' });
      const opened = await rpc('getSession', { sessionId: id });
      assert.equal(opened.view.chatId, chatId);
      const editor = await rpc('getBodyEdit', { sessionId: id });
      assert.ok(editor.edit.parts.some(part => part.kind === 'text' && part.text === prose), label + ' editor must retain exact original prose');
      const { inspectSyntheticSurface } = await import(pathToFileURL(modelPath).href);
      const native = inspectSyntheticSurface(id, prose);
      assert.equal(native.live, true, label + ' must be opened through native control');
      assert.equal(native.surfaceHasProse, true, label + ' live native surface must retain original prose');
      assert.equal(modelCount(parent) - beforeOpen, 0, 'UI selection/edit inspection must not call a model');
      console.log('DIALOGUE_BACKUP_UI_OPEN_PASSED ' + JSON.stringify({ label, visibleProse: true, editorProse: true, nativeSurfaceProse: true, modelDelta: 0 }));
    }
    const copyExport = await rpc('prepareMobileSaveExport', { sessionId: imported.sessionId });
    checkArchive(await download(page, copyExport.transfer.ticket), imported.chatId);
    assert.equal(modelCount(parent), afterRegen, 'opening either game or re-exporting must not replay a model');
  }
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('textbox', { name: /发消息|Message/ }).waitFor();
  await verifyBoth();
  console.log('DIALOGUE_BACKUP_E2E_IMPORT_PASSED modelDelta=0');
  return { cardCount: 2, worldBookCount: 2, async afterRestart() {
    await verifyBoth();
    assert.equal(modelCount(parent), afterRegen, 'restart must not replay generation');
    console.log('HARMONY_DIALOGUE_BACKUP_E2E_PASSED modelRequests=' + modelCount(parent) + ' sessions=2 cards=2 worldbooks=2');
  } };
}
module.exports = { beforeRestart };

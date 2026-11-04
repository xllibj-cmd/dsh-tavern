async function mobileCardManagementView(call) {
  return await call("getMobileCardManagement", {});
}

async function organizeMobileCards(input, call, submit, reviewedView) {
  const recovered = await submit.recover?.({ owner: "resources", kind: "resource.cardOrganize", payload: { operation: input } });
  if (recovered) return recovered.result;
  const view = reviewedView || await mobileCardManagementView(call);
  const record = await submit({
    owner: "resources",
    kind: "resource.cardOrganize",
    target: { version: view.version },
    payload: {
      operation: input,
      expectedOrganizationDigest: view.organizationDigest,
      expectedLibraryDigest: view.libraryDigest
    }
  });
  return record.result;
}

async function renameMobileCard(cardPath, name, call, submit, reviewedVersion) {
  const recovered = await submit.recover?.({ owner: "resources", kind: "resource.cardRename", payload: { path: cardPath, name } });
  if (recovered) return recovered.result;
  const version = reviewedVersion || await call("getMobileCardVersion", { path: cardPath });
  const record = await submit({
    owner: "resources",
    kind: "resource.cardRename",
    target: { version: version.version },
    payload: { path: cardPath, expectedDigest: version.digest, name }
  });
  return record.result;
}

async function deleteMobileCards(cards, askConfirm, call, submit) {
  const selected = [];
  const seen = new Set();
  for (const card of cards) {
    if (!card?.path || seen.has(card.path)) continue;
    seen.add(card.path);
    selected.push(card);
  }
  if (!selected.length) return { results: [], chatIds: [], sessionIds: [] };
  const results = [], chatIds = [], sessionIds = [];
  function completed(card, record, chats = []) {
    results.push({ path: card.path, name: card.name, ok: true, result: record.result });
    for (const id of record.result?.chatsRemoved || []) {
      chatIds.push(id);
      const chat = chats.find(item => item.chatId === id);
      if (chat?.sessionId) sessionIds.push(chat.sessionId);
    }
  }
  function failed(card, error) {
    const errorCode = String(error?.errorCode || error?.code || "MOBILE_RESOURCE_PENDING");
    results.push({ path: card.path, name: card.name, ok: false, errorCode, error: String(error?.message || error) });
  }
  let remaining = selected;
  try {
    const recovered = await submit.recover?.({ owner: "resources", kind: "resource.cardDelete", payload: { paths: selected.map(card => card.path) } });
    if (recovered) {
      const card = selected.find(card => card.path === recovered.result.path);
      completed({ ...card, name: recovered.clientContext?.cardName || card.name }, recovered, recovered.clientContext?.chats || []);
      remaining = selected.filter(item => item.path !== card.path);
    }
  } catch (error) {
    selected.forEach(card => failed(card, error));
    return { results, chatIds, sessionIds };
  }
  if (!remaining.length) return { results, chatIds, sessionIds };
  const preview = await call("previewMobileCardDelete", { paths: remaining.map(card => card.path) });
  const reviewed = new Map((preview.cards || []).map(card => [card.path, card]));
  if (remaining.some(card => !reviewed.has(card.path))) throw new Error("人物卡删除预览不完整，请刷新后重试");
  remaining = remaining.map(card => ({ ...card, name: reviewed.get(card.path).name }));
  const historyLimit = preview.deleteChatsLimit || 200;
  const preserveOnly = remaining.some(card => {
    const detail = reviewed.get(card.path);
    return detail.deleteChatsAvailable === false || (detail.chatIds || []).length > (detail.deleteChatsLimit || historyLimit);
  });
  const limitNotice = preserveOnly ? "\n\n部分人物卡的游玩记录超过一起删除上限（每张 " + historyLimit + " 个）。本次只能删除人物卡并保留全部游玩记录；取消则不删除。" : "";
  const names = remaining.slice(0, 20).map(card => "• " + card.name + "（" + card.path + "）").join("\n");
  const confirmed = await askConfirm("删除所选的 " + remaining.length + " 张人物卡吗？\n\n" + names + limitNotice + "\n\n此操作不可撤销。");
  if (!confirmed) return results.length ? { results, chatIds, sessionIds } : null;
  const previewChats = remaining.flatMap(card => reviewed.get(card.path).chats || []);
  const chatNames = previewChats.slice(0, 20).map(chat => "• " + (chat.title || chat.cardName || chat.chatId)).join("\n");
  const deleteChats = !preserveOnly && previewChats.length
    ? await askConfirm("所选人物卡还有 " + previewChats.length + " 个游玩记录，要一起删除吗？\n\n" + chatNames + (previewChats.length > 20 ? "\n……共 " + previewChats.length + " 个" : "") + "\n\n删除后无法恢复。", { confirmText: "一起删除", cancelText: "保留游玩记录" })
    : false;
  let expectedVersion = preview.version;
  for (const card of remaining) {
    const detail = reviewed.get(card.path);
    try {
      const record = await submit({
        owner: "resources",
        clientContext: { chats: previewChats, cardName: card.name },
        kind: "resource.cardDelete",
        target: { version: expectedVersion },
        payload: {
          path: card.path,
          expectedDigest: detail.digest,
          deleteChats: deleteChats === true,
          chatIds: deleteChats === true ? detail.chatIds || [] : []
        }
      });
      expectedVersion = record.targetVersion;
      completed(card, record, previewChats);
    } catch (error) {
      failed(card, error);
      // Unknown transport outcome owns the outbox. Leave the rest selected;
      // do not let another card consume/clear the first card's receipt.
      if (!error?.code || error.code === "MOBILE_RESOURCE_PENDING") {
        remaining.slice(remaining.indexOf(card) + 1).forEach(item => failed(item, Object.assign(new Error("请先确认原删除请求"), { code: "MOBILE_RESOURCE_PENDING" })));
        break;
      }
    }
  }
  return { results, chatIds, sessionIds };
}

export { organizeMobileCards, renameMobileCard, deleteMobileCards };

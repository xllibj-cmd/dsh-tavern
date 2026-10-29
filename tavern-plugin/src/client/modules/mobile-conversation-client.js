// Each request owns a distinct key: another tab cannot overwrite its identity.
// Only keys in this namespace are read, never global settings or model credentials.
function createMobileConversationClient({ storage, call, createOutbox, id }) {
 const prefix = 'dsh-tavern.mobile-conversation.v1:';
 const kinds = new Set(['rename', 'archive', 'restore']);
 let active = false;
 function key(requestId) {
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(requestId)) throw new Error('无效的会话操作身份');
  return prefix + requestId;
 }
 function read(requestId) {
  const text = storage.getItem(key(requestId));
  if (text === null) return null;
  const record = JSON.parse(text);
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  const only = (value, fields) => object(value) && Object.keys(value).every(field => fields.includes(field));
  if (!only(record, ['requestId','sessionId','kind','target','payload']) || record.requestId !== requestId || !kinds.has(record.kind) ||
      typeof record.sessionId !== 'string' || !record.sessionId || record.sessionId.length > 160 ||
      !only(record.target, ['chatId','sessionId','version','title','archived']) || record.target.sessionId !== record.sessionId ||
      typeof record.target.chatId !== 'string' || !record.target.chatId || !Number.isSafeInteger(record.target.version) || record.target.version < 0 ||
      typeof record.target.title !== 'string' || typeof record.target.archived !== 'boolean' ||
      !only(record.payload, record.kind === 'rename' ? ['title'] : []) ||
      record.kind === 'rename' && (typeof record.payload.title !== 'string' || !record.payload.title.trim() || [...record.payload.title.trim()].length > 80)) {
   throw new Error('待确认会话操作记录损坏，请保留数据并检查诊断');
  }
  return record;
 }
 function pending() {
  const ids = [];
  for (let index = 0; index < storage.length; index++) {
   const name = storage.key(index);
   if (name?.startsWith(prefix)) ids.push(name.slice(prefix.length));
  }
  return ids.sort().map(read).filter(Boolean);
 }
 function request(envelope) {
  return { requestId: envelope.requestId, kind: envelope.kind, target: envelope.target,
   ...(envelope.kind === 'rename' ? { title: envelope.payload.title } : {}) };
 }
 function box(requestId) {
  return createOutbox({
   read: async () => read(requestId),
   write: async (value, expectedId) => {
    if (value) {
     const previous = read(requestId);
     if (previous && JSON.stringify(previous) !== JSON.stringify(value)) throw new Error('操作身份已占用');
     storage.setItem(key(requestId), JSON.stringify(value));
    } else {
     const previous = read(requestId);
     if (previous?.requestId === expectedId) storage.removeItem(key(requestId));
    }
   },
   id: () => requestId,
   send: (envelope, sessionId) => call('submitMobileConversationManagement', { sessionId, request: request(envelope) }),
   query: async (identity, sessionId) => {
    const result = await call('queryMobileConversationManagement', { sessionId, requestId: identity.requestId });
    if (!result || !Object.hasOwn(result, 'command')) throw new Error('会话操作核对响应不完整');
    return result.command === null ? null : result;
   }
  });
 }
 async function exclusive(work) {
  if (active) throw new Error('正在核对会话操作，请等待');
  active = true;
  try { return await work(); } finally { active = false; }
 }
 return {
  pending,
  prepare: async sessionId => {
   const result = await call('getMobileConversationManagement', { sessionId });
   if (!result?.target || result.target.sessionId !== sessionId) throw new Error('操作目标未确认，请刷新');
   return result.target;
  },
  submit: (sessionId, kind, title, target) => exclusive(async () => {
   if (pending().length) throw new Error('有待确认操作，请先核对原请求');
   if (!kinds.has(kind) || kind === 'rename' && (typeof title !== 'string' || !title.trim() || [...title.trim()].length > 80)) throw new Error('请输入1至80字的对话标题');
   const result = target ? { target: JSON.parse(JSON.stringify(target)) } : await call('getMobileConversationManagement', { sessionId });
   if (!result?.target || result.target.sessionId !== sessionId) throw new Error('操作目标未确认，请刷新');
   const requestId = id();
   if (read(requestId)) throw new Error('操作身份已占用');
   return box(requestId).submit({ sessionId, kind, target: result.target, payload: kind === 'rename' ? { title } : {} });
  }),
  recover: requestId => exclusive(() => box(requestId).recover()),
  // Explicit buttons only. Neither construction nor pending()/recover() resends.
  retry: requestId => exclusive(() => box(requestId).resubmitOriginal()),
  cancel: requestId => exclusive(async () => {
   const record = read(requestId);
   if (!record) return null;
   const result = await call('cancelMobileConversationManagement', { sessionId: record.sessionId, request: request(record) });
   if (result?.command?.requestId !== requestId) throw new Error('会话操作回执不匹配');
   // Clear only through the durable receipt query. A lost cancellation reply
   // retains the key; a late original request meets the server's failed receipt.
   return box(requestId).recover();
  })
 };
}
async function reconcileMobileConversation(result, { current, clear, notify }) {
 if (result?.command?.status !== 'completed') return;
 try {
  // Read live selection, not the sidebar render that started a request.
  if (result.target?.archived && current() === result.target.sessionId) await clear();
 } finally { notify(); }
}
export { createMobileConversationClient, reconcileMobileConversation };

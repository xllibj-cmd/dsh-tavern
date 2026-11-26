// Phone-only conversation library. Plain titles and reversible metadata actions;
// it never calls desktop rename/delete/archive-session or generation APIs.
function createMobileConversationLibraryComponent(React, call, client) {
 const h = React.createElement;
 const labels = { rename: '重命名', archive: '归档', restore: '恢复' };
 const messages = {
  MOBILE_CONVERSATION_STALE: '标题或归档状态已变化。请核对原请求，或显式终止未提交请求后重新操作。',
  MOBILE_CONVERSATION_BUSY: '当前对话有操作未完成，请稍后核对。',
  MOBILE_CONVERSATION_PROJECTION_PENDING: '修改已提交，列表待同步；核对只补同步，不重复修改。'
 };
 return function MobileConversationLibrary(props) {
  const [rows, setRows] = React.useState([]), [archived, setArchived] = React.useState(false);
  const [filter, setFilter] = React.useState(''), [pending, setPending] = React.useState([]);
  const [busy, setBusy] = React.useState(false), [error, setError] = React.useState(''), [notice, setNotice] = React.useState('');
  const [editor, setEditor] = React.useState(null);
  const mounted = React.useRef(false), loading = React.useRef(0), acting = React.useRef(false);
  const currentProps = React.useRef(props); currentProps.current = props;
  function errorText(error) { return messages[error?.code] || messages[error?.message] || String(error?.message || error); }
  function refreshPending() { if (mounted.current) setPending(client.pending()); }
  async function refresh() {
   const epoch = ++loading.current;
   const result = await call('listSessions', { includeArchived: true });
   if (!Array.isArray(result?.sessions)) throw new Error('对话列表响应不完整，请刷新');
   if (mounted.current && epoch === loading.current) setRows(result.sessions.filter(row =>
    (!row.mode || row.mode === 'story' || row.mode === 'script') && (!row.requestMode || row.requestMode === 'dsh')));
  }
  React.useEffect(() => {
   mounted.current = true;
   function update() {
    try { refreshPending(); } catch (err) { setError(errorText(err)); }
    void refresh().catch(err => { if (mounted.current) setError(errorText(err)); });
   }
   function changed(event) {
    const kinds = event.detail?.kinds;
    if (!Array.isArray(kinds) || kinds.includes('*') || kinds.includes('sessions')) update();
   }
   update(); window.addEventListener('dsh-tavern-data-changed', changed);
   return () => { mounted.current = false; loading.current++; window.removeEventListener('dsh-tavern-data-changed', changed); };
  }, []);
  async function act(work) {
   if (acting.current) return;
   acting.current = true; setBusy(true); setError(''); setNotice('');
   try { await work(); }
   catch (err) { if (mounted.current) setError(errorText(err)); }
   finally {
    if (mounted.current) {
     try { refreshPending(); } catch (err) { setError(errorText(err)); }
     setBusy(false);
    }
    acting.current = false;
   }
  }
  async function accept(result, clearEditor = false) {
   // Reconcile shared selection and lists even after the local panel closes.
   // Only local React updates are tied to the component lifetime.
   if (result?.command?.status === 'completed') await currentProps.current.onChanged?.(result);
   if (!mounted.current) return;
   if (result?.command?.status === 'completed') {
    if (clearEditor) setEditor(null); setNotice('操作已完成；正文、人物卡和世界书未删除。');
   } else if (result?.command?.status === 'failed') {
    setNotice('未提交请求已终止；迟到的原请求不会执行。');
   } else setNotice('操作待确认；请核对原请求，不会自动重发。');
   await refresh();
  }
  async function edit(row) {
   const target = await client.prepare(row.sessionId);
   if (mounted.current) setEditor({ sessionId: row.sessionId, target, title: target.title || row.cardName || '未命名对话' });
  }
  async function change(row, kind) {
   const target = await client.prepare(row.sessionId);
   if (!mounted.current || !await currentProps.current.confirm?.(kind === 'archive' ? '归档“' + (target.title || row.cardName || '未命名对话') + '”？\n归档后可从“已归档”恢复，不会删除正文、人物卡或世界书。' : '恢复这个已归档对话？\n不会自动发送模型消息。')) return;
   if (mounted.current) await accept(await client.submit(row.sessionId, kind, undefined, target));
  }
  const normalized = filter.normalize('NFC').toLocaleLowerCase();
  const visible = rows.filter(row => (row.mobileArchived === true) === archived && (row.title || row.cardName || '未命名对话').normalize('NFC').toLocaleLowerCase().includes(normalized));
  return h('section', { 'aria-label': '手机会话库', style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 } },
   h('div', { className: 'dsh-tavern-history-heading', style: { display: 'flex', gap: 8, padding: '6px 12px' } },
    h('button', { type: 'button', className: 'dsh-tavern-btn', 'aria-pressed': !archived, disabled: busy, onClick: () => setArchived(false) }, '当前对话'),
    h('button', { type: 'button', className: 'dsh-tavern-btn', 'aria-pressed': archived, disabled: busy, onClick: () => setArchived(true) }, '已归档'),
    h('button', { type: 'button', className: 'dsh-tavern-btn', disabled: busy, onClick: () => act(refresh) }, '刷新列表')),
   h('label', { style: { padding: '4px 12px' } }, '按对话标题筛选', h('input', { type: 'search', value: filter, maxLength: 80, onChange: event => setFilter(event.target.value), style: { width: '100%', boxSizing: 'border-box' } })),
   pending.length ? h('div', { role: 'region', 'aria-label': '待确认会话操作', style: { maxHeight: 180, overflow: 'auto', padding: '8px 12px' } },
    h('p', null, '有待确认操作；只核对原身份，不自动重发。'),
    pending.map(record => h('div', { key: record.requestId },
     h('span', null, labels[record.kind] + ' · ' + (record.payload.title || record.target.title || '未命名对话')),
     h('button', { type: 'button', disabled: busy, onClick: () => act(async () => accept(await client.recover(record.requestId))) }, '核对原请求'),
     h('button', { type: 'button', disabled: busy, onClick: () => act(async () => {
      if (await currentProps.current.confirm?.('先核对原请求；仅在服务端尚无记录时，手动重试完全相同的请求身份和参数？') && mounted.current) await accept(await client.retry(record.requestId));
     }) }, '手动重试原请求'),
     h('button', { type: 'button', disabled: busy, onClick: () => act(async () => {
      if (await currentProps.current.confirm?.('仅终止尚未登记的原请求，并记录持久失败身份。服务端已在处理时只核对最终结果，不强行中断；已提交的修改不会撤销，也不删除对话。继续？') && mounted.current) await accept(await client.cancel(record.requestId));
     }) }, '终止未提交请求')))) : null,
   editor ? h('form', { style: { padding: '8px 12px' }, onSubmit: event => { event.preventDefault(); void act(async () => accept(await client.submit(editor.sessionId, 'rename', editor.title, editor.target), true)); } },
    h('label', null, '新对话标题', h('input', { value: editor.title, disabled: busy, onChange: event => setEditor({ ...editor, title: event.target.value }) })),
    h('button', { type: 'submit', disabled: busy || pending.length > 0 }, '保存标题'),
    h('button', { type: 'button', disabled: busy || pending.length > 0, onClick: () => act(async () => {
     const target = await client.prepare(editor.sessionId);
     if (mounted.current && await currentProps.current.confirm?.('当前标题为“' + (target.title || '未命名对话') + '”。刷新操作目标并保留输入标题？之后仍需再次点击保存。')) setEditor({ ...editor, target });
    }) }, '刷新目标并保留标题'),
    h('button', { type: 'button', disabled: busy, onClick: () => setEditor(null) }, '取消编辑')) : null,
   notice ? h('p', { role: 'status', style: { padding: '4px 12px' } }, notice) : null,
   error ? h('p', { role: 'alert', style: { padding: '4px 12px', overflowWrap: 'anywhere' } }, error) : null,
   h('div', { className: 'dsh-tavern-side-list', 'aria-label': archived ? '已归档对话列表' : '当前对话列表' },
    visible.length ? visible.map(row => {
     const title = row.title || row.cardName || '未命名对话';
     return h('div', { key: row.sessionId, className: 'dsh-tavern-side-row', style: { flexWrap: 'wrap' } },
      h('button', { type: 'button', className: 'dsh-tavern-side-row-main', 'aria-label': (archived ? '已归档：' : '打开：') + title, disabled: busy || archived,
       onClick: () => act(() => currentProps.current.onOpen?.(row.sessionId)) }, title,
       row.mode === 'script' ? h('span', { className: 'dsh-tavern-side-row-meta' }, '剧本') : null),
      h('button', { type: 'button', 'aria-label': '重命名：' + title, disabled: busy || pending.length > 0, onClick: () => act(() => edit(row)) }, '重命名'),
      h('button', { type: 'button', 'aria-label': (archived ? '恢复：' : '归档：') + title, disabled: busy || pending.length > 0, onClick: () => act(() => change(row, archived ? 'restore' : 'archive')) }, archived ? '恢复' : '归档'));
    }) : h('p', { className: 'dsh-tavern-side-empty' }, '没有匹配的对话')));
 };
}

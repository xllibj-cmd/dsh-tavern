// Mobile writes use a durable identity. Transport errors never cause an automatic replay.
function createMobileSystemPromptsComponent(React, call, storage, confirm, navigate) {
 const h = React.createElement, key = 'dsh-tavern.mobile-system-prompts.v1';
 const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
 const getStore = () => storage === undefined ? globalThis.localStorage : storage;
 const activeNames = new Set(['story','candidate-story','story-compaction','posture-settlement']);
 function support(item) {
  // Prefer the server capability description; no capability is enabled by editing text.
  if (typeof item.mobileScope === 'string') return item.mobileScope;
  if (item.name === 'system-append') return '手机：附加指令，按开关从下次相关请求生效';
  return activeNames.has(item.name) ? '手机：从下次相关调用生效' : '手机：仅保存；对应能力尚未迁移，不会启用';
 }
 return function MobileSystemPromptSidebarTab() {
  const [state,set] = React.useState(() => {
   let pending=null, error='', drafts={};
   try {
    const raw=getStore().getItem(key);
    if(raw!==null){pending=JSON.parse(raw);if(!pending || !uuid.test(pending.request?.requestId) || !pending.drafts || typeof pending.drafts!=='object')throw Error('invalid');drafts=pending.drafts;}
   } catch(_){error='请求记录不可用或损坏，请保留数据；当前禁止提交。';pending={blocked:true};}
   return {view:null,drafts,pending,busy:false,error,notice:'',preview:null};
  });
  const lock=React.useRef(false), fileInput=React.useRef(null);
  const patch=value=>set(old=>Object.assign({},old,value));
  const errorText='操作未完成；草稿已保留。响应丢失请查询原请求，不会自动重发。';
  React.useEffect(()=>{let disposed=false;call('getMobileSystemPrompts',{}).then(result=>{if(!disposed)patch({view:result.view});},()=>{if(!disposed)patch({error:'读取失败，请重新打开页面。'});});return ()=>{disposed=true;};},[]);
  const draft=item=>Object.prototype.hasOwnProperty.call(state.drafts,item.name)?state.drafts[item.name]:String(item.text||'');
  async function run(work){if(lock.current)return;lock.current=true;patch({busy:true,error:'',notice:''});try{await work();}catch(_){patch({error:errorText});}finally{lock.current=false;patch({busy:false});}}
  function receive(result,pending){
   const op=result.operation;
   if(!op || op.requestId!==pending.request.requestId){patch({view:result.view||state.view,notice:'尚未找到原请求；保留身份和草稿，不会重发。'});return;}
   const complete=op.status==='completed', failed=op.status==='failed';
   if(!complete&&!failed){patch({view:result.view||state.view,notice:'操作待确认，请查询原请求。'});return;}
   // A failed local removal remains fail-closed; query remains available.
   getStore().removeItem(key);
   const drafts=Object.assign({},pending.drafts);
   if(complete){const r=pending.request;if(r.kind==='save'||r.kind==='resetOne')delete drafts[r.payload.name];if(r.kind==='resetAll'||r.kind==='import')Object.keys(drafts).forEach(k=>delete drafts[k]);}
   patch({pending:null,view:result.view||state.view,drafts,preview:complete?null:state.preview,
    error:failed?'操作被拒绝，请核对最新内容后再保存；草稿保留。'+(/^[A-Z_]+$/.test(op.errorCode||'')?'（'+op.errorCode+'）':''):'',notice:complete?'已确认保存，从下次相关调用生效；不会重新执行已有请求。':''});
  }
  async function submit(kind,payload){if(state.pending||!state.view)return;
   if(kind==='save'&&payload.text.length>100000){patch({error:'系统提示词不能超过 100000 字符；草稿已保留。'});return;}
   await run(async()=>{
   const pending={request:{requestId:crypto.randomUUID(),expectedVersion:state.view.version,kind,payload},drafts:state.drafts};
   getStore().setItem(key,JSON.stringify(pending));patch({pending});
   receive(await call('submitMobileSystemPrompts',{request:pending.request}),pending);
  });}
  async function query(){if(!state.pending?.request)return;await run(async()=>receive(await call('queryMobileSystemPrompts',{requestId:state.pending.request.requestId}),state.pending));}
  async function prepareImport(file){if(!file)return;await run(async()=>{
   if(file.size>1048576)throw Error('size');const text=await file.text();if(new TextEncoder().encode(text).length>1048576)throw Error('size');
   const doc=JSON.parse(text);if(doc.spec!=='dsh-tavern.system-prompts'||Number(doc.version)!==1||!doc.prompts||typeof doc.prompts!=='object'||Array.isArray(doc.prompts))throw Error('format');
   const changes=[];
   for(const item of state.view.prompts){const value=doc.prompts[item.name];if(value===undefined&&item.name==='system-append')continue;if(typeof value!=='string'||value.length>100000||(!value.trim()&&!['system-append','card-system'].includes(item.name)))throw Error('missing');if(value!==item.text)changes.push({name:item.name,label:item.label,before:item.text,after:value});}
   patch({preview:{payload:{text},changes},notice:'已校验，请查看差异后确认整套替换；附加开关不变。'});
  });}
  async function exportFile(){await run(async()=>{
   const result=await call('prepareMobileSystemPromptsExport',{});if(!uuid.test(result.transfer?.ticket||''))throw Error('ticket');
   navigate('/__harmony_host__/system-prompts-save/'+result.transfer.ticket);
   patch({notice:'已交给系统保存选择器；请在系统中确认保存或取消。'});
  });}
  const disabled=state.busy||!!state.pending||!state.view;
  const button=(label,fn,off=disabled)=>h('button',{type:'button',className:'dsh-tavern-btn',disabled:off,onClick:()=>void fn()},label);
  function row(item){const value=draft(item);return h('details',{key:item.name,className:'dsh-tavern-prompt-row dsh-tavern-system-prompt-row role-system'},
   h('summary',null,item.label),h('p',null,item.description),h('p',{role:'note'},support(item)),
   h('div',{className:'dsh-tavern-prompt-editor'},h('label',{className:'dsh-tavern-prompt-editor-field full'},'内容',h('textarea',{'aria-label':item.label,value,disabled:state.busy||!!state.pending,onChange:e=>patch({drafts:Object.assign({},state.drafts,{[item.name]:e.target.value})})}))),
   button('保存此项',()=>submit('save',{name:item.name,text:value}),disabled||value===String(item.text||'')||(!value.trim()&&!['system-append','card-system'].includes(item.name))),
   button('恢复默认',async()=>{if(await confirm('恢复“'+item.label+'”的默认内容？'))await submit('resetOne',{name:item.name});}),
   item.name==='system-append'?h('button',{type:'button',role:'switch','aria-label':'启用 system 附加指令','aria-checked':state.view.systemAppendEnabled===true,disabled,onClick:()=>void submit('setAppendEnabled',{enabled:!state.view.systemAppendEnabled})},state.view.systemAppendEnabled?'关闭附加指令':'开启附加指令'):null);}
  return h('div',{className:'dsh-tavern-presets'},h('h2',null,'系统提示词'),
   h('p',null,'全局唯一套件；保存只影响后续调用。未迁移能力仅保存，不会启用。导入与恢复默认不改变附加开关。'),
   button('导入 JSON',()=>fileInput.current?.click()),button('导出 JSON',exportFile),
   h('input',{ref:fileInput,type:'file',accept:'.json,application/json',style:{display:'none'},disabled,onChange:e=>{const file=e.target.files?.[0];e.target.value='';void prepareImport(file);}}),
   button('全部恢复默认',async()=>{if(await confirm('恢复全部系统提示词？未保存编辑将被清除，附加开关保持不变。'))await submit('resetAll',{});}),
   state.pending?h('div',{role:'status'},'存在待确认请求，请先查询；不会重新提交。',button('查询原请求',query,state.busy||!state.pending.request)):null,
   state.error?h('div',{role:'alert'},state.error):null,state.notice?h('div',{role:'status'},state.notice):null,
   state.preview?h('section',{'aria-label':'导入差异预览'},h('h3',null,'导入差异预览'),state.preview.changes.length?state.preview.changes.map(c=>h('details',{key:c.name},h('summary',null,c.label),h('pre',null,'当前：'+c.before),h('pre',null,'导入：'+c.after))):h('p',null,'提示词内容无变化'),
    button('确认整套替换',async()=>{if(await confirm('确认以预览内容替换整套提示词？附加开关不变。'))await submit('import',{payload:state.preview.payload});}),button('取消导入',()=>patch({preview:null}))):null,
   state.view?state.view.prompts.map(row):h('p',null,'正在读取…'));
 };
}
// One factory instance; the component owns state, not the global factory.
function MobileSystemPromptSidebarTab() {
 const askConfirm=useTavernConfirm();
 const component=React.useRef(null);
 if(!component.current)component.current=createMobileSystemPromptsComponent(React,rpc,undefined,askConfirm,path=>window.location.assign(path));
 return React.createElement(component.current);
}
		function SystemPromptSidebarTab() {
            if (typeof TAVERN_HARMONY_BASIC !== "undefined" && TAVERN_HARMONY_BASIC) return React.createElement(MobileSystemPromptSidebarTab);
            const askConfirm = useTavernConfirm();
			const h = React.createElement;
			const [state, setState] = React.useState({ loading: true, busy: false, prompts: [], systemAppendEnabled: false, drafts: {}, error: "", notice: "" });
			const importInput = React.useRef(null);
			function accept(result, notice, name) {
				const value = result && result.systemPrompts || {};
				setState(function (current) {
                        const drafts = name ? Object.assign({}, current.drafts) : {};
                        if (name) delete drafts[name];
                        return { loading: false, busy: false, prompts: Array.isArray(value.prompts) ? value.prompts : [], systemAppendEnabled: value.systemAppendEnabled === true, drafts: drafts, error: "", notice: notice || "" };
                    });
			}
			async function load() {
				try { accept(await rpc("getSystemPrompts"), ""); }
				catch (error) { setState(function (current) { return Object.assign({}, current, { loading: false, error: String(error && error.message || error) }); }); }
			}
			React.useEffect(function () { void load(); }, []);
			function draft(item) { return Object.prototype.hasOwnProperty.call(state.drafts, item.name) ? state.drafts[item.name] : String(item.text || ""); }
			function edit(name, value) { setState(function (current) { return Object.assign({}, current, { drafts: Object.assign({}, current.drafts, { [name]: value }), error: "", notice: "" }); }); }
			async function toggleSystemAppend(enabled) {
				setState(function (current) { return Object.assign({}, current, { busy: true, error: "", notice: "" }); });
				try {
					const result = await rpc("updateTavernSettings", { patch: { systemAppendEnabled: enabled } });
					setState(function (current) { return Object.assign({}, current, { busy: false, systemAppendEnabled: result.settings.systemAppendEnabled === true, notice: enabled ? "已开启，将从下一次请求开始生效。" : "已关闭，已保存的内容仍然保留。" }); });
				} catch (error) { setState(function (current) { return Object.assign({}, current, { busy: false, error: String(error && error.message || error) }); }); }
			}

			async function save(item) {
				setState(function (current) { return Object.assign({}, current, { busy: true, error: "", notice: "" }); });
				try { accept(await rpc("updateSystemPrompt", { name: item.name, text: draft(item) }), item.name === "system-append" && !state.systemAppendEnabled ? "内容已保存，开启开关后生效。" : "已保存，将从下一次相关调用开始生效。", item.name); }
				catch (error) { setState(function (current) { return Object.assign({}, current, { busy: false, error: String(error && error.message || error) }); }); }
			}
			async function restore(item) {
				if (!item.customized) { edit(item.name, String(item.text || "")); return; }
				if (!await askConfirm("恢复“" + item.label + "”的系统默认内容？")) return;
				setState(function (current) { return Object.assign({}, current, { busy: true, error: "", notice: "" }); });
				try { accept(await rpc("updateSystemPrompt", { name: item.name, text: null }), "已恢复该项默认内容。", item.name); }
				catch (error) { setState(function (current) { return Object.assign({}, current, { busy: false, error: String(error && error.message || error) }); }); }
			}
			async function restoreAll() {
				if (!await askConfirm("恢复全部系统提示词为当前版本默认内容？此操作会清除全部自定义修改。")) return;
				setState(function (current) { return Object.assign({}, current, { busy: true, error: "", notice: "" }); });
				try { accept(await rpc("resetSystemPrompts"), "全部系统提示词已恢复默认。"); }
				catch (error) { setState(function (current) { return Object.assign({}, current, { busy: false, error: String(error && error.message || error) }); }); }
			}
			async function importFile(file) {
				if (!file || !await askConfirm("导入将覆盖当前整套系统提示词，是否继续？")) return;
				setState(function (current) { return Object.assign({}, current, { busy: true, error: "", notice: "" }); });
				try { accept(await rpc("importSystemPrompts", { payload: await parseTextResourceFile(file) }), "整套系统提示词已导入，附加指令按开关状态生效。"); }
				catch (error) { setState(function (current) { return Object.assign({}, current, { busy: false, error: String(error && error.message || error) }); }); }
			}
			async function exportFile() {
				setState(function (current) { return Object.assign({}, current, { busy: true, error: "", notice: "" }); });
				try {
					const result = await rpc("exportSystemPrompts");
					const blob = new Blob([result.text], { type: "application/json" }); const url = URL.createObjectURL(blob); const link = document.createElement("a");
					link.href = url; link.download = result.name || "dsh-tavern-system-prompts.json"; document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
					setState(function (current) { return Object.assign({}, current, { busy: false, notice: "已导出当前整套系统提示词。" }); });
				} catch (error) { setState(function (current) { return Object.assign({}, current, { busy: false, error: String(error && error.message || error) }); }); }
			}
			function row(item) {
				const value = draft(item); const dirty = value !== String(item.text || "");
				return h("details", { key: item.name, className: "dsh-tavern-prompt-row dsh-tavern-system-prompt-row role-system" },
					h("summary", { className: "dsh-tavern-prompt-head" }, h("span", { className: "dsh-tavern-prompt-title" }, h("b", null, item.label), h("span", null, item.description)), item.name === "system-append" ? h("button", { type: "button", role: "switch", className: "dsh-tavern-prompt-state is-toggle " + (state.systemAppendEnabled ? "on" : "off"), disabled: state.busy, title: state.systemAppendEnabled ? "点击关闭附加指令" : "点击开启附加指令", "aria-label": "启用 system 附加指令", "aria-checked": state.systemAppendEnabled === true, onClick: function (event) { event.preventDefault(); event.stopPropagation(); void toggleSystemAppend(!state.systemAppendEnabled); } }) : h("span", { className: "dsh-tavern-prompt-state " + (item.customized ? "on" : "off") }, item.customized ? "已修改" : "默认")),
					h("div", { className: "dsh-tavern-prompt-editor" },
						h("label", { className: "dsh-tavern-prompt-editor-field full" }, "内容", h("textarea", { value: value, disabled: state.busy, onChange: function (event) { edit(item.name, event.target.value); }, "aria-label": item.label })),
						h("div", { className: "dsh-tavern-prompt-editor-actions" }, h("button", { className: "dsh-tavern-btn", disabled: state.busy || (!item.customized && !dirty), onClick: function () { void restore(item); } }, "恢复默认"), h("button", { className: "dsh-tavern-btn", disabled: state.busy || !dirty || (value.trim() === "" && item.name !== "system-append"), onClick: function () { void save(item); } }, "保存此项"))));
			}
			return h("div", { className: "dsh-tavern-presets" },
				h("div", { className: "dsh-tavern-status-head dsh-tavern-system-prompt-head" },
					h("div", { className: "dsh-tavern-status-title" }, "系统提示词"),
					h("div", { className: "dsh-tavern-question-sub" }, "DSH Tavern 当前使用的唯一一套内置提示词"),
					h("div", { className: "dsh-tavern-system-prompt-top-actions" }, h("button", { className: "dsh-tavern-btn", disabled: state.busy, onClick: function () { importInput.current && importInput.current.click(); } }, "导入 JSON"), h("button", { className: "dsh-tavern-btn", disabled: state.busy, onClick: function () { void exportFile(); } }, "导出 JSON"), h("input", { ref: importInput, type: "file", accept: ".json,application/json", style: { display: "none" }, onChange: function (event) { const file = event.target.files && event.target.files[0]; void importFile(file); event.target.value = ""; } }))),
				h("div", { className: "dsh-tavern-preset-detail dsh-tavern-system-prompt-body" },
					h("div", { className: "dsh-tavern-system-prompt-warning", role: "note" }, "修改系统提示词可能导致正文生成异常、人物卡指令冲突、后台任务失败或输出格式失效。不了解其作用时请保持默认；出现问题时请恢复默认。"),
					h("div", { className: "dsh-tavern-preset-detail-actions" }, h("button", { className: "dsh-tavern-btn danger", disabled: state.busy || !state.prompts.some(function (item) { return item.customized; }), onClick: function () { void restoreAll(); } }, "全部恢复默认")),
					state.notice ? h("div", { className: "dsh-tavern-system-prompt-status", role: "status" }, state.notice) : null,
					state.error ? h("div", { className: "dsh-tavern-dock-error", role: "alert" }, state.error) : null,
					state.loading ? h("div", { className: "dsh-tavern-status-empty" }, "正在读取系统提示词…") : state.prompts.map(row)));
		}

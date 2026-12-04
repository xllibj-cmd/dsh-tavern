		// ===== v27 手机资源编辑：共享提交层（本文件与 worldbook-library.js 共用） =====
		// dsh-tavern-mobile-resource-client-support: 每个 owner 一个持久 outbox，走
		// submitMobileResourceEdit / queryMobileResourceEdit，语义对齐 mobileGuidanceRpc：
		// 丢响应时查询原请求身份；同类型不同内容先被“已查询上次”拦截，绝不冒用结果。
		// worldbook-library.js 在同一打包作用域内复用这里的函数（声明提升，运行期调用）。
		const tavernMobileResourceOutboxes = new Map();
		function tavernMobileResourceClean(value) {
			if (Array.isArray(value)) return value.map(tavernMobileResourceClean);
			if (value && typeof value === "object") {
				const result = {};
				for (const key of Object.keys(value).sort()) if (value[key] !== undefined) result[key] = tavernMobileResourceClean(value[key]);
				return result;
			}
			return value;
		}
		function tavernMobileResourceStable(value) {
			if (Array.isArray(value)) return "[" + value.map(tavernMobileResourceStable).join(",") + "]";
			if (value && typeof value === "object") return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + tavernMobileResourceStable(value[key])).join(",") + "}";
			return JSON.stringify(value);
		}
		// 版本字段在恢复写入后会合法前移；意图比较忽略 target.version，其余载荷必须逐字一致。
		function tavernMobileResourceIntent(command) {
			const target = Object.assign({}, command.target || {});
			delete target.version;
			const payload = tavernMobileResourceClean(command.payload || {});
			if (command.kind === "resource.cardArchiveImport") delete payload.ticket; // fresh preview ticket, same selected archive digest
			return tavernMobileResourceStable({ kind: command.kind, target: target, payload });
		}
		function tavernMobileResourceOutbox(owner) {
			if (tavernMobileResourceOutboxes.has(owner)) return tavernMobileResourceOutboxes.get(owner);
			const prefix = "dsh-tavern.mobile-resource.v1:" + encodeURIComponent(owner) + ":";
			let owned = null;
			let clientContext = null;
			function readOwned() {
				const value = owned ? JSON.parse(localStorage.getItem(owned) || "null") : null;
				if (value) clientContext = value.clientContext || null;
				return value;
			}
			const box = createDialogueOutbox({
				read: async () => {
					if (owned && localStorage.getItem(owned)) return readOwned();
					const keys = [];
					for (let index = 0; index < localStorage.length; index++) {
						const key = localStorage.key(index);
						if (key && key.startsWith(prefix)) keys.push(key);
					}
					owned = keys.sort()[0] || null;
					return readOwned();
				},
				write: async (value, expectedRequestId) => {
					if (value) { owned = prefix + value.requestId; localStorage.setItem(owned, JSON.stringify(Object.assign({}, value, { clientContext }))); }
					else if (owned) {
						const current = JSON.parse(localStorage.getItem(owned) || "null");
						if (current && current.requestId === expectedRequestId) localStorage.removeItem(owned);
						owned = null;
					}
				},
				id: () => "mobile-resource-" + tavernRequestId(),
				send: async envelope => {
					const result = await rpc("submitMobileResourceEdit", { request: envelope }, owner);
					return { command: { requestId: result.requestId, status: result.status }, mobileResource: result };
				},
				query: async identity => {
					const result = await rpc("queryMobileResourceEdit", identity, owner);
					return result && result.status ? { command: { requestId: result.requestId, status: result.status }, mobileResource: result } : null;
				}
			});
			box.getClientContext = () => clientContext;
			box.setClientContext = value => { clientContext = value || null; };
			tavernMobileResourceOutboxes.set(owner, box);
			return box;
		}
		async function tavernSubmitMobileResource(plan) {
			const box = tavernMobileResourceOutbox(plan.owner);
			const command = tavernMobileResourceClean({ sessionId: plan.owner, kind: plan.kind, target: plan.target, payload: plan.payload });
			const pending = await box.restore();
			if (pending) {
				if (plan.requireNoPending) throw new Error("有资源保存待确认。请先核对上次保存，未提交本次草稿。");
				const recovered = await box.recover();
				const record = recovered && recovered.mobileResource;
				if (!record || record.status !== "completed") throw tavernMobileResourceError(record, "上次资源操作待确认；已查询原请求。");
				if (tavernMobileResourceIntent(pending) !== tavernMobileResourceIntent(command)) throw new Error("已查询上次资源操作；请核对其结果后，再重试当前操作。草稿未发送。");
				return record;
			}
			box.setClientContext(plan.clientContext);
			let result;
			try { result = await box.submit(command); }
			catch (error) {
				if (!error?.code) {
					if (["resource.cardOrganize", "resource.cardRename", "resource.cardDelete"].includes(plan.kind)) {
						throw Object.assign(tavernMobileResourceError(null, "资源操作结果待确认；再次点击同一操作会查询原请求。"), { cause: error });
					}
					throw error; // Existing editors retain their network-loss notice.
				}
				// A domain rejection may already have a terminal journal entry. Acknowledge
				// it so a bulk operation can continue, but never resend an uncertain write.
				const recovered = await box.recover();
				if (recovered?.mobileResource?.status === "completed") return recovered.mobileResource;
				throw tavernMobileResourceError(recovered?.mobileResource, "上次资源操作待确认；已查询原请求。");
			}
			const record = result && result.mobileResource;
			if (!record || record.status !== "completed") throw tavernMobileResourceError(record, "资源操作结果待确认；再次点击同一操作会查询原请求。");
			return record;
		}
		function tavernMobileResourceError(record, message) {
			const code = record?.errorCode || "MOBILE_RESOURCE_PENDING";
			return Object.assign(new Error(record?.errorCode || message), { code });
		}
		// Management retries compare user intent, not fresh CAS digests. Query first:
		// the original path can already have disappeared after a rename or deletion.
		tavernSubmitMobileResource.recover = async function (intent) {
			const box = tavernMobileResourceOutbox(intent.owner);
			const pending = await box.restore();
			if (!pending) return null;
			if (intent.kind === "resource.cardSave" && (pending.kind !== intent.kind ||
				pending.payload.sourcePath !== intent.payload.sourcePath))
				throw new Error("待确认请求不属于这张人物卡，请回到发起操作的位置核对。");
			if (intent.kind === "resource.worldbookSave" && (pending.kind !== intent.kind ||
                tavernMobileResourceStable(pending.payload.source) !== tavernMobileResourceStable(intent.payload.source)))
                throw new Error("待确认请求不属于这本世界书，请回到发起操作的位置核对。");
            const clientContext = box.getClientContext();
			let response;
			try { response = await box.recover(["resource.cardSave", "resource.worldbookSave"].includes(intent.kind) ? pending.requestId : undefined); }
			catch (error) { throw Object.assign(tavernMobileResourceError(null, "上次资源操作待确认；查询未完成，请重试。"), { cause: error }); }
			const record = response?.mobileResource;
			if (!record || record.status !== "completed") throw tavernMobileResourceError(record, "上次资源操作待确认；已查询原请求。");
			const expected = intent.payload;
			const matches = pending.kind === intent.kind && (intent.kind === "resource.cardOrganize"
				? tavernMobileResourceStable(pending.payload.operation) === tavernMobileResourceStable(tavernMobileResourceClean(expected.operation))
				: intent.kind === "resource.cardRename"
					? pending.payload.path === expected.path && pending.payload.name === expected.name
					: intent.kind === "resource.worldbookSave" ? true
                    : intent.kind === "resource.cardSave" ? pending.payload.sourcePath === expected.sourcePath
						: expected.paths.includes(pending.payload.path));
			if (!matches) throw Object.assign(new Error("已查询上次资源操作；请核对其结果后，再重试当前操作。草稿未发送。"), { code: "MOBILE_RESOURCE_CONFLICT" });
			return Object.assign({}, record, { clientContext });
		};

		async function tavernMobileCardVersion(path) { return await rpc("getMobileCardVersion", { path: path }); }
		async function tavernMobileWorldbookVersion(source, editor) { return await rpc("getMobileWorldbookVersion", { source: source, ...(editor ? { editor: true } : {}) }); }

		// dsh-tavern-mobile-resource-apply-hook: 主线程会话菜单通过
		// window.dispatchEvent(new CustomEvent("dsh-tavern-open-apply-resource-to-game",
		//   { detail: { sessionId, mode: "card" | "worldbook", targetPath?, sources? } }))
		// 打开“应用到当前游戏”流程。本特性负责预览、显式确认与持久提交（owner = sessionId）。
		async function tavernRunMobileApplyToGame(detail) {
			const sessionId = String(detail && detail.sessionId || "");
			const mode = detail && detail.mode === "worldbook" ? "worldbook" : "card";
			if (!sessionId) throw new Error("当前没有可应用的游玩会话");
			const sources = mode === "worldbook" ? (Array.isArray(detail.sources) ? detail.sources : [detail.sources]).filter(Boolean) : undefined;
			const targetPath = mode === "card" ? String(detail && detail.targetPath || "") : undefined;
			if (mode === "card" && !targetPath) throw new Error("请选择要应用的人物卡");
			if (mode === "worldbook" && (!sources || !sources.length)) throw new Error("请选择要应用的世界书");
			const preview = await rpc("previewMobileResourceApply", { sessionId: sessionId, mode: mode, ...(mode === "card" ? { targetPath: targetPath } : { sources: sources }) }, sessionId);
			const summary = preview.summary || {};
			const lines = [];
			const cardLabels = { name: "角色名称", description: "角色描述", personality: "性格", scenario: "场景设定", first_mes: "开场白", alternate_greetings: "备选开场白", mes_example: "对话示例", system_prompt: "系统提示", post_history_instructions: "历史后指令", creator_notes: "创作者备注", tags: "标签" };
			((summary.card && summary.card.fields) || []).forEach(change => lines.push("· 人物卡 " + (cardLabels[change.field] || change.field) + "：" + (change.from || "（空）") + " → " + (change.to || "（空）")));
			if (summary.card && summary.card.identityChange) lines.push("· 本局改用人物卡：" + summary.card.identityChange.from + " → " + summary.card.identityChange.to);
			const entries = (summary.worldbook && summary.worldbook.entries) || {};
			if (entries.added && entries.added.length) lines.push("· 世界书新增 " + entries.added.length + " 条：" + entries.added.map(item => item.title || item.ref).slice(0, 5).join("、"));
			if (entries.removed && entries.removed.length) lines.push("· 世界书移除 " + entries.removed.length + " 条：" + entries.removed.map(item => item.title || item.ref).slice(0, 5).join("、"));
			if (entries.changed && entries.changed.length) lines.push("· 世界书修改 " + entries.changed.length + " 条：" + entries.changed.map(item => item.title || item.ref).slice(0, 5).join("、"));
			if (summary.worldbook && summary.worldbook.sourceChange) lines.push("· 世界书引用变化：" + JSON.stringify(summary.worldbook.sourceChange.from) + " → " + JSON.stringify(summary.worldbook.sourceChange.to));
			lines.push("· 保留：Guide、长期偏好快照、消息历史、开场白与输入草稿");
			lines.push("· 只影响下一轮及之后的生成，不改已有正文");
			if (!await askTavernConfirm("应用到当前游戏？\n\n" + lines.join("\n") + "\n\n该操作不会写回资源库。")) return null;
			const record = await tavernSubmitMobileResource({ owner: sessionId, kind: "resource.applyToGame", target: preview.target,
				payload: { sessionId: sessionId, mode: mode, ...(mode === "card" ? { targetPath: targetPath } : { sources: sources }), expectedGameDigest: preview.gameDigest, expectedResourceDigest: preview.resourceDigest } });
			notifyTavernDataChanged(["sessions"], "mobile-resource-apply");
			return record;
		}
		function tavernInstallMobileResourceApplyHook() {
			if (typeof window === "undefined" || window.__dshTavernMobileResourceApplyHook) return;
			window.__dshTavernMobileResourceApplyHook = true;
			window.addEventListener("dsh-tavern-open-apply-resource-to-game", event => {
				void tavernRunMobileApplyToGame(event.detail).catch(error => {
					window.dispatchEvent(new CustomEvent("dsh-tavern-resource-error", { detail: { message: String(error && error.message || error) } }));
				});
			});
		}
		tavernInstallMobileResourceApplyHook();

		function createCardLibraryFeatureModule() {
		const mobileCardDraftKey = "dsh-tavern.mobile-card-create-draft.v1";
		const mobileCardDraftFields = [["name", "角色名称", 120], ["description", "角色描述", 30000], ["first_mes", "开场白", 30000]];
		const mobileCreationReferenceLabels = new Map([["card","人物卡"],["worldbook","世界书"],["script","纯文本剧本"]]);
		function MobileCardCreatePanel({ onSaved, onClose, askConfirm }) {
			const h = React.createElement;
			const [record, setRecord] = React.useState(() => {
				try { return JSON.parse(localStorage.getItem(mobileCardDraftKey) || "{}") || {}; }
				catch { return {}; }
			});
			const snapshot = React.useRef(record);
			const draft = Object.fromEntries(mobileCardDraftFields.map(([key, , limit]) => [key,
				typeof record.fields?.[key] === "string" ? record.fields[key].slice(0, limit) : ""]));
			const source = typeof record.source === "string" ? record.source : "";
			const instruction = typeof record.instruction === "string" ? record.instruction : "";
			const references = Array.isArray(record.references) ? record.references.filter(ref=>
				mobileCreationReferenceLabels.has(ref?.kind) && typeof ref.path === "string").slice(0,3) : [];
			const [referenceCatalog, setReferenceCatalog] = React.useState(null);
			const [referenceLoading, setReferenceLoading] = React.useState(false);
			const [referencePath, setReferencePath] = React.useState("");
			const [error, setError] = React.useState("");
			const [busy, setBusy] = React.useState(false);
			const [loadingSource, setLoadingSource] = React.useState(false);
			const submitting = React.useRef(false);
			// Pending request and draft share one durable record. Finishing the
			// publication cannot lose the ID while leaving a submit-ready draft.
			function persist(next) {
				const previous = localStorage.getItem(mobileCardDraftKey) || "{}";
				if (previous !== JSON.stringify(snapshot.current)) {
					const other = JSON.parse(previous);
					snapshot.current = other;
					setRecord(other);
					throw new Error("制卡草稿已在另一页面变化，已加载最新内容，请核对。");
				}
				if (Object.keys(next).length) localStorage.setItem(mobileCardDraftKey, JSON.stringify(next));
				else localStorage.removeItem(mobileCardDraftKey);
				snapshot.current = next;
				setRecord(next);
			}
			function edit(patch) {
				try { persist({ ...snapshot.current, ...patch }); setError(""); }
				catch (cause) { setError(String(cause?.message || cause)); }
			}
			async function loadSource(file) {
				if (submitting.current || snapshot.current.requestId) return;
				submitting.current = true;
				setLoadingSource(true);
				try {
					if (!/\.(txt|md)$/i.test(file.name) || file.size > 48000) throw new Error("仅支持大小不超过 48 KB 的 TXT / Markdown 文本。");
					const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
					if (text.length > 12000) throw new Error("素材超过 12,000 字符，请选取相关片段。");
					if (!snapshot.current.requestId) edit({ source: text });
				} catch (cause) { setError(String(cause?.message || cause)); }
				finally { submitting.current = false; setLoadingSource(false); }
			}
			async function loadReferenceCatalog() {
				if (submitting.current || snapshot.current.requestId) return;
				submitting.current = true;
				setReferenceLoading(true); setError("");
				try { setReferenceCatalog(await rpc("listMobileCreationReferences", {})); }
				catch (cause) { setError(String(cause?.message || cause)); }
				finally { submitting.current = false; setReferenceLoading(false); }
			}
			function addReference() {
				const item = referenceCatalog?.items?.find(ref=>ref.path === referencePath);
				if (!item || references.some(ref=>ref.path===item.path) || references.length>=3) return;
				edit({ references:[...references,{kind:item.kind,path:item.path}] });
				setReferencePath("");
			}
			async function generate() {
				if (submitting.current || record.requestId || (!source.trim() && !instruction.trim() && !references.length)) return;
				submitting.current = true;
				setBusy(true);
				setError("");
				try {
					const preview = references.length ? await rpc("previewMobileCreationReferences", { references }) : null;
					const excerpt = preview ? "\n\n以下库内摘录会与手写素材和要求一起发送：\n\n" +
						preview.items.map(item => "【" + mobileCreationReferenceLabels.get(item.kind) + " · " + item.label +
							"】" + (item.truncated ? "（仅前 3,000 字符）" : "") + "\n" + item.text).join("\n\n") : "";
					if (!await askConfirm("将素材和要求发送给当前默认模型，生成可编辑草案？不会写入人物卡库。"
						+ (Object.values(draft).some(Boolean) ? "生成成功会替换当前未发布草稿。" : "") + excerpt)) return;
					const result = await rpc("generateMobileCardDraft", { source, instruction, ...(preview ? {referenceTicket:preview.ticket} : {}) });
					persist({ ...snapshot.current, fields: result.draft });
				} catch (cause) { setError(String(cause?.message || cause)); }
				finally { submitting.current = false; setBusy(false); }
			}
			async function finish(receipt, requestId) {
				if (receipt?.requestId !== requestId || snapshot.current.requestId !== requestId)
					throw new Error("发布结果待确认；请查询原请求，不会重新提交。");
				if (receipt.status === "completed" && receipt.result?.path) {
					persist({});
					await onSaved(receipt.result.name);
				} else if (["failed", "interrupted"].includes(receipt.status)) {
					const { requestId: unused, ...draftRecord } = snapshot.current;
					persist(draftRecord);
					throw new Error(receipt.errorCode || "发布未完成，已保留草稿。");
				} else throw new Error("发布结果待确认；请稍后再次查询。");
			}
			async function publish() {
				if (submitting.current) return;
				const pending = snapshot.current.requestId;
				if (!pending && (!draft.name.trim() || !draft.first_mes.trim())) return;
				submitting.current = true;
				setBusy(true);
				setError("");
				try {
					if (pending) {
						await finish(await rpc("queryMobileResourceEdit", { requestId: pending }, "resources"), pending);
						return;
					}
					const fields = { ...draft, name: draft.name.trim() };
					const preview = mobileCardDraftFields.map(([key, label]) => label + "：\n" + (fields[key] || "（空）")).join("\n\n");
					if (!await askConfirm("创建新人物卡？不会覆盖既有人物卡。\n\n" + preview)) return;
					const view = await rpc("getMobileCardManagement", {});
					const requestId = "mobile-card-create-" + tavernRequestId();
					const request = { requestId, sessionId: "resources", kind: "resource.cardCreate", target: { version: view.version }, payload: { fields } };
					persist({ ...snapshot.current, requestId });
					let receipt;
					try { receipt = await rpc("submitMobileResourceEdit", { request }, "resources"); }
					catch (cause) {
						if (!cause?.code) throw new Error("发布结果待确认；请查询原请求，不会重新提交。", { cause });
						receipt = await rpc("queryMobileResourceEdit", { requestId }, "resources");
					}
					await finish(receipt, requestId);
				} catch (cause) { setError(String(cause?.message || cause)); }
				finally { submitting.current = false; setBusy(false); }
			}
			const locked = busy || loadingSource || referenceLoading || Boolean(record.requestId);
			return h("div", { className: "dsh-tavern-library dsh-tavern-card-library" },
				h("div", { className: "dsh-tavern-status-head" },
					h("button", { className: "dsh-tavern-btn", disabled: busy || loadingSource || referenceLoading, onClick: onClose }, "← 返回人物卡库"),
					h("div", { className: "dsh-tavern-status-title" }, "制卡草稿")),
				h("details", null, h("summary", null, "从文本或库内参考生成草案"),
					h("label", null, "选择 TXT / Markdown", h("input", { type: "file", accept: ".txt,.md", disabled: locked,
						onChange: event => { const file = event.target.files?.[0]; if (file) void loadSource(file); event.target.value = ""; } })),
					h("label", null, "素材片段（也可粘贴）", h("textarea", { value: source, maxLength: 12000, disabled: locked, onChange: event => edit({ source: event.target.value }) })),
					h("label", null, "制卡要求", h("textarea", { value: instruction, maxLength: 2000, disabled: locked, onChange: event => edit({ instruction: event.target.value }) })),
					h("fieldset", null,
						h("legend", null, "库内参考（最多三份，不改原件）"),
						h("button", { type:"button", className:"dsh-tavern-btn", disabled:locked,
							onClick:loadReferenceCatalog }, referenceLoading ? "正在读取…" : referenceCatalog ? "刷新参考列表" : "选择人物卡、世界书或纯文本剧本"),
						referenceCatalog ? h("label", null, "参考资源", h("select",{value:referencePath,disabled:locked,"aria-label":"参考资源",
							onChange:event=>setReferencePath(event.target.value)},
							h("option",{value:""},"请选择资源"),
							(referenceCatalog.items || []).map(item=>h("option",{key:item.path,value:item.path,disabled:references.some(ref=>ref.path===item.path)},
								mobileCreationReferenceLabels.get(item.kind) + " · " + item.label)))) : null,
						referenceCatalog?.truncated ? h("p",null,"每类最多列出 200 份。") : null,
						referenceCatalog ? h("button",{type:"button",className:"dsh-tavern-btn",disabled:locked || !referencePath || references.length>=3,onClick:addReference},"添加参考") : null,
						...references.map(item=>h("div",{key:item.path},item.path.split("/").pop(), " ",
							h("button",{type:"button",className:"dsh-tavern-btn",disabled:locked,
								"aria-label":"移除参考 "+item.path.split("/").pop(),
								onClick:()=>edit({references:references.filter(ref=>ref.path!==item.path)})},"移除")))),
					h("button", { className: "dsh-tavern-btn", disabled: locked || (!source.trim() && !instruction.trim() && !references.length), onClick: generate }, "发送给模型生成草案")),
				...mobileCardDraftFields.map(([key, label, limit]) => h("label", { key }, label,
					h(key === "name" ? "input" : "textarea", { value: draft[key], "aria-label": label, maxLength: limit, disabled: locked,
						onChange: event => edit({ fields: { ...draft, [key]: event.target.value } }) }))),
				error && h("div", { role: "alert", className: "dsh-tavern-dock-error" }, error),
				h("button", { className: "dsh-tavern-btn", disabled: busy || loadingSource || referenceLoading || (!record.requestId && (!draft.name.trim() || !draft.first_mes.trim())),
					onClick: publish }, record.requestId ? "查询上次制卡发布" : "预览并保存新卡"));
		}
		function CardLibraryTab(props) {
            const askConfirm = useTavernConfirm(props.sessionId || props.scope?.sessionId);

			const [cards, setCards] = React.useState([]);
			const [selectedPath, setSelectedPath] = React.useState("");
			const cardSelection = React.useRef({ path:"" });
			function selectCardPath(path) {
				if (cardSelection.current.path !== path) cardSelection.current = { path };
				setSelectedPath(path);
			}
			const [creating, setCreating] = React.useState(false);
			const [card, setCard] = React.useState(null);
			const [loading, setLoading] = React.useState(false);
						const [busy, setBusy] = React.useState(false);
			const cardBatch = useCardBatchDeletion(cards, busy, setBusy, refreshCards, props.archiveSession);
			const organization = useCardOrganization(cardBatch.cards, busy, refreshCards, error => setError(error), cardBatch);
			const [error, setError] = usePersistentError("人物卡库");
			const importInput = React.useRef(null);
			const [importStatus, setImportStatus] = React.useState("");
			const importing = React.useRef(false);
			const cardRequest = React.useRef(0);
			const visibleRef = React.useRef(Boolean(props.visible));
			const refreshModule = React.useRef(null);
			visibleRef.current = Boolean(props.visible);
			if (!refreshModule.current) refreshModule.current = createCardLibraryRefreshModule();
			const sessionMode = useTavernSessionMode(props.scope.sessionId);
			const requestedPath = props.tab && props.tab.meta && typeof props.tab.meta.cardPath === "string" ? props.tab.meta.cardPath : "";
			function refreshCards() {
				return rpcWithTimeout("listCards", {}).then(function (result) { setCards(result.cards || []); setError(""); return result.cards || []; }, function (err) { if (visibleRef.current) setError(String(err && err.message || err)); return []; });
			}
			function loadCard(path) {
				if (!path) { selectCardPath(""); setCard(null); setLoading(false); return Promise.resolve(); }
				selectCardPath(path);
				return refreshModule.current.load(path, function () {
					const request = ++cardRequest.current;
					if (path !== selectedPath) setCard(null);
					setLoading(true); setError("");
					return rpcWithTimeout("getCard", { path: path }).then(function (result) {
						if (request !== cardRequest.current) return;
						const next = result.card || null;
						setCard(function (current) { return JSON.stringify(current) === JSON.stringify(next) ? current : next; });
					}, function (err) {
						if (request !== cardRequest.current) return;
						setError(String(err && err.message || err)); setCard(null);
					}).finally(function () { if (request === cardRequest.current) setLoading(false); });
				});
			}
			React.useEffect(function () {
				if (!props.visible) return function () { cardRequest.current += 1; refreshModule.current.dispose(); };
				refreshCards();
				function onData(event) {
					if (!tavernDataChangeAffects(event, ["cards"], "cards")) return;
					refreshCards().then(function (items) {
						if (!selectedPath || cardSelection.current.path !== selectedPath) return;
						if (!items.some(function (item) { return item.path === selectedPath; })) { selectCardPath(""); setCard(null); return; }
						loadCard(selectedPath);
					});
				}
				function onActivate() { refreshModule.current.activate(function () { if (selectedPath) loadCard(selectedPath); else refreshCards(); }); }
				function onVisibility() { if (document.visibilityState === "visible") onActivate(); }
				window.addEventListener("dsh-tavern-data-changed", onData);
				window.addEventListener("focus", onActivate);
				document.addEventListener("visibilitychange", onVisibility);
				return function () {
					window.removeEventListener("dsh-tavern-data-changed", onData);
					window.removeEventListener("focus", onActivate);
					document.removeEventListener("visibilitychange", onVisibility);
					refreshModule.current.dispose();
				};
			}, [selectedPath, props.visible]);
			React.useEffect(function () {
				if (props.visible && requestedPath && requestedPath !== selectedPath) loadCard(requestedPath);
			}, [requestedPath, selectedPath, props.visible]);
			function clearCard() {
				cardRequest.current += 1;
				selectCardPath("");
				setCard(null);
				setLoading(false);
				props.ctx.betterSidebar.updateTab(props.tab.id, { meta: null });
			}
			async function importCardFiles(files) {
				if (!files.length || busy || importing.current) return;
				if (TAVERN_HARMONY_BASIC && files.length > 1 && files.some(file => /\.dshcard$/i.test(file.name))) {
					setError("静态 .dshcard 请单独选择；未提交任何文件。"); return;
				}
				importing.current = true;
				setBusy(true); setError("");
				let imported = 0, cancelled = 0;
				let lastPath = "";
				const failures = [], notices = [];
				try {
					for (let index = 0; index < files.length; index++) {
						const file = files[index];
						setImportStatus("正在导入 " + (index + 1) + "/" + files.length + "：" + file.name);
						try {
							const result = await importTavernCardFile(file, rpc);
							if (!result) { cancelled += 1; continue; }
							imported += 1; lastPath = result.card.path;
							const notice = tavernCardAssetNotice(result.card.assets, result.card);
							if (notice) notices.push((files.length > 1 ? file.name + "：" : "") + notice);
						} catch (err) { failures.push(file.name + "：" + String(err && err.message || err)); }
					}
					setImportStatus((imported === 0 && cancelled && !failures.length ? "已取消导入" : "已导入 " + imported + " 张" + (cancelled ? "，已取消 " + cancelled + " 张" : "")) + (failures.length ? "，" + failures.length + " 张失败" : "") + (notices.length ? "。" + notices.join("\n") : ""));
					if (failures.length) setError(failures.join("\n"));
					if (imported) {
						notifyTavernDataChanged(["cards"], "cards");
						await refreshCards();
						if (files.length === 1) await loadCard(lastPath);
					}
				} catch (err) { setError(failures.concat("刷新人物卡库失败：" + String(err && err.message || err)).join("\n")); }
				finally { importing.current = false; setBusy(false); }
			}
			async function renameCard() {
				if (!card) return;
				const current = card.path.split("/").pop();
				setBusy(true); setError("");
				try {
					// Bind the edit dialog to its reviewed CAS, unless an original request
					// already owns the outbox (its old path may no longer exist).
					const pending = TAVERN_HARMONY_BASIC && await tavernMobileResourceOutbox("resources").restore();
					const reviewedVersion = TAVERN_HARMONY_BASIC && !pending ? await tavernMobileCardVersion(card.path) : null;
					const name = await askTavernText({ title: "重命名人物卡文件", initialValue: current, maxLength: 120 });
					if (name === null || name === current) return;
					const result = TAVERN_HARMONY_BASIC
						? await renameMobileCard(card.path, name, rpc, tavernSubmitMobileResource, reviewedVersion)
						: await rpc("renameResource", { path: card.path, name: name });
					await refreshCards(); await loadCard(TAVERN_HARMONY_BASIC ? result.path : result.resource.path); notifyTavernDataChanged(["cards", "sessions"], "cards");
				}
				catch (err) { setError(String(err && err.message || err)); }
				finally { setBusy(false); }
			}
			async function deleteCardFile() {
				if (!card) return;
				setBusy(true); setError("");
				try {
					if (TAVERN_HARMONY_BASIC) {
						const outcome = await deleteMobileCards([card], askConfirm, rpc, tavernSubmitMobileResource);
						if (!outcome) return;
						const failed = outcome.results.find(item => !item.ok);
						if (failed) throw Object.assign(new Error(failed.errorCode + "：" + failed.error), { code: failed.errorCode });
						announceTavernChatsRemoved(outcome.sessionIds);
					} else {
						if (!await askConfirm("从人物卡库删除“" + card.name + "”吗？")) return;
						let chats;
						try { chats = await askTavernCardChatRemoval([card.path], askConfirm); }
						catch (err) { setError("读取游玩记录失败，未删除人物卡：" + String(err && err.message || err)); return; }
						await rpc("deleteCard", { path: card.path });
						const chatRemoval = await removeTavernCardChats(chats, [{ path: card.path, ok: true }], props.archiveSession);
						announceTavernChatsRemoved(chatRemoval.sessionIds);
						if (chatRemoval.notice.indexOf("失败") >= 0) setError(chatRemoval.notice);
					}
					selectCardPath(""); setCard(null); await refreshCards(); notifyTavernDataChanged(["cards", "sessions"], "cards");
				}
				catch (err) { setError(String(err && err.message || err)); }
				finally { setBusy(false); }
			}
			async function exportCardFile() {
				if (!card) return;
				try {
					const result = await rpc("exportCard", { path: card.path });
					const blob = new Blob([JSON.stringify(result.document, null, 2)], { type: "application/json" });
					const url = URL.createObjectURL(blob); const link = document.createElement("a");
					link.href = url; link.download = (card.name || "人物卡") + ".json"; document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
				} catch (err) { setError(String(err && err.message || err)); }
			}
			async function exportStaticCardArchive() {
				if (!card || busy) return;
				const path = card.path;
				setBusy(true); setError("");
				try {
					if (!await askConfirm("导出《" + card.name + "》的静态 .dshcard？\n仅包含卡本体、内嵌静态世界书与受支持的声明式开局；不包含头像素材、外部世界书、剧本、插件或会话。文件为明文。")) return;
					const { transfer } = await rpc("prepareMobileCardArchiveExport", { path });
					if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(transfer?.ticket || "")) throw new Error("卡包保存票据无效");
					window.location.assign("/__harmony_host__/card-archive-save/" + transfer.ticket);
				} catch (err) { setError(String(err && err.message || err)); }
				finally { setBusy(false); }
			}
			function exportCardCharx() {
				if (!card) return;
				const link = document.createElement("a");
				link.href = "/api/dsh-tavern/card-charx?path=" + encodeURIComponent(card.path);
				link.download = (card.name || "人物卡") + ".charx";
				document.body.appendChild(link); link.click(); link.remove();
			}
			const h = React.createElement;
			if (creating) return h(MobileCardCreatePanel, { askConfirm, onClose: () => setCreating(false),
				onSaved: async name => {
					setImportStatus("已创建人物卡：" + name);
					setCreating(false);
					notifyTavernDataChanged(["cards"], "cards");
					await refreshCards();
				} });
			if (selectedPath) {
				const selection = cardSelection.current;
				function acceptSavedCard(saved) {
					if (selection === cardSelection.current && selection.path === selectedPath)
						setCard(Object.assign({}, saved, { path:selectedPath }));
					void refreshCards();
				}
				if (!card) return h("div", { className: "dsh-tavern-library dsh-tavern-card-library" }, h("div", { className: "dsh-tavern-status-head" }, h("button", { className: "dsh-tavern-btn", onClick: clearCard }, "← 返回人物卡库")), loading ? h("div", { className: "dsh-tavern-empty" }, "正在读取人物卡…") : error ? h("div", { className: "dsh-tavern-dock-error" }, error, h("button", { className: "dsh-tavern-btn", onClick: function () { loadCard(selectedPath); } }, "重新读取")) : h("div", { className: "dsh-tavern-empty" }, "人物卡读取失败", h("button", { className: "dsh-tavern-btn", onClick: function () { loadCard(selectedPath); } }, "重新读取")));
				return h(React.Fragment, null, error ? h("div", { role: "alert", className: "dsh-tavern-dock-error" }, error) : null, h(TavernCardPluginsBox, { path: selectedPath }), h(CardFieldsPanel, { key: selectedPath, view: { card: card }, library: true, visible:props.visible, sessionId: props.scope.sessionId, organizationSettings: organization.detailSettings(cards.find(item => item.path === selectedPath)), busy: busy, onBack: clearCard, onAttach: sessionMode === "card" ? function () { props.appendMention(card.path, card.name); } : null, onOpenWorldBook: props.openWorldBook, onRename: renameCard, onExport: exportCardFile, onExportArchive: TAVERN_HARMONY_BASIC ? exportStaticCardArchive : null, onExportCharx: exportCardCharx, onDelete: deleteCardFile, onSaved:acceptSavedCard, onCopied: async function (result) { await refreshCards(); } }));
			}
			const visible = organization.visible;
			// "@" quotes a card into the card workspace conversation; only there does it mean anything.
			const mentionButton = sessionMode === "card" ? function (item) { return h("button", { type: "button", className: "dsh-tavern-card-mention", title: "在对话中引用", "aria-label": "在对话中引用：" + item.name, onClick: function (event) { event.stopPropagation(); props.appendMention(item.path, item.name); } }, "@"); } : null;
			return h("div", { className: "dsh-tavern-library dsh-tavern-card-library" },
				h("div", { className: "dsh-tavern-status-head" }, h("div", { className: "dsh-tavern-status-title" }, "人物卡库"), h("div", { className: "dsh-tavern-question-sub" }, cards.length + " 张人物卡"), h("div", { className: "dsh-tavern-library-head-actions" }, !TAVERN_HARMONY_BASIC || cardBatch.managing ? null : h("button", { className: "dsh-tavern-btn", disabled: busy || !cards.length, onClick: function () { cardBatch.begin(); } }, "批量管理"), TAVERN_HARMONY_BASIC && !cardBatch.managing ? h("button", { className: "dsh-tavern-btn", disabled: busy, onClick: () => setCreating(true) }, "从空白制卡") : null, h(MobileCardImportButton, { inputRef: importInput, disabled: busy, onImported: async function (imported) { await refreshCards(); await loadCard(imported.path); notifyTavernDataChanged(["cards"], "cards"); } }), h("input", { ref: importInput, type: "file", multiple: true, accept: ".png,.json,.charx,.dshcard", style: { display: "none" }, onChange: function (event) { const files = Array.from(event.target.files || []); importCardFiles(files); event.target.value = ""; } }))),
				h("div", { className: "dsh-tavern-question-sub dsh-tavern-card-import-hint", role: "status" }, importStatus || "支持多选 PNG、JSON、CHARX、DSH 人物卡一起导入"),
				organization.toolbar(),
				h("div", { className: "dsh-tavern-resource-body" }, error ? h("div", { className: "dsh-tavern-dock-error" }, error) : null, visible.length ? h(TavernCardList, { place: "library", cards: visible, batch: cardBatch, busy: busy, open: function (item) { loadCard(item.path); }, menu: organization.rowMenu, mention: mentionButton, builtin: function () { return organization.renderCards(function (item) { return h("div", { key: item.path, className: "dsh-tavern-library-card-row" },
					cardBatch.checkbox(item),
					h("button", { className: "dsh-tavern-library-card" + (item.hasImage ? " with-image" : "") + (cardBatch.managing && cardBatch.isSelected(item.path) ? " selected" : ""), disabled: busy, onClick: function () { if (cardBatch.managing) cardBatch.toggle(item.path); else loadCard(item.path); } }, h(TavernCardListContent, { card: item, detail: item.path.split("/").pop(), extra: item.script ? "已绑定剧本：" + item.script.title : "" })),
					!cardBatch.managing ? organization.rowMenu(item) : null,
					!cardBatch.managing && mentionButton ? mentionButton(item) : null
				); }); } }) : h("div", { className: "dsh-tavern-empty" }, cards.length ? "没有匹配的人物卡" : "还没有人物卡"), organization.addCardsFooter() )
			);
		}

		function MobileCardCompatibility({ path }) {
			const h = React.createElement;
			const [result, setResult] = React.useState(null);
			const [checking, setChecking] = React.useState(false);
			async function check() {
				setChecking(true); setResult(null);
				try { setResult(await rpc("getMobileCardCompatibility", { path })); }
				catch { setResult({ status: "unavailable" }); }
				finally { setChecking(false); }
			}
			const text = result?.status === "playable" ? "本次检查：通过手机开局的静态准入" :
				result?.status === "blocked" ? "依赖本机未支持的能力；原卡未改动。" :
				result?.status === "invalid" ? "人物卡或绑定资源缺失、格式无效。" : "暂时无法完成检查。";
			return h("div", { className: "dsh-tavern-worldbook-note" },
				h("button", { className: "dsh-tavern-btn", disabled: checking, onClick: check }, checking ? "正在检查…" : "检查本机开局兼容性"),
				result && h("div", { role: "status" }, text,
					result.reason && h("p", null, result.reason),
					result.fieldPath && h("code", null, result.fieldPath)));
		}
		function CardFieldsPanel(props) {
            const askConfirm = useTavernConfirm((props.sessionId || "")+":"+props.view.card.path+":"+(props.visible !== false));
			const editActive = React.useRef(true);
			React.useLayoutEffect(() => {
				editActive.current = props.visible !== false;
				return () => { editActive.current = false; };
			}, [props.visible]);
			const [draft, setDraft] = React.useState({});
			const [busy, setBusy] = React.useState(false);
			const [error, setError] = usePersistentError("人物卡详情");
			const [script, setScript] = React.useState(null);
			const [availableResources, setAvailableResources] = React.useState([]);
			const [scriptCatalogLoaded, setScriptCatalogLoaded] = React.useState(false);
			const [scriptCatalogLoading, setScriptCatalogLoading] = React.useState(false);
			const [selectedScriptPath, setSelectedScriptPath] = React.useState("");
			const [scriptBusy, setScriptBusy] = React.useState(false);
			const [scriptError, setScriptError] = usePersistentError("剧本管理");
			const [worldBookBinding, setWorldBookBinding] = React.useState(null);
			const [availableWorldBooks, setAvailableWorldBooks] = React.useState([]);
			const [worldBookCatalogLoaded, setWorldBookCatalogLoaded] = React.useState(false);
			const [worldBookCatalogLoading, setWorldBookCatalogLoading] = React.useState(false);
			const [worldBookCatalogWarning, setWorldBookCatalogWarning] = React.useState("");
			const [selectedWorldBook, setSelectedWorldBook] = React.useState("");
			const [addingWorldBook, setAddingWorldBook] = React.useState(false);
			const [worldBookBusy, setWorldBookBusy] = React.useState(false);
			const [worldBookError, setWorldBookError] = usePersistentError("世界书绑定");
			const scriptFileRef = React.useRef(null);
			const worldBookDetailsRef = React.useRef(null);
			const worldBookCatalogRequestRef = React.useRef(null);
			const cardPath = props.view.card.path;
			// v27 手机资源编辑：harmonyos-basic 下字段默认只读，编辑走持久资源命令。
			const phoneMode = typeof TAVERN_HARMONY_BASIC !== "undefined" && TAVERN_HARMONY_BASIC;
			const [mobileEditing, setMobileEditing] = React.useState(false);
			const editBase = React.useRef(null);
			const [mobileBusy, setMobileBusy] = React.useState(false);
			const [mobileNotice, setMobileNotice] = React.useState("");
			const [applyBusy, setApplyBusy] = React.useState(false);
			function call(method, args) { return rpc(method, args); }
			function worldBookChoiceValue(item) {
				if (!item) return "";
				return item.kind === "card" ? "card:" + item.cardPath : "standalone:" + item.path;
			}
			function worldBookChoiceSource(value) {
				if (value.indexOf("card:") === 0) return { kind: "card", cardPath: value.slice(5) };
				if (value.indexOf("standalone:") === 0) return { kind: "standalone", path: value.slice(11) };
				return null;
			}
			const mobileScriptView = React.useRef(null);
			const mobileScriptLoad = React.useRef(0);
			async function loadMobileScripts() {
				const sequence = ++mobileScriptLoad.current;
				const view = await call("getMobileScriptLibrary", { cardPath });
				if (sequence !== mobileScriptLoad.current) return;
				mobileScriptView.current = view;
				setScript(view.binding);
				setSelectedScriptPath(view.binding?.path || "");
				setAvailableResources(view.scripts || []);
				setScriptCatalogLoaded(true);
				return view;
			}
			async function changeMobileScript(change, view) {
				if (!view) throw new Error("请重新读取剧本库");
				await tavernSubmitMobileResource({ owner:"resources", kind:"resource.scriptChange", target:{ version:view.version },
					payload:{ ...change, cardPath, expectedPath:view.binding?.path || null } });
				await loadMobileScripts();
				notifyTavernDataChanged(["scripts", "cards"], "cards");
			}
			async function queryMobileScriptChange() {
				setScriptBusy(true); setScriptError("");
				try {
					const box = tavernMobileResourceOutbox("resources");
					const pending = await box.restore();
					if (!pending || pending.kind !== "resource.scriptChange" || pending.payload.cardPath !== cardPath)
						throw new Error("这张卡没有待查询的剧本操作。");
					const recovered = (await box.recover())?.mobileResource;
					if (recovered?.status !== "completed") throw tavernMobileResourceError(recovered, "原剧本操作待确认，未重新提交。");
					await loadMobileScripts();
					notifyTavernDataChanged(["scripts", "cards"], "cards");
				} catch (cause) { setScriptError(String(cause?.message || cause)); }
				finally { setScriptBusy(false); }
			}
			function loadScript() {
				if (phoneMode) {
					if (props.library) void loadMobileScripts().catch(err => setScriptError(String(err?.message || err)));
					return;
				}
				if (!cardPath) return;
				call("getScriptInfo", { path: cardPath }).then(function (result) {
					const currentScript = result.script || null;
					setScript(currentScript);
					setSelectedScriptPath(currentScript ? currentScript.path : "");
					setScriptError("");
				}, function (err) { setScriptError(String(err && err.message || err)); });
			}
			function loadScriptCatalog() {
				if (!cardPath || scriptCatalogLoaded || scriptCatalogLoading) return;
				setScriptCatalogLoading(true);
				(phoneMode ? loadMobileScripts().then(view => ({ resources:view.scripts })) : call("listResources")).then(function (result) {
					setAvailableResources(result.resources || []);
					setScriptCatalogLoaded(true);
					setScriptError("");
				}, function (err) { setScriptError(String(err && err.message || err)); })
					.finally(function () { setScriptCatalogLoading(false); });
			}
			function loadWorldBookBinding() {
				if (!cardPath) return;
				call("getWorldBookBinding", { cardPath: cardPath }).then(function (result) {
					const binding = result.binding || { kind: "none", source: null, name: "" };
					setWorldBookBinding(binding);
					setSelectedWorldBook(""); setAddingWorldBook(false);
					setWorldBookError("");
				}, function (err) { setWorldBookError(String(err && err.message || err)); });
			}
			function loadWorldBookCatalog(force) {
				if (!cardPath || (!force && worldBookCatalogLoaded)) return Promise.resolve();
				if (worldBookCatalogRequestRef.current) return worldBookCatalogRequestRef.current;
				setWorldBookError("");
				setWorldBookCatalogLoading(true);
				const request = rpcWithTimeout("listWorldBooks", {}).then(function (result) {
					setAvailableWorldBooks((result.standalone || []).concat(result.embedded || []));
					setWorldBookCatalogLoaded(true);
					setWorldBookCatalogWarning(worldBookCatalogDiagnostic(result));
					setWorldBookError("");
				}, function (err) { setWorldBookError(String(err && err.message || err)); })
					.finally(function () {
						if (worldBookCatalogRequestRef.current !== request) return;
						worldBookCatalogRequestRef.current = null;
						setWorldBookCatalogLoading(false);
					});
				worldBookCatalogRequestRef.current = request;
				return request;
			}
			function draftFromCard(card) {
				return {
					name: card.name || "", tags: (card.tags || []).join(", "), description: card.description || "", personality: card.personality || "", scenario: card.scenario || "",
					first_mes: card.first_mes || "", alternate_greetings: (card.alternate_greetings || []).join("\n---\n"), mes_example: card.mes_example || "", system_prompt: card.system_prompt || "",
					post_history_instructions: card.post_history_instructions || "", creator_notes: card.creator_notes || ""
				};
			}
			React.useEffect(function () {
				if (!phoneMode || !mobileEditing) setDraft(draftFromCard(props.view.card));
			}, [props.view.card, mobileEditing, phoneMode]);
			function beginMobileEdit() {
				editBase.current = props.view.card;
				setDraft(draftFromCard(editBase.current));
				setMobileEditing(true);
			}
			React.useEffect(function () {
				setAvailableResources([]); setScriptCatalogLoaded(false); setScriptCatalogLoading(false);
				setAvailableWorldBooks([]); setWorldBookCatalogLoaded(false); setWorldBookCatalogLoading(false);
				setWorldBookCatalogWarning("");
				loadScript();
				loadWorldBookBinding();
			}, [cardPath]);
			React.useEffect(function () {
				function onWorldBookDataChanged(event) {
					if (!tavernDataChangeAffects(event, ["worldbooks", "cards"])) return;
					loadWorldBookBinding();
					setAvailableWorldBooks([]);
					setWorldBookCatalogLoaded(false);
					if (worldBookDetailsRef.current && worldBookDetailsRef.current.open) loadWorldBookCatalog(true);
				}
				window.addEventListener("dsh-tavern-data-changed", onWorldBookDataChanged);
				return function () { window.removeEventListener("dsh-tavern-data-changed", onWorldBookDataChanged); };
			}, [cardPath]);
			function field(name, value) { setDraft(Object.assign({}, draft, { [name]: value })); }
			const CARD_FIELD_LABELS = { name: "角色名称", description: "角色描述", personality: "性格", scenario: "场景设定", first_mes: "开场白", alternate_greetings: "备选开场白", mes_example: "对话示例", system_prompt: "系统提示", post_history_instructions: "历史后指令", creator_notes: "创作者备注", tags: "标签" };
			function draftPatch() {
				const source = (phoneMode && mobileEditing ? editBase.current : props.view.card) || {};
				const fields = phoneMode && mobileEditing ? draftFromCard(source) : null;
				const next = Object.assign({}, draft, { tags: draft.tags.split(/[,，]/).map(function (x) { return x.trim(); }).filter(Boolean), alternate_greetings: draft.alternate_greetings.split(/\n---+\n/).map(function (x) { return x.trim(); }).filter(Boolean) });
				const baseline = {
					name: source.name || "", tags: source.tags || [], description: source.description || "", personality: source.personality || "", scenario: source.scenario || "",
					first_mes: source.first_mes || "", alternate_greetings: source.alternate_greetings || [], mes_example: source.mes_example || "", system_prompt: source.system_prompt || "",
					post_history_instructions: source.post_history_instructions || "", creator_notes: source.creator_notes || ""
				};
				const patch = {};
				Object.keys(next).forEach(function (key) {
					if ((!fields || draft[key] !== fields[key]) && JSON.stringify(next[key]) !== JSON.stringify(baseline[key])) patch[key] = next[key];
				});
				return patch;
			}
			function cardDiffLines(changes) {
				const show = value => Array.isArray(value) ? JSON.stringify(value, null, 2) : value || "（空）";
				return Object.entries(changes).map(([key, change]) =>
					"【" + CARD_FIELD_LABELS[key] + "】\n修改前：\n" + show(change.before) + "\n修改后：\n" + show(change.after));
			}
			async function save() {
				setBusy(true); setError("");
				try {
					const patch = draftPatch();
					const res = await call("updateCard", { path: cardPath, patch: patch });
					props.onSaved(res.card);
					notifyTavernDataChanged(["cards", "sessions"], "cards");
				} catch (err) { setError(String(err && err.message || err)); } finally { setBusy(false); }
			}
			async function acceptMobileCardSave(record, recovered) {
				const mode = record.result.mode;
				if (!recovered) setMobileEditing(false);
				setMobileNotice((recovered ? "已核对上次保存：" : "") + (mode === "copy"
					? "已另存副本：" + (String(record.result.path || "").split("/").pop() || record.result.name || "") : "已修改原件"));
				if (mode === "copy" && record.result.path && props.onCopied) await props.onCopied(record.result);
				else if (record.result.card) props.onSaved(record.result.card);
				notifyTavernDataChanged(["cards", "sessions"], "mobile-resource");
			}
			async function queryMobileCardSave() {
				const record = await tavernSubmitMobileResource.recover({ owner:"resources", kind:"resource.cardSave",
					payload:{sourcePath:cardPath} });
				if (record) await acceptMobileCardSave(record, true);
				return record;
			}
			async function checkMobileCardSave() {
				if (mobileBusy) return;
				setMobileBusy(true); setError(""); setMobileNotice("");
				try {
					if (!await queryMobileCardSave()) setMobileNotice("当前没有待确认的人物卡保存。");
				} catch (err) { setError(String(err?.message || err)); }
				finally { setMobileBusy(false); }
			}
			// 手机端保存：另存副本为默认；修改原件必须先核对完整前后值。
			async function mobileSave(mode) {
				if (mobileBusy) return;
				setMobileBusy(true); setError(""); setMobileNotice("");
				let submitting = false;
				try {
					if (await tavernMobileResourceOutbox("resources").restore()) {
						setMobileNotice("有资源保存待确认。请先核对上次保存，未提交本次草稿。"); return;
					}
					const patch = draftPatch();
					if (!Object.keys(patch).length) { setMobileNotice("没有需要保存的修改"); return; }
					const base = Object.fromEntries(Object.keys(patch).map(key => [key, editBase.current?.[key] ??
						(key === "tags" || key === "alternate_greetings" ? [] : "")]));
					const preview = await call("previewMobileCardEdit", { path:cardPath, base, patch, mode });
					if (!editActive.current) return;
					if (!Object.keys(preview.changes).length) { setMobileNotice("没有需要保存的修改"); return; }
					if (mode === "original") {
						if (!await askConfirm("确认修改原件？\n\n" + cardDiffLines(preview.changes).join("\n\n") +
							"\n\n仅提交这次核对的修改。原卡变更时会拒绝覆盖，草稿保留。")) return;
					}
					submitting = true;
					const record = await tavernSubmitMobileResource({ owner:"resources",kind:"resource.cardSave",requireNoPending:true,
						target:{version:preview.version}, payload:{mode,sourcePath:cardPath,expectedDigest:preview.digest,patch:preview.patch,
							...(mode === "original" ? {reviewTicket:preview.reviewTicket} : {})} });
					await acceptMobileCardSave(record, false);
				} catch (err) {
					// 传输中断会被全局错误中心过滤；用可见状态告诉用户操作待确认。
					const message = String(err && err.message || err);
					if (/failed to fetch|networkerror|load failed/i.test(message)) setMobileNotice(submitting
						? "网络中断，操作已提交但结果待确认；请核对上次保存。"
						: "网络中断，尚未提交保存。草稿已保留，可以重新预览。");
					else if (err?.code === "MOBILE_RESOURCE_STALE" || message.includes("MOBILE_RESOURCE_STALE")) setError("人物卡已被修改；请重新打开原卡核对。草稿已保留，可先复制。");
					else if (err?.code === "MOBILE_RESOURCE_REVIEW_LIMIT") setError("完整差异过长，未提交。若只修改一个字段也超限，请用桌面版编辑该字段。");
					else if (err?.code === "MOBILE_RESOURCE_CARD_REVIEW_REQUIRED") setError("差异确认已失效，未保存。请重新核对。");
					else setError(message);
				}
				finally { setMobileBusy(false); }
			}
			async function applyToGame() {
				if (applyBusy || !props.sessionId) return;
				setApplyBusy(true); setError(""); setMobileNotice("");
				try {
					const record = await tavernRunMobileApplyToGame({ sessionId: props.sessionId, mode: "card", targetPath: cardPath });
					if (record) setMobileNotice("已应用到当前游戏，下一轮生成生效");
				} catch (err) { setError(String(err && err.message || err)); }
				finally { setApplyBusy(false); }
			}
			async function importScriptFile(file) {
				if (!cardPath || !file) return;
				setScriptBusy(true); setScriptError("");
				try {
					if (phoneMode) {
						if (!/\.(txt|md)$/i.test(file.name) || file.size > 100000) throw new Error("仅支持 100 KB 以内的 TXT / Markdown");
						const view = mobileScriptView.current;
						const text = new TextDecoder("utf-8", { fatal:true }).decode(await file.arrayBuffer());
						if (await askConfirm("导入《" + file.name + "》并绑定到这张卡？仅影响新局。"))
							await changeMobileScript({ action:"importAndBind", name:file.name, text }, view);
						return;
					}
					const res = await call("importScript", { cardPath: cardPath, payload: await parseTextResourceFile(file) });
					setScript(res.script || null);
					setSelectedScriptPath(res.script ? res.script.path : "");
					notifyTavernDataChanged(["scripts", "cards"], "cards");
					loadScript();
				} catch (err) { setScriptError(String(err && err.message || err)); }
				finally { setScriptBusy(false); }
			}
			async function bindSelectedScript() {
				if (!cardPath || !selectedScriptPath) return;
				setScriptBusy(true); setScriptError("");
				try {
					if (phoneMode) {
						const view = mobileScriptView.current;
						if (await askConfirm("绑定剧本《" + selectedScriptPath.split("/").pop() + "》？仅影响新局。"))
							await changeMobileScript({ action:"bind", scriptPath:selectedScriptPath }, view);
						return;
					}
					const res = await call("bindScript", { cardPath: cardPath, path: selectedScriptPath });
					setScript(res.script || null);
					notifyTavernDataChanged(["scripts", "cards"], "cards");
				} catch (err) { setScriptError(String(err && err.message || err)); }
				finally { setScriptBusy(false); }
			}
			async function deleteScript() {
				const view = mobileScriptView.current;
				if (!script || !await askConfirm("解除剧本《" + (script.title || "未命名") + "》绑定？\n已有剧本会话保留，新会话将按自由故事推进。")) return;
				setScriptBusy(true); setScriptError("");
				try {
					if (phoneMode) { await changeMobileScript({ action:"unbind" }, view); return; }
					await call("deleteScript", { cardPath: cardPath });
					setScript(null);
					setSelectedScriptPath("");
					notifyTavernDataChanged(["scripts", "cards"], "cards");
				} catch (err) { setScriptError(String(err && err.message || err)); }
				finally { setScriptBusy(false); }
			}
			async function bindSelectedWorldBook() {
				if (!cardPath || !selectedWorldBook) return;
				setWorldBookBusy(true); setWorldBookError("");
				try {
					const source = worldBookChoiceSource(selectedWorldBook);
					if (!source) throw new Error("请选择世界书");
					const result = await call("bindWorldBook", { cardPath: cardPath, source: source });
					setWorldBookBinding(result.binding || null); setSelectedWorldBook(""); setAddingWorldBook(false);
					notifyTavernDataChanged(["worldbooks", "cards"], "cards");
				} catch (err) { setWorldBookError(String(err && err.message || err)); }
				finally { setWorldBookBusy(false); }
			}
			async function unbindWorldBook(source) {
				if (!cardPath) return;
				setWorldBookBusy(true); setWorldBookError("");
				try {
					const result = await call("unbindWorldBook", { cardPath: cardPath, source: source });
					setWorldBookBinding(result.binding || null); setSelectedWorldBook(""); setAddingWorldBook(false);
					notifyTavernDataChanged(["worldbooks", "cards"], "cards");
				} catch (err) { setWorldBookError(String(err && err.message || err)); }
				finally { setWorldBookBusy(false); }
			}
			async function moveWorldBook(index, direction) {
				const sources = boundWorldBooks.map(function (book) { return book.source; });
				const target = index + direction;
				if (target < 0 || target >= sources.length) return;
				[sources[index], sources[target]] = [sources[target], sources[index]];
				setWorldBookBusy(true); setWorldBookError("");
				try {
					const result = await call("setWorldBookBindings", { cardPath: cardPath, sources: sources });
					setWorldBookBinding(result.binding);
					notifyTavernDataChanged(["worldbooks", "cards"], "cards");
				} catch (err) { setWorldBookError(String(err && err.message || err)); }
				finally { setWorldBookBusy(false); }
			}
			function F(name, label, large) {
				const value = draft[name] || "";
				const empty = !String(value).trim();
				const locked = phoneMode && (!mobileEditing || mobileBusy);
				return React.createElement("div", { className: "dsh-tavern-card-field" + (empty ? " is-empty" : "") },
					React.createElement("label", null, label),
					name === "name" || name === "tags"
						? React.createElement("input", { value: value, disabled: locked, onChange: function (e) { field(name, e.target.value); } })
						: React.createElement("textarea", { className: (large ? "large" : "") + (empty ? " is-empty" : ""), value: value, rows: empty ? (large ? 3 : 2) : undefined, disabled: locked, onChange: function (e) { field(name, e.target.value); } })
				);
			}
			const h = React.createElement;
			const cardExtensions = props.view.card.extensions || {};
			const cardRegexScripts = cardExtensions.regexScripts || [];
			const helperScripts = cardExtensions.helperScripts || [];
			const mvuResources = cardExtensions.mvuResources || [];
			const otherExtensions = cardExtensions.otherExtensions || [];
			const extensionCount = Number(cardExtensions.extensionCount) || 0;
			function extensionSectionTitle(title, count) {
				return count ? h("div", { className: "dsh-tavern-preset-section-title" }, title + " · " + count) : null;
			}
			function extensionTags(items) {
				return h("span", { className: "dsh-tavern-prompt-tags" }, items.filter(Boolean).map(function (item, index) { return h("span", { key: index, className: "dsh-tavern-prompt-tag" }, item); }));
			}
			function regexExtensionRow(item, index) {
				const placement = item.placement && item.placement.length ? item.placement.join(", ") : "未设置";
				const snippet = String(item.findRegex || "").slice(0, 400).replace(/\s+/g, " ").trim() || "空查找规则";
				const metadata = [
					"placement: [" + placement + "]", "promptOnly: " + Boolean(item.promptOnly), "markdownOnly: " + Boolean(item.markdownOnly),
					"runOnEdit: " + Boolean(item.runOnEdit), "substituteRegex: " + String(item.substituteRegex === null ? "null" : item.substituteRegex),
					"minDepth: " + String(item.minDepth === null ? "null" : item.minDepth), "maxDepth: " + String(item.maxDepth === null ? "null" : item.maxDepth),
					"trimStrings: " + JSON.stringify(item.trimStrings || [])
				].join("\n");
				return h(TavernLazyDetails, { key: item.ref || item.id || index, className: "dsh-tavern-prompt-row role-regex",
					summary: h("summary", { className: "dsh-tavern-prompt-head" },
						h("span", { className: "dsh-tavern-prompt-role" }, "REGEX"),
						h("span", { className: "dsh-tavern-prompt-title" }, h("b", null, item.name), h("span", null, snippet), extensionTags(["位置 " + placement, item.promptOnly ? "仅提示词" : "", item.markdownOnly ? "仅 Markdown" : "", item.runOnEdit ? "编辑时运行" : ""])),
						h("span", { className: "dsh-tavern-prompt-state" + (item.enabled ? "" : " off") }, item.enabled ? "已启用" : "已关闭")
					),
					render: function () { return h("div", { className: "dsh-tavern-regex-body" },
						h("div", { className: "dsh-tavern-regex-label" }, "查找正则"), h("pre", { className: "dsh-tavern-regex-code" }, item.findRegex || "（空）"),
						h("div", { className: "dsh-tavern-regex-label" }, "替换内容"), h("pre", { className: "dsh-tavern-regex-code" }, item.replaceString || "（空）"),
						h("div", { className: "dsh-tavern-regex-meta" }, metadata)
					); }
				});
			}
			function scriptCode(label, value) {
				const content = String(value || "（空）");
				const lineCount = content.split(/\r\n|\r|\n/).length;
				return h(TavernLazyDetails, { className: "dsh-tavern-script-code",
					summary: h("summary", null, label, h("span", { className: "dsh-tavern-script-code-count" }, lineCount + " 行 · 只读")),
					render: function () { return h("div", { className: "dsh-tavern-script-code-scroll", tabIndex: 0, role: "region", "aria-label": label },
						h("div", { className: "dsh-tavern-script-code-lines", "aria-hidden": true }, Array.from({ length: lineCount }, function (_, index) { return index + 1; }).join("\n")),
						h("pre", null, h("code", null, content))
					); }
				});
			}
			function helperScriptRow(item, index) {
				const snippet = String(item.content || "").slice(0, 400).replace(/\s+/g, " ").trim() || "空脚本";
				return h(TavernLazyDetails, { key: item.ref || item.id || index, className: "dsh-tavern-prompt-row role-script",
					summary: h("summary", { className: "dsh-tavern-prompt-head" },
						h("span", { className: "dsh-tavern-prompt-role" }, "SCRIPT"),
						h("span", { className: "dsh-tavern-prompt-title" }, h("b", null, item.name), h("span", null, snippet), extensionTags([item.type, item.buttonCount ? item.buttonCount + " 个按钮" : "", item.chars + " 字"])),
						h("span", { className: "dsh-tavern-prompt-state" + (item.enabled ? "" : " off") }, item.enabled ? "已启用" : "已关闭")
					),
					render: function () { return h("div", { className: "dsh-tavern-regex-body" },
						scriptCode("脚本内容", item.content),
						item.dataText ? scriptCode("脚本配置", item.dataText) : null,
						item.info ? h("div", null, h("div", { className: "dsh-tavern-regex-label" }, "说明"), h("pre", { className: "dsh-tavern-regex-code" }, item.info)) : null,
						item.exportWith !== null ? h("div", { className: "dsh-tavern-regex-meta" }, "export_with: " + JSON.stringify(item.exportWith)) : null
					); }
				});
			}
			function otherExtensionRow(item, index) {
				return h(TavernLazyDetails, { key: item.ref || item.name || index, className: "dsh-tavern-prompt-row role-extension",
					summary: h("summary", { className: "dsh-tavern-prompt-head" }, h("span", { className: "dsh-tavern-prompt-role" }, "EXT"), h("span", { className: "dsh-tavern-prompt-title" }, h("b", null, item.name), h("span", null, item.type + " · " + item.chars + " 字")), h("span", { className: "dsh-tavern-mvu-state" }, "只读")),
					render: function () { return h("pre", { className: "dsh-tavern-prompt-content" }, item.text || "（空）"); }
				});
			}
			const extensionPanel = () => h("div", { className: "dsh-tavern-card-extensions" },
				h("div", { className: "dsh-tavern-extension-note" }, "这里只读取人物卡工作区中的完整扩展数据，不执行任何卡内脚本。MVU 按名称和内容识别，用于帮助定位相关资源，不代表已经完整解析其运行逻辑。"),
				extensionSectionTitle("正则脚本", cardRegexScripts.length), cardRegexScripts.map(regexExtensionRow),
				extensionSectionTitle("Tavern Helper 脚本", helperScripts.length), helperScripts.map(helperScriptRow),
				extensionSectionTitle("MVU 相关资源", mvuResources.length),
				mvuResources.length ? h("div", { className: "dsh-tavern-mvu-list" }, mvuResources.map(function (item, index) { return h("div", { key: item.ref || index, className: "dsh-tavern-mvu-row" }, h("span", { className: "dsh-tavern-mvu-kind" }, item.kindLabel), h("span", { className: "dsh-tavern-mvu-name", title: item.name }, item.name), h("span", { className: "dsh-tavern-mvu-state" }, item.enabled ? "已启用" : "已关闭")); })) : null,
				extensionSectionTitle("其他扩展", otherExtensions.length), otherExtensions.map(otherExtensionRow),
				extensionCount === 0 && mvuResources.length === 0 ? h("div", { className: "dsh-tavern-worldbook-empty" }, "这张人物卡没有可展示的扩展内容") : null
			);
			const selectableResources = availableResources.filter(function (item) { return !Array.isArray(item.boundCards) || item.boundCards.length === 0 || item.boundCards.some(function (boundCard) { return boundCard.path === cardPath; }); });
			const scriptPanel = h("div", { className: "dsh-tavern-script-row" },
				h("div", { className: "dsh-tavern-script-info" }, script ? h("span", null, h("b", null, "当前剧本："), script.title + (script.available === false ? " · 不兼容，可更换或解绑" : " · " + script.chunkCount + " 块 · " + script.sourceChars + " 字")) : h("span", null, "未绑定剧本；游玩时按自由故事推进")),
				h("select", { value: selectedScriptPath, disabled: scriptBusy || scriptCatalogLoading || !scriptCatalogLoaded || !selectableResources.length, onChange: function (event) { setSelectedScriptPath(event.target.value); } }, h("option", { value: "" }, scriptCatalogLoading ? "正在读取剧本与素材库…" : "选择已有剧本"), selectableResources.map(function (item) { return h("option", { key: item.path, value: item.path }, item.title); })),
				h("button", { className: script ? "dsh-tavern-script-file" : "dsh-tavern-script-primary", disabled: scriptBusy || !selectedScriptPath || !!(script && script.path === selectedScriptPath), onClick: bindSelectedScript }, script ? "更换绑定" : "绑定"),
				h("input", { ref: scriptFileRef, type: "file", accept: phoneMode ? ".txt,.md" : ".txt,.md,.epub,text/plain,text/markdown,application/epub+zip", style: { display: "none" }, onChange: function (e) { const f = e.target.files && e.target.files[0]; if (f) importScriptFile(f); e.target.value = ""; } }),
				h("button", { className: "dsh-tavern-script-file", disabled: scriptBusy || (phoneMode && !scriptCatalogLoaded), onClick: function () { scriptFileRef.current && scriptFileRef.current.click(); } }, "导入新剧本并绑定"),
				script ? h("button", { className: "dsh-tavern-script-file", disabled: scriptBusy, onClick: deleteScript }, "解绑") : null,
				phoneMode ? h("button", { className: "dsh-tavern-script-file", disabled: scriptBusy, onClick: queryMobileScriptChange }, "查询上次剧本操作") : null
			);
			const scriptHero = h("details", { className: "dsh-tavern-script-hero", onToggle: function (event) { if (event.currentTarget.open) loadScriptCatalog(); } },
				h("summary", { className: "dsh-tavern-script-hero-title" }, script ? ("剧本模式 · " + script.title) : "剧本模式 · 未绑定"),
				h("div", { className: "dsh-tavern-script-hero-help" }, phoneMode ? "绑定、更换或解绑仅影响新开的游戏。现有剧本局保留开局时的文本快照。" : "绑定剧本后，新开的游玩对话会自动进入剧本模式。Agent 按剧情进度分段读取当前片段并围绕它续写，每轮完成后推进阅读位置；不会一次载入整本剧本，也不要求玩家照原文行动。更换或解绑会影响所有使用这张人物卡的剧本对话。"),
				scriptPanel,
				scriptError ? h("div", { className: "dsh-card-error" }, scriptError) : null
			);
			const boundWorldBooks = worldBookBinding && worldBookBinding.kind === "multiple" ? worldBookBinding.books : worldBookBinding && worldBookBinding.source ? [worldBookBinding] : [];
			const hasWorldBookBinding = boundWorldBooks.length > 0;
			const ownWorldBook = props.view.card.character_book;
			const ownWorldBookName = String(ownWorldBook && ownWorldBook.name || "").trim() || String(props.view.card.name || "").trim() || cardPath;
			const worldBookChoices = availableWorldBooks.filter(function (item) { return !(item.kind === "card" && item.cardPath === cardPath); });
			const worldBookPanel = h("div", { className: "dsh-tavern-worldbook" },
				!hasWorldBookBinding ? h("div", { className: "dsh-tavern-worldbook-note" }, "尚未绑定世界书") : null,
				boundWorldBooks.map(function (book, index) {
					return h("div", { key: worldBookChoiceValue(book.source), className: "dsh-tavern-script-row" },
						h("button", { className: "dsh-tavern-worldbook-add dsh-tavern-worldbook-bound", disabled: worldBookBusy || !book.available, onClick: function () { if (typeof props.onOpenWorldBook === "function") props.onOpenWorldBook(book.source); } }, (index === 0 ? "主书 · " : "") + (book.name || "世界书不可用")),
						h("button", { className: "dsh-tavern-script-file", disabled: worldBookBusy || index === 0, onClick: function () { moveWorldBook(index, -1); } }, "上移"),
						h("button", { className: "dsh-tavern-script-file", disabled: worldBookBusy || index === boundWorldBooks.length - 1, onClick: function () { moveWorldBook(index, 1); } }, "下移"),
						h("button", { className: "dsh-tavern-script-file", disabled: worldBookBusy, onClick: function () { unbindWorldBook(book.source); } }, "解绑")
					);
				}),
				addingWorldBook ? h("div", { className: "dsh-tavern-script-row" },
					h("select", { value: selectedWorldBook, disabled: worldBookBusy || worldBookCatalogLoading, onChange: function (event) { setSelectedWorldBook(event.target.value); } },
						h("option", { value: "" }, worldBookCatalogLoading ? "正在读取世界书库…" : "选择世界书"),
						ownWorldBook && typeof ownWorldBook === "object" ? h("option", { value: worldBookChoiceValue({ kind: "card", cardPath: cardPath }) }, ownWorldBookName + "（当前人物卡）") : null,
						worldBookChoices.map(function (item) { const value = worldBookChoiceValue(item); return h("option", { key: value, value: value }, item.kind === "card" ? item.name + "（人物卡：" + item.cardName + "）" : item.name + "（独立世界书）"); })
					),
					h("button", { className: "dsh-tavern-script-primary", disabled: worldBookBusy || !selectedWorldBook || boundWorldBooks.some(function (book) { return worldBookChoiceValue(book.source) === selectedWorldBook; }), onClick: bindSelectedWorldBook }, worldBookBusy ? "处理中…" : "确认绑定"),
					h("button", { className: "dsh-tavern-script-file", disabled: worldBookBusy, onClick: function () { setAddingWorldBook(false); setSelectedWorldBook(""); } }, "取消")
				) : h("button", { className: "dsh-tavern-worldbook-add dsh-tavern-worldbook-new", disabled: worldBookBusy, onClick: function () { setAddingWorldBook(true); loadWorldBookCatalog(); } }, "＋ 新增绑定"),
				h("div", { className: "dsh-tavern-worldbook-note" }, "多本世界书可能相互冲突，引发异常"),
				worldBookError ? h("div", { className: "dsh-card-error" },
					worldBookError,
					h("button", { className: "dsh-tavern-btn", disabled: worldBookCatalogLoading, onClick: function () { loadWorldBookCatalog(true); } }, worldBookCatalogLoading ? "正在读取…" : "重新读取")
				) : null,
				worldBookCatalogWarning ? h("div", { className: "dsh-card-error" }, worldBookCatalogWarning) : null
			);
			return h("aside", { className: "dsh-tavern-status" + (props.library ? " dsh-tavern-card-detail" : "") },
				h("div", { className: "dsh-tavern-status-head" },
					props.onBack ? h("button", { className: "dsh-tavern-btn", onClick: props.onBack }, "← 返回") : null,
					h("div", { className: props.library ? "dsh-tavern-status-title" : "dsh-tavern-status-role" }, props.view.card.name),
					h("div", { className: "dsh-tavern-question-sub" }, props.view.card.path ? props.view.card.path.split("/").pop() : ""),
					props.library ? h("div", { className: "dsh-tavern-library-head-actions" }, props.onAttach ? h("button", { className: "dsh-tavern-btn", onClick: props.onAttach }, "在对话中引用") : null, h("button", { className: "dsh-tavern-btn", onClick: props.onRename }, "重命名"), h("button", { className: "dsh-tavern-btn", onClick: props.onExport, title: "SillyTavern 人物卡 JSON" }, "导出 JSON"), props.onExportArchive ? h("button", { className: "dsh-tavern-btn", disabled: props.busy, onClick: props.onExportArchive }, "导出静态 .dshcard") : null, props.onExportCharx ? h("button", { className: "dsh-tavern-btn", onClick: props.onExportCharx, title: "Character Card V3，带头像、立绘、背景等角色素材" }, "导出 CHARX") : null, h("button", { className: "dsh-tavern-btn danger", onClick: props.onDelete }, "删除")) : null
				),
				props.organizationSettings,
				phoneMode && props.library ? h(MobileCardCompatibility, { key: cardPath, path: cardPath }) : null,
				(!phoneMode || props.library) ? scriptHero : null,
				h("div", { className: "dsh-tavern-card-fields" },
					h("details", { ref: worldBookDetailsRef, open: true, className: "dsh-tavern-card-advanced dsh-tavern-card-worldbook", onToggle: function (event) { if (event.currentTarget.open) loadWorldBookCatalog(); } }, h("summary", null, "世界书 · " + boundWorldBooks.length + " 本"), worldBookPanel),
					h("details", { className: "dsh-tavern-card-advanced", open: true }, h("summary", null, "基本信息"), F("name", "角色名称"), F("tags", "标签"), F("description", "角色描述", true), F("personality", "性格"), F("scenario", "场景设定"), F("first_mes", "开场白", true), F("alternate_greetings", "备选开场白（--- 分隔）"), F("system_prompt", "系统提示"), F("post_history_instructions", "历史后指令"), F("mes_example", "对话示例", true), F("creator_notes", "创作者备注")),
					h(TavernLazyDetails, { className: "dsh-tavern-card-advanced", summary: h("summary", null, "扩展内容 · " + extensionCount + " 项"), render: extensionPanel }),
					error ? h("div", { className: "dsh-card-error" }, error) : null,
					mobileNotice ? h("div", { className: "dsh-tavern-question-sub", role: "status" }, mobileNotice) : null,
					h("div", { className: "dsh-tavern-card-save" },
						phoneMode ? h(React.Fragment, null,
							!mobileEditing
								? h("button", { className: "dsh-card-primary", onClick: beginMobileEdit }, "编辑")
								: h(React.Fragment, null,
									h("button", { className: "dsh-card-primary", disabled: busy || mobileBusy, onClick: function () { mobileSave("copy"); } }, mobileBusy ? "保存中…" : "另存副本"),
									h("button", { className: "dsh-tavern-btn", disabled: busy || mobileBusy, onClick: function () { mobileSave("original"); } }, "修改原件"),
									h("button", { className: "dsh-tavern-btn", disabled: busy || mobileBusy, onClick: function () { setMobileEditing(false); } }, "取消")))
						: h("button", { className: "dsh-card-primary", disabled: busy, onClick: save }, busy ? "保存中…" : "保存字段"),
						phoneMode ? h("button", { className: "dsh-tavern-btn", disabled: busy || mobileBusy, onClick: checkMobileCardSave }, "核对上次保存") : null,
						phoneMode && props.sessionId ? h("button", { className: "dsh-tavern-btn", disabled: applyBusy, onClick: applyToGame }, applyBusy ? "正在应用…" : "应用到当前游戏") : null)
				)
			);
		}
		function register(input) {
			const ctx = input.ctx;
			const appendMention = input.appendMention;
			return ctx.effect(() => ctx.betterSidebar.registerTab({
				id: "dsh-tavern:cards",
				title: "人物卡库",
				order: 3,
				single: true,
				component: function (props) {
					return React.createElement(CardLibraryTab, Object.assign({}, props, {
						appendMention: function (path, label) { appendMention(props.scope.sessionId, "card", path, label); },
						archiveSession: function (sessionId) { return ctx.workspaces.archiveSession(sessionId); },
						openWorldBook: function (source) {
							openTavernSidebarTab(ctx, { type: "dsh-tavern:worldbooks", meta: { worldBookSource: source } }, { sessionId: props.scope.sessionId });
						}
					}));
				}
			}), "dsh-tavern: Better Sidebar card library tab");
		}
		return Object.freeze({ register: register });
		}
		const cardLibraryFeature = createCardLibraryFeatureModule();

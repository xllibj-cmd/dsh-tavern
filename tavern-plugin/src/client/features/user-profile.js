        function MobileUserProfileTab(props) {
            const h = React.createElement;
            const sessionId = props.sessionId || props.scope?.sessionId || "";
            const askConfirm = useTavernConfirm(sessionId);
            const [state, setState] = React.useState(null);
            const [busy, setBusy] = React.useState(false);
            const [error, setError] = React.useState("");
            const [notice, setNotice] = React.useState("");
            const [interview, setInterview] = React.useState(null);
            const [answers, setAnswers] = React.useState([]);
            const [editingProfile, setEditingProfile] = React.useState(null);
            const [profileText, setProfileText] = React.useState("");
            async function refresh(keepInterview = true) {
                setError(""); setNotice("");
                try {
                    const next = await rpc("getMobileGuidance", sessionId ? { sessionId } : {}, sessionId);
                    setState(next);
                    const id = keepInterview ? interview?.id || localStorage.getItem("dsh-tavern.mobile-preference-interview") : "";
                    if (id) {
                        try { setInterview((await rpc("readMobileGuidanceInterview", { id }, "interview")).interview); }
                        catch (_error) { localStorage.removeItem("dsh-tavern.mobile-preference-interview"); setInterview(null); }
                    } else setInterview(null);
                } catch (err) { setError(String(err.message || err)); }
            }
            React.useEffect(function () {
                let active = true;
                (async function () { if (active) await refresh(false); })();
                function onData(event) { if (tavernDataChangeAffects(event, ["user-profile", "sessions", "guide-library"], "mobile-user-profile")) refresh(); }
                window.addEventListener("dsh-tavern-data-changed", onData);
                return function () { active = false; window.removeEventListener("dsh-tavern-data-changed", onData); };
            }, [sessionId]);
            async function run(action) {
                if (busy) return;
                setBusy(true); setError(""); setNotice("");
                try { const result = await action(); await refresh(); return result; }
                catch (err) { setError(String(err.message || err)); return null; }
                finally { setBusy(false); }
            }
            async function interviewAction(action, payload = {}) {
                const result = await run(() => rpc("mobilePreferenceInterview", { action, id: interview?.id, version: interview?.version, ...payload }, "interview"));
                if (!result) return;
                setInterview(result.interview || null);
                setAnswers((result.interview?.questions || []).map(() => ""));
                if (result.interview?.id) localStorage.setItem("dsh-tavern.mobile-preference-interview", result.interview.id);
                else if (action === "start") setNotice("访谈已开始");
            }
            async function createProfile() {
                const name = await askTavernText({ title: "新长期偏好名称", maxLength: 80 });
                if (!name) return;
                const result = await run(() => rpc("manageUserPreferenceProfile", { action: "create", name }, "profiles"));
                if (result) { setEditingProfile(result.userProfile.profileId); setProfileText(""); setNotice("已新建，请填写内容后保存。"); }
            }
            async function renameProfile(profile) {
                const name = await askTavernText({ title: "长期偏好名称", initialValue: profile.name, maxLength: 80 });
                if (name && name !== profile.name) await run(() => rpc("manageUserPreferenceProfile", { action: "rename", profileId: profile.id, name }, "profiles"));
            }
            async function deleteProfile(profile) {
                if (!await askConfirm("删除长期偏好“" + profile.name + "”吗？已开始游戏保留原快照。")) return;
                await run(() => rpc("deleteUserPreferenceProfile", { profileId: profile.id }, "profiles"));
            }
            async function saveProfile() {
                if (!editingProfile || !profileText.trim()) return;
                if (!await askConfirm("保存长期偏好？已开始游戏仍使用原快照，需在游戏中显式更新。")) return;
                const result = await run(() => rpc("saveUserPreferenceProfile", { profileId: editingProfile, content: profileText }, "profiles"));
                if (result) { setEditingProfile(null); setNotice("已保存"); }
            }
            const profiles = state?.profiles?.profiles || [];
            const selected = profiles.find(item => item.id === state?.profiles?.profileId) || null;
            const conversation = state?.conversation || null;
            const preference = conversation?.preference || { enabled: false, profileId: "", revision: 0, content: "" };
            const header = h("div", { className: "dsh-tavern-status-head" }, h("div", { className: "dsh-tavern-status-title" }, "长期偏好"), h("button", { className: "dsh-tavern-btn", disabled: busy, onClick: () => refresh() }, "刷新"));
            if (state === null) return h("div", { className: "dsh-tavern-user-profile" }, header, h("div", { className: "dsh-tavern-user-profile-body" }, error ? h("div", { className: "dsh-card-error" }, error) : h("div", { className: "dsh-tavern-status-empty" }, "正在读取长期偏好…")));
            const library = h("section", { className: "dsh-tavern-profile-library", "aria-label": "长期偏好库" },
                h("div", { className: "dsh-tavern-profile-library-bar" },
                    h("select", { "aria-label": "查看长期偏好", value: state.profiles.profileId, disabled: busy || !!editingProfile, onChange: event => run(() => rpc("manageUserPreferenceProfile", { action: "select", profileId: event.target.value }, "profiles")) }, profiles.map(item => h("option", { key: item.id, value: item.id }, item.name))),
                    h("button", { className: "dsh-tavern-btn", disabled: busy || !!editingProfile, onClick: createProfile }, "新建"),
                    selected ? h("button", { className: "dsh-tavern-btn", disabled: busy || !!editingProfile, onClick: () => renameProfile(selected) }, "重命名") : null,
                    profiles.length > 1 && selected ? h("button", { className: "dsh-tavern-btn danger", disabled: busy || !!editingProfile, onClick: () => deleteProfile(selected) }, "删除") : null),
                h("div", { className: "dsh-tavern-profile-default" },
                    h("label", null, "默认长期偏好",
                        h("select", { value: state.profiles.defaultProfileId || "", disabled: busy || !!editingProfile, onChange: event => run(() => rpc("setUserPreferenceProfileDefaultEnabled", { enabled: Boolean(event.target.value), profileId: event.target.value }, "profiles")) },
                            h("option", { value: "" }, "不启用"), profiles.filter(item => item.hasConfirmed).map(item => h("option", { key: item.id, value: item.id }, item.name)))),
                    h("small", null, "只影响新游戏；已有游戏保留原快照。")));
            const game = conversation ? h("section", { className: "dsh-tavern-profile-game", "aria-label": "本局长期偏好" },
                h("select", { className: "dsh-tavern-settings-select", value: preference.enabled ? preference.profileId || "default" : "", disabled: busy || !!editingProfile, onChange: event => run(() => rpc("setConversationUserProfileEnabled", { sessionId, enabled: Boolean(event.target.value), profileId: event.target.value }, sessionId)) },
                    h("option", { value: "" }, "不使用长期偏好"),
                    preference.enabled && !profiles.some(item => item.id === preference.profileId && item.hasConfirmed) ? h("option", { value: preference.profileId || "default" }, "当前长期偏好（库中已不可用）") : null,
                    profiles.filter(item => item.hasConfirmed).map(item => h("option", { key: item.id, value: item.id }, item.name))),
                h("p", { className: "dsh-tavern-settings-desc" }, "选择后从下一轮生效。"),
                preference.enabled ? h("details", null, h("summary", null, "查看本局内容"), h("div", { className: "dsh-tavern-user-profile-text" }, preference.content || "暂无内容")) : null,
                preference.enabled && profiles.some(item => item.id === preference.profileId && item.hasConfirmed && item.confirmedRevision > preference.revision)
                    ? h("button", { className: "dsh-tavern-btn", disabled: busy || !!editingProfile, onClick: () => run(() => rpc("setConversationUserProfileEnabled", { sessionId, enabled: true, profileId: preference.profileId }, sessionId)) }, "更新本局偏好快照") : null) : null;
            const interviewPanel = h("section", { className: "dsh-tavern-profile-game", "aria-label": "AI长期偏好访谈" },
                h("div", { className: "dsh-tavern-profile-section-title" }, "AI访谈"),
                !interview ? h(React.Fragment, null, h("p", { className: "dsh-tavern-settings-desc" }, "每轮最多三个问题；可跳过、暂停或停止。草案只有你确认后才会保存。"), h("button", { className: "dsh-tavern-script-primary", disabled: busy, onClick: () => interviewAction("start") }, "开始访谈")) : null,
                interview?.phase === "active" ? h(React.Fragment, null,
                    interview.questions.length ? h(React.Fragment, null,
                        interview.questions.map((question, index) => h("label", { key: question.id }, h("span", null, question.text),
                            h("textarea", { className: "dsh-tavern-regen-input", rows: 2, value: answers[index] || "", onChange: event => setAnswers(answers.map((value, at) => at === index ? event.target.value : value)) }))),
                        h("div", { className: "dsh-tavern-profile-actions" },
                            h("button", { className: "dsh-tavern-script-primary", disabled: busy || answers.some(value => !value.trim()), onClick: () => interviewAction("answer", { answers: interview.questions.map((question, index) => ({ questionId: question.id, answer: answers[index] || "" })) }) }, "提交回答"),
                            h("button", { className: "dsh-tavern-btn", disabled: busy, onClick: () => interviewAction("answer", { answers: [], skip: true }) }, "跳过本轮"))) :
                        h("div", { className: "dsh-tavern-profile-actions" }, h("button", { className: "dsh-tavern-script-primary", disabled: busy, onClick: () => interviewAction("next") }, "生成问题"), h("button", { className: "dsh-tavern-btn", disabled: busy, onClick: () => interviewAction("draft") }, "生成草案")),
                    h("button", { className: "dsh-tavern-btn", disabled: busy, onClick: () => interviewAction("stop") }, "暂停访谈")) : null,
                interview?.phase === "paused" ? h("div", { className: "dsh-tavern-profile-actions" }, h("button", { className: "dsh-tavern-script-primary", disabled: busy, onClick: () => interviewAction("continue") }, "继续访谈")) : null,
                interview?.phase === "draft" ? h(React.Fragment, null,
                    h("p", { className: "dsh-tavern-settings-desc" }, "请核对草案；确认后保存为新的长期偏好，不会自动启用到当前游戏。"),
                    h("div", { className: "dsh-tavern-user-profile-text" }, "名称：" + interview.draft.name + "\n\n摘要：" + (interview.draft.summary || "（无）") + "\n\n" + interview.draft.injectionText),
                    h("div", { className: "dsh-tavern-profile-actions" },
                        h("button", { className: "dsh-tavern-script-primary", disabled: busy, onClick: async function () { if (await askConfirm("确认保存这份长期偏好草案？")) await interviewAction("confirm", { confirmation: "确认保存用户画像" }) } }, "确认保存"),
                        h("button", { className: "dsh-tavern-btn", disabled: busy, onClick: () => interviewAction("continue") }, "继续修改"))) : null,
                interview?.phase === "completed" ? h("p", { className: "dsh-tavern-settings-desc" }, "访谈已保存。可继续直接编辑这份偏好。") : null);
            const editor = editingProfile ? h("section", { className: "dsh-tavern-profile-editor", "aria-label": "编辑长期偏好" },
                h("label", null, "长期偏好内容", h("textarea", { value: profileText, rows: 6, maxLength: 3000, onChange: event => setProfileText(event.target.value) })),
                h("div", { className: "dsh-tavern-profile-actions" }, h("button", { className: "dsh-tavern-script-primary", disabled: busy || !profileText.trim(), onClick: saveProfile }, "保存"), h("button", { className: "dsh-tavern-btn", disabled: busy, onClick: () => setEditingProfile(null) }, "取消"))) : null;
            if (props.conversationOnly) return h("section", { className: "dsh-local-profile dsh-local-field", "aria-label": "本局长期偏好" }, h("div", { className: "dsh-local-label" }, "长期偏好"), game, error ? h("p", { role: "alert" }, error) : h("span", { role: "status", className: "dsh-local-feedback" }, busy ? "处理中…" : notice));
            return h("div", { className: "dsh-tavern-user-profile" }, header,
                h("div", { className: "dsh-tavern-user-profile-body" }, error ? h("div", { className: "dsh-card-error" }, error) : null, notice ? h("p", { role: "status" }, notice) : null, game, library, editor,
                    selected?.hasConfirmed && !editingProfile ? h("button", { className: "dsh-tavern-btn", onClick: function () { setEditingProfile(selected.id); setProfileText(state.profiles.confirmed?.injectionText || ""); } }, "直接编辑当前偏好") : null,
                    interviewPanel));
        }

        function UserPreferenceProfileTab(props) {
            if (TAVERN_HARMONY_BASIC) return MobileUserProfileTab(props);
            const askConfirm = useTavernConfirm(props.sessionId || props.scope?.sessionId);
			const h = React.createElement;
			const sessionId = props.scope && props.scope.sessionId || "";
			const [record, setRecord] = React.useState(null);
			const [currentConversation, setCurrentConversation] = React.useState(null);
			const [editing, setEditing] = React.useState(false);
			const [injectionText, setInjectionText] = React.useState("");
			const [busy, setBusy] = React.useState(false);
			const editingRef = React.useRef(editing);
			editingRef.current = editing;
			const refreshRef = React.useRef(null);
			const [error, setError] = usePersistentError("长期偏好");
            const [saveNotice, setSaveNotice] = React.useState("");
			function applyResult(result) {
				const next = result && result.userProfile || null;
				setRecord(next);
				if (result && Object.prototype.hasOwnProperty.call(result, "currentConversation")) setCurrentConversation(result.currentConversation || null);
				if (!editingRef.current && next && next.confirmed) {
					setInjectionText(String(next.confirmed.injectionText || ""));
				}
			}
			React.useEffect(function () {
				const refresh = createUserProfileRefreshModule({
					load: function () { return rpc("getUserPreferenceProfile", { sessionId: sessionId }, sessionId); },
					onValue: applyResult,
					onSuccess: function () { setError(""); },
					onError: function (err) { setError(String(err && err.message || err)); }
				});
				refreshRef.current = refresh;
				refresh.request();
				function onData(event) { if (tavernDataChangeAffects(event, ["user-profile", "sessions"], "user-profile")) refresh.request(); }
				window.addEventListener("dsh-tavern-data-changed", onData);
				return function () { refresh.dispose(); if (refreshRef.current === refresh) refreshRef.current = null; window.removeEventListener("dsh-tavern-data-changed", onData); };
			}, [sessionId]);
			async function manageProfile(action, profileId) {
				if (busy || editing) return;
				let name;
				if (action === "select" || action === "default") name = undefined;
				else {
					name = await askTavernText({ title: action === "create" ? "新长期偏好名称" : "长期偏好名称", initialValue: action === "rename" ? record.name : "", maxLength: 80 });
					if (!name) return;
				}
				setBusy(true); setError(""); setSaveNotice("");
				if (refreshRef.current) refreshRef.current.invalidate();
				try {
					const result = await rpc("manageUserPreferenceProfile", { action: action, profileId: profileId, name: name }, sessionId);
					if (refreshRef.current) refreshRef.current.invalidate();
					applyResult(result);
					notifyTavernDataChanged(["user-profile"], "user-profile");
				} catch (err) { setError(String(err && err.message || err)); } finally { setBusy(false); }
			}
			function openAgentTask() {
				window.dispatchEvent(new CustomEvent("dsh-tavern-open-user-profile-task"));
			}
			async function toggleCurrent(applySelected, profileId) {
				if (!currentConversation || busy) return;
				const enabled = applySelected === true;
				setBusy(true); setError(""); setSaveNotice("");
				if (refreshRef.current) refreshRef.current.invalidate();
				try {
					const result = await rpc("setConversationUserProfileEnabled", { sessionId: sessionId, enabled: enabled, profileId: enabled ? (profileId || record.profileId) : undefined }, sessionId);
					if (refreshRef.current) refreshRef.current.invalidate();
					applyResult(result); setSaveNotice("已保存");
					notifyTavernDataChanged(["user-profile", "sessions"], "user-profile");
				} catch (err) { setError(String(err && err.message || err)); }
				finally { setBusy(false); }
			}
			function beginEdit() {
				if (!record || !record.confirmed) return;
				setInjectionText(String(record.confirmed.injectionText || ""));
				setEditing(true);
			}
			async function saveEdit() {
				if (!injectionText.trim() || busy) return;
				if (!await askConfirm("保存长期偏好修改？已开始的游戏会保留原来的内容，直到你主动更新。")) return;
				setBusy(true); setError(""); setSaveNotice("");
				if (refreshRef.current) refreshRef.current.invalidate();
				try {
					const result = await rpc("updateUserPreferenceProfile", { profileId: record.profileId, expectedRevision: record.confirmedRevision, summary: record.confirmed.summary, injectionText: injectionText }, sessionId);
					if (refreshRef.current) refreshRef.current.invalidate();
					applyResult(result);
					setEditing(false);
					notifyTavernDataChanged(["user-profile"], "user-profile");
				} catch (err) { setError(String(err && err.message || err)); }
				finally { setBusy(false); }
			}
			const profiles = record && record.profiles || [];
			const active = currentConversation && currentConversation.enabled ? profiles.find(function (item) { return item.id === (currentConversation.profileId || "default"); }) : null;
			const outdated = active && active.confirmedRevision > currentConversation.revision;
			const header = h("div", { className: "dsh-tavern-status-head" }, h("div", { className: "dsh-tavern-status-title" }, "长期偏好"));
			const gameControls = currentConversation ? h("section", { className: "dsh-tavern-profile-game", "aria-label": "当前游戏长期偏好" },
                    h("select", { className: "dsh-tavern-settings-select", "aria-label": "本局长期偏好", value: currentConversation.enabled ? currentConversation.profileId || "default" : "", disabled: busy || editing, onChange: function (event) { return toggleCurrent(Boolean(event.target.value), event.target.value); } },
                        h("option", { value: "" }, "不使用长期偏好"),
                        currentConversation.enabled && !profiles.some(function (item) { return item.id === currentConversation.profileId && item.hasConfirmed; }) ? h("option", { value: currentConversation.profileId || "default" }, "当前长期偏好（库中已不可用）") : null,
                        profiles.filter(function (item) { return item.hasConfirmed; }).map(function (item) { return h("option", { key: item.id, value: item.id }, item.name); })),
                    h("p", { className: "dsh-tavern-settings-desc" }, "选择后从下一轮生效；查看内容可核对本局使用的长期偏好。"),
                    currentConversation.enabled ? h("details", null, h("summary", null, "查看内容"), h("div", { className: "dsh-tavern-user-profile-text" }, currentConversation.content || "暂无长期偏好内容")) : null,
                    outdated ? h("div", { className: "dsh-tavern-profile-update" }, h("span", null, "长期偏好已修改，这局仍使用修改前的内容。"), h("button", { className: "dsh-tavern-btn", disabled: busy || editing, onClick: function () { toggleCurrent(true, active.id); } }, "更新到当前游戏")) : null
                ) : null;
			if (props.conversationOnly) return h("section", { className: "dsh-local-profile dsh-local-field", "aria-label": "本局长期偏好" }, h("div", { className: "dsh-local-label" }, "长期偏好"), record ? gameControls : h("p", null, "正在读取长期偏好…"), error ? h("p", { role: "alert" }, error) : h("span", { role: "status", className: "dsh-local-feedback" }, busy ? "保存中…" : saveNotice));
			const controls = record ? h("div", { className: "dsh-tavern-profile-controls" },
				h("section", { className: "dsh-tavern-profile-default" }, h("label", { htmlFor: "tavern-profile-default" }, "默认长期偏好"), h("select", { id: "tavern-profile-default", value: record.defaultProfileId || "", disabled: busy || editing, onChange: function (event) { manageProfile("default", event.target.value); } }, h("option", { value: "" }, "不启用"), profiles.filter(function (item) { return item.hasConfirmed; }).map(function (item) { return h("option", { key: item.id, value: item.id }, item.name); })), h("small", null, "用于新开的游戏和卡片会话，已有会话保留原偏好。")),
				h("section", { className: "dsh-tavern-profile-library" }, h("div", { className: "dsh-tavern-profile-section-title" }, "长期偏好库"), h("div", { className: "dsh-tavern-profile-library-bar" }, h("select", { "aria-label": "查看长期偏好", value: record.profileId, disabled: busy || editing, onChange: function (event) { manageProfile("select", event.target.value); } }, profiles.map(function (item) { return h("option", { key: item.id, value: item.id }, item.name); })), h("button", { className: "dsh-tavern-btn", disabled: busy || editing, onClick: function () { manageProfile("create"); } }, "新建"), h("button", { className: "dsh-tavern-btn", disabled: busy || editing, onClick: function () { manageProfile("rename", record.profileId); } }, "重命名")), h("small", null, "在这里查看和编辑，不会改变游戏使用的长期偏好。"))
			) : null;
			if (record === null) return h("div", { className: "dsh-tavern-user-profile" }, header, h("div", { className: "dsh-tavern-user-profile-body" }, error ? h("div", { className: "dsh-card-error" }, error) : h("div", { className: "dsh-tavern-status-empty" }, "正在读取长期偏好…")));
			if (!record.hasConfirmed) return h("div", { className: "dsh-tavern-user-profile" }, header, controls,
				h("div", { className: "dsh-tavern-user-profile-body" },
					error ? h("div", { className: "dsh-card-error" }, error) : null,
					h("div", { className: "dsh-tavern-status-empty" }, record.hasDraft ? "已有未确认草案，可交给卡片 Agent 继续核对。" : "通过分批访谈建立长期游玩与写作偏好。"),
					h("div", { className: "dsh-tavern-user-profile-actions" }, h("button", { className: "dsh-tavern-script-primary", onClick: openAgentTask }, record.hasDraft ? "继续核对长期偏好" : "开始建立长期偏好"))
			));
			const confirmed = record.confirmed || {};
			return h("div", { className: "dsh-tavern-user-profile" }, header, controls,
				h("div", { className: "dsh-tavern-user-profile-body" },
					error ? h("div", { className: "dsh-card-error" }, error) : null,
					record.hasDraft ? h("div", { className: "dsh-tavern-extension-note" }, "有待确认的修改；当前仍使用已保存的长期偏好。") : null,
					editing ? h("div", { className: "dsh-tavern-user-profile-editor" },
						h("div", { className: "dsh-tavern-status-label", style: { marginTop: "14px" } }, "长期偏好内容"),
						h("textarea", { value: injectionText, onChange: function (event) { setInjectionText(event.target.value); } }),
						h("div", { className: "dsh-tavern-user-profile-meta" }, "保存到长期偏好库，不会自动改变正在玩的游戏。"),
						h("div", { className: "dsh-tavern-user-profile-actions" },
							h("button", { className: "dsh-tavern-script-primary", disabled: busy || !injectionText.trim(), onClick: saveEdit }, "保存并确认修改"),
							h("button", { className: "dsh-tavern-btn", disabled: busy, onClick: function () { setEditing(false); } }, "取消")
						)
					) : h(React.Fragment, null,
						h("div", { className: "dsh-tavern-status-label", style: { marginTop: "14px" } }, "长期偏好内容"),
						h("div", { className: "dsh-tavern-user-profile-text" }, String(confirmed.injectionText || "")),
						h("div", { className: "dsh-tavern-user-profile-actions" },
							h("button", { className: "dsh-tavern-script-primary", onClick: beginEdit }, "直接修改"),
							h("button", { className: "dsh-tavern-btn", onClick: openAgentTask }, "交给卡片 Agent 调查/修改")
						)
					)
			));
		}

		function createUserPreferenceProfileFeatureModule() {
			function register(input) {
				const ctx = input.ctx;
				return ctx.effect(() => ctx.betterSidebar.registerTab({
					id: "dsh-tavern:user-profile",
					title: "长期偏好",
					order: 3,
					single: true,
					component: UserPreferenceProfileTab
				}), "dsh-tavern: Better Sidebar user profile tab");
			}
			return Object.freeze({ register: register });
		}
		const userPreferenceProfileFeature = createUserPreferenceProfileFeatureModule();

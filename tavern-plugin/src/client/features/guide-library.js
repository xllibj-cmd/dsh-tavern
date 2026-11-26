        function MobileGuideInterviewPanel({ sessionId, onSaved }) {
            const h = React.createElement;
            const askConfirm = useTavernConfirm(sessionId);
            const [interview, setInterview] = React.useState(null);
            const [answers, setAnswers] = React.useState([]);
            const [busy, setBusy] = React.useState(false);
            const [error, setError] = React.useState("");
            const [notice, setNotice] = React.useState("");
            async function interviewAction(action, payload = {}) {
                if (busy) return;
                setBusy(true); setError(""); setNotice("");
                try {
                    const result = await rpc("mobilePreferenceInterview", { action, id: interview?.id, version: interview?.version, ...payload }, "interview");
                    setInterview(result.interview || null);
                    setAnswers((result.interview?.questions || []).map(() => ""));
                    if (result.interview?.id) localStorage.setItem("dsh-tavern.mobile-guide-interview", result.interview.id);
                    if (result.item) { setNotice("已保存到 Guide 库。"); if (onSaved) await onSaved(); }
                } catch (err) { setError(String(err.message || err)); }
                finally { setBusy(false); }
            }
            React.useEffect(() => {
                let active = true;
                (async function () {
                    const id = localStorage.getItem("dsh-tavern.mobile-guide-interview");
                    if (!id || !active) return;
                    try {
                        const result = await rpc("readMobileGuidanceInterview", { id }, "interview");
                        if (active && result.interview?.purpose === "guide") setInterview(result.interview);
                        else localStorage.removeItem("dsh-tavern.mobile-guide-interview");
                    } catch (_error) { localStorage.removeItem("dsh-tavern.mobile-guide-interview"); }
                })();
                return () => { active = false; };
            }, []);
            return h("section", { className: "dsh-tavern-profile-game", "aria-label": "AI Guide 访谈" },
                h("div", { className: "dsh-tavern-profile-section-title" }, "AI访谈建立Guide"),
                error ? h("p", { role: "alert" }, error) : null,
                notice ? h("p", { role: "status" }, notice) : null,
                !interview ? h(React.Fragment, null, h("p", { className: "dsh-tavern-settings-desc" }, "每轮最多三个问题；可跳过、暂停或停止。草案只有你确认后才会保存到 Guide 库。"), h("button", { className: "dsh-tavern-script-primary", disabled: busy, onClick: () => interviewAction("start", { purpose: "guide" }) }, "开始访谈")) : null,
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
                    h("p", { className: "dsh-tavern-settings-desc" }, "请核对草案；确认后保存为新的 Guide 方案，不会自动加载到当前游戏。"),
                    h("div", { className: "dsh-tavern-user-profile-text" }, "名称：" + interview.draft.name + "\n\n" + interview.draft.guides.map((text, index) => (index + 1) + ". " + text).join("\n")),
                    h("div", { className: "dsh-tavern-profile-actions" },
                        h("button", { className: "dsh-tavern-script-primary", disabled: busy, onClick: async function () { if (await askConfirm("确认保存这份Guide草案？")) await interviewAction("confirm", { confirmation: "确认保存用户画像" }) } }, "确认保存"),
                        h("button", { className: "dsh-tavern-btn", disabled: busy, onClick: () => interviewAction("continue") }, "继续修改"))) : null,
                interview?.phase === "completed" ? h("p", { className: "dsh-tavern-settings-desc" }, "访谈已保存到 Guide 库。") : null);
        }

        function GuideLibraryTab(props) {
            const h = React.createElement;
            const sessionId = props.scope?.sessionId;
            const [editing, setEditing] = React.useState(null);
            const [drafts, setDrafts] = React.useState([]);
            const [items, setItems] = React.useState(null);
            const [busy, setBusy] = React.useState(false);
            const [notice, setNotice] = React.useState("");
            const [error, setError] = React.useState("");
            const askConfirm = useTavernConfirm(sessionId);
            async function refresh() {
                setError("");
                try { setItems((await rpc("listGuideLibrary", {}, sessionId)).items); }
                catch (err) { setError(String(err.message || err)); }
            }
            React.useEffect(() => {
                refresh();
                const onData = event => { if (tavernDataChangeAffects(event, ["guide-library"], "guide-library")) refresh(); };
                window.addEventListener("dsh-tavern-data-changed", onData);
                return () => window.removeEventListener("dsh-tavern-data-changed", onData);
            }, [sessionId]);
            async function load(item) {
                setBusy(true); setError(""); setNotice("");
                try {
                    await rpc("loadGuideLibrary", { id: item.id, ...(tavernHarmonyBasic() ? { expected: { name: item.name, guides: item.guides } } : {}) }, sessionId);
                    liveTavernView.invalidate(sessionId);
                    setNotice("已加载到本局，保留已有指导并跳过重复内容。");
                } catch (err) {
                    if (err?.code === "MOBILE_GUIDANCE_STALE") {
                        await refresh(); setError("Guide 方案或本局已变化，请核对后重新加载。");
                    } else setError(String(err.message || err));
                }
                finally { setBusy(false); }
            }
            async function update(item, patch) {
                setBusy(true); setError(""); setNotice("");
                try {
                    await rpc("updateGuideLibrary", { id: item.id, expected: item, ...patch }, sessionId);
                    setEditing(null); await refresh();
                    notifyTavernDataChanged(["guide-library"], "guide-library");
                    setNotice("已保存到 Guide 库，已加载到游戏的指导不变。");
                } catch (err) { setError(String(err.message || err)); }
                finally { setBusy(false); }
            }
            async function remove(item) {
                if (!await askConfirm("删除 Guide 方案“" + item.name + "”吗？\n已加载到游戏的指导不受影响。")) return;
                setBusy(true); setError(""); setNotice("");
                try {
                    await rpc("deleteGuideLibrary", { id: item.id, expected: item }, sessionId);
                    await refresh();
                    notifyTavernDataChanged(["guide-library"], "guide-library");
                    setNotice("已从 Guide 库删除该方案。");
                } catch (err) { setError(String(err.message || err)); }
                finally { setBusy(false); }
            }
            async function rename(item) {
                const name = await askTavernText({ title: "重命名 Guide 方案", initialValue: item.name, maxLength: 80 });
                if (name && name !== item.name) await update(item, { name });
            }
            return h("div", { className: "dsh-tavern-user-profile" },
                h("div", { className: "dsh-tavern-status-head" }, h("div", { className: "dsh-tavern-status-title" }, "Guide 库"), h("button", { className: "dsh-tavern-btn", disabled: busy, onClick: refresh }, "刷新")),
                h("div", { className: "dsh-tavern-user-profile-body" },
                    h("p", { className: "dsh-tavern-settings-desc" }, "Guide 会注入模型上下文，用来引导剧情走向和文风。在酒馆状态中保存本局 Guide，在这里选择方案加载。加载会追加到本局，不替换已有指导。"),
                    tavernHarmonyBasic() ? h(MobileGuideInterviewPanel, { sessionId, onSaved: refresh }) : null,
                    error ? h("p", { role: "alert" }, error) : null,
                    notice ? h("p", { role: "status" }, notice) : null,
                    items === null ? h("p", null, "正在读取Guide 库…") : !items.length ? h("p", { className: "dsh-tavern-status-empty" }, "暂无方案。可在酒馆状态的指导区域保存本局 Guide。") : items.map(item =>
                        h("section", { key: item.id, className: "dsh-tavern-guide-library" },
                            h("div", { className: "dsh-tavern-guide-heading" }, h("h3", null, item.name), h("button", { className: "dsh-tavern-btn", disabled: busy || !!editing, onClick: () => rename(item) }, "重命名")),
                            editing?.id === item.id ? null : h("details", null, h("summary", null, "查看指导（" + item.guides.length + " 条）"), item.guides.map((text, index) => h("p", { key: index, className: "dsh-tavern-guide-text" }, text))),
                            editing?.id === item.id ? h("div", { className: "dsh-tavern-guide-editor" },
                                h("p", { className: "dsh-tavern-settings-desc" }, "可增加、删除或修改 Guide，点击保存修改后生效。"),
                                drafts.map((text, index) => h("div", { key: index },
                                    h("label", null, "Guide " + (index + 1), h("textarea", { className: "dsh-tavern-regen-input", rows: 3, value: text, maxLength: 2000, disabled: busy, onChange: event => setDrafts(drafts.map((value, n) => n === index ? event.target.value : value)) })),
                                    h("button", { className: "dsh-tavern-btn", disabled: busy, onClick: () => setDrafts(drafts.filter((_, n) => n !== index)) }, "删除这条 Guide"))),
                                h("div", { className: "dsh-tavern-guide-actions" },
                                    h("button", { className: "dsh-tavern-btn", disabled: busy || drafts.length >= 20, onClick: () => setDrafts([...drafts, ""]) }, "添加 Guide"),
                                    h("button", { className: "dsh-tavern-btn", disabled: busy || !drafts.length || drafts.some(text => !text.trim()), onClick: () => update(editing, { guides: drafts }) }, "保存修改"),
                                    h("button", { className: "dsh-tavern-btn", disabled: busy, onClick: () => setEditing(null) }, "取消"))) : h("div", { className: "dsh-tavern-guide-actions" },
                                h("button", { className: "dsh-tavern-btn primary", disabled: busy || !!editing || !sessionId, onClick: () => load(item) }, "加载到本局"),
                                h("button", { className: "dsh-tavern-btn", disabled: busy || !!editing, onClick: () => { setEditing(item); setDrafts([...item.guides]); setError(""); setNotice(""); } }, "修改"),
                                h("button", { className: "dsh-tavern-btn danger", disabled: busy || !!editing, onClick: () => remove(item) }, "删除方案"))))));
        }

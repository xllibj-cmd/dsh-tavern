// Shared explicit migration surface. Mounting only queries status; never migrates.
function createStorageMigrationComponent(React, call, options) {
 return function TavernStorageMigration(props) {
            const lifetime = React.useRef(0), acting = React.useRef(false), currentBusy = React.useRef(props.busy);
            currentBusy.current = props.busy;
            React.useEffect(() => { lifetime.current++; return () => { lifetime.current++; }; }, [props.sessionId]);
            const [state, setState] = React.useState(null);
            const [error, setError] = React.useState("");
            const [started, setStarted] = React.useState(false);
            const [requestBusy, setRequestBusy] = React.useState(false);
            const [refresh, setRefresh] = React.useState(0);
            React.useEffect(function () {
                let disposed = false, timer;
                async function read() {
                    try {
                        const next = await call("getStorageMigration", {sessionId:props.sessionId});
                        if (disposed) return;
                        setState(next); setError("");
                        if (next.phase === "running") timer = setTimeout(read, 1000);
                        else if (next.phase === "completed" && started) options.invalidate?.(props.sessionId);
                    } catch (err) { if (!disposed) setError(String(err.message || err)); }
                }
                read();
                return function () { disposed = true; clearTimeout(timer); };
            }, [props.sessionId, refresh, started]);
            async function migrate() {
                if (acting.current || requestBusy || props.busy || state?.phase === "running") return;
                acting.current = true;
                const ticket = lifetime.current;
                setRequestBusy(true); setError("");
                try {
                    if (!await options.confirm("确认迁移本局旧存档？大存档读取、转换和校验可能耗时，期间请勿关闭或重启酒馆。旧文件和历史版本保留，不删除旧数据；迁移后新进度仅写入新版存档。此操作不会调用模型。")) return;
                    if (ticket !== lifetime.current || currentBusy.current) return;
                    await call("migrateStorage", {sessionId:props.sessionId});
                    if (ticket !== lifetime.current) return;
                    setStarted(true); setRefresh(value => value + 1);
                } catch (err) { if (ticket === lifetime.current) setError(String(err.message || err)); }
                finally { acting.current = false; if (ticket === lifetime.current) setRequestBusy(false); }
            }
            if (!state && !error || state?.format === "native" && !started) return null;
            const h = React.createElement;
            const busy = requestBusy || state?.phase === "running";
            const complete = state?.format === "native" && state.phase === "completed";
            const stage = {reading:"正在读取旧存档…",converting:"正在转换并读回存档…",verifying:"正在校验并切换存档…"}[state?.stage] || "正在迁移…";
            return h("section", {className:"dsh-tavern-status-section", "aria-label":"存档格式"},
                h("div", {className:"dsh-tavern-status-label"}, "存档格式"),
                h("div", {className:"dsh-tavern-status-empty"}, !state ? "尚未读取存档格式，未执行迁移。" : complete ? "已迁移为新版存档，旧文件和历史版本已保留。" : "本局使用旧格式。迁移后使用新版存储，剧情、变量和历史版本保留。旧文件也会保留，但不包含迁移后的新进度。"),
                busy ? h("div", {role:"status"}, stage + " 大存档可能需要较长时间，暂时不要关闭或重启酒馆。") : null,
                error || state?.phase === "failed" ? h("div", {className:"dsh-card-error",role:"alert"}, error || state.error) : null,
                !state ? h("button", {className:"dsh-tavern-btn",onClick:()=>setRefresh(value=>value+1)}, "重新检查存档格式") :
                !complete ? h("button", {type:"button",className:"dsh-tavern-btn",disabled:busy || props.busy,onClick:migrate}, busy ? "迁移中…" : error || state.phase === "failed" ? "重试迁移" : "迁移旧存档") : null,
                !busy && props.busy && !complete ? h("div", {className:"dsh-tavern-status-empty"}, "请等待本轮游玩和后台结算完成后再迁移。") : null
            );
        };
}

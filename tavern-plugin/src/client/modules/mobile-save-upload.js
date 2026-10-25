// The browser streams the user-selected File. Progress is byte-based, never a
// fabricated percentage; no base64 expansion or arbitrary URL is accepted.
function uploadMobileSaveFile({ ticket, file, progress, signal, Xhr = XMLHttpRequest }) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ticket) ||
        !Number.isSafeInteger(file?.size) || file.size < 0 || file.size > 50 * 1024 * 1024) {
        return Promise.reject(new Error("备份票据或文件大小无效"));
    }
    return new Promise((resolve, reject) => {
        const xhr = new Xhr();
        let settled = false;
        const finish = (error, value) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener("abort", abort);
            xhr.onload = xhr.onerror = xhr.onabort = xhr.ontimeout = null;
            xhr.upload.onprogress = null;
            error ? reject(error) : resolve(value);
        };
        const abort = () => { xhr.abort(); finish(new Error("已取消备份上传")); };
        if (signal?.aborted) { finish(new Error("已取消备份上传")); return; }
        xhr.open("POST", "/api/dsh-tavern/mobile-save/upload/" + ticket);
        xhr.withCredentials = true;
        xhr.timeout = 180000;
        xhr.responseType = "json";
        xhr.setRequestHeader("Content-Type", "application/octet-stream");
        xhr.upload.onprogress = event => progress?.({ bytes: event.loaded, ...(event.lengthComputable ? { total: event.total } : {}) });
        xhr.onload = () => {
            const value = xhr.response;
            if (xhr.status !== 200 || value?.ok !== true) finish(new Error(value?.errorCode || "备份上传未完成"));
            else finish(null, value.transfer);
        };
        xhr.onerror = () => finish(new Error("备份上传连接中断"));
        xhr.onabort = () => finish(new Error("已取消备份上传"));
        xhr.ontimeout = () => finish(new Error("备份上传超时"));
        signal?.addEventListener("abort", abort, { once: true });
        try { xhr.send(file); } catch { finish(new Error("备份上传未完成")); }
    });
}
export { uploadMobileSaveFile };

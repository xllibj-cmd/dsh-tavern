/**
 * One durable slot, owned by one factory at a time (adapters supply any cross-tab lock).
 * read() -> record|null; write(record) must durably finish before resolving.
 * Terminal clear uses write(null, expectedRequestId): adapters must atomically clear
 * only that request (or delete its per-request key). A reload also skips stale owners.
 * Cross-tab preparation/ownership locking belongs to adapters/integration.
 * send({requestId,kind,target,payload}, sessionId) and
 * query({requestId}, sessionId) -> {command:{requestId,status,...},view?}|null.
 * id() must return a fresh, globally unique string, including across restarts.
 * No work starts on construction. restore() only reads; recover()/retry() only query.
 * resubmitOriginal() is an explicit user action: query first, then resend the exact
 * persisted envelope for unknown or an adapter-approved planned command,
 * never minting a new ID.
 * Transport/storage/protocol errors reject without intentionally clearing the slot.
 */
function createDialogueOutbox({ read, write, send, query, id, canResumePlanned }) {
    // Serialize this owner's operations, including reads and terminal acknowledgements.
    let tail = Promise.resolve();
    const usedIds = new Set();
    function enqueue(operation) {
        const result = tail.then(operation);
        tail = result.catch(function () {});
        return result;
    }
    function snapshot(value) {
        const ancestors = new Set();
        function validate(item) {
            if (item === null || typeof item === "string" || typeof item === "boolean") return;
            if (typeof item === "number" && Number.isFinite(item)) return;
            if (typeof item !== "object" || ancestors.has(item) ||
                (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) ||
                Object.getOwnPropertySymbols(item).length) {
                throw new Error("Dialogue command must contain only JSON data");
            }
            ancestors.add(item);
            if (Array.isArray(item)) {
                for (let index = 0; index < item.length; index++) validate(item[index]);
            } else {
                Object.keys(item).forEach(function (key) { validate(item[key]); });
            }
            ancestors.delete(item);
        }
        validate(value);
        return JSON.parse(JSON.stringify(value));
    }
    function canonical(value) {
        if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
        if (value && typeof value === "object") {
            return "{" + Object.keys(value).sort().map(function (key) {
                return JSON.stringify(key) + ":" + canonical(value[key]);
            }).join(",") + "}";
        }
        return JSON.stringify(value);
    }
    function commandOf(value) {
        if (!value || typeof value.sessionId !== "string" || !value.sessionId ||
            typeof value.kind !== "string" || !value.kind ||
            value.target === undefined || value.payload === undefined) {
            throw new Error("Invalid dialogue command");
        }
        return snapshot({ sessionId: value.sessionId, kind: value.kind, target: value.target, payload: value.payload });
    }
    async function load() {
        const value = await read();
        if (value == null) return null;
        if (typeof value.requestId !== "string" || !value.requestId) throw new Error("Invalid outbox requestId");
        const record = { requestId: value.requestId, ...commandOf(value) };
        usedIds.add(record.requestId);
        return record;
    }
    async function accept(record, response) {
        if (response == null) return { command: { requestId: record.requestId, status: "pending" } };
        const command = response.command;
        if (!command || command.requestId !== record.requestId ||
            !["received", "running", "committed", "projecting", "completed", "failed", "interrupted"].includes(command.status)) {
            throw new Error("Mismatched or invalid dialogue command response");
        }
        if (["completed", "failed", "interrupted"].includes(command.status)) {
            const current = await load();
            if (current && current.requestId === record.requestId) await write(null, record.requestId);
        }
        return response;
    }
    async function lookup(record) {
        if (!record) return null;
        return accept(record, await query({ requestId: record.requestId }, record.sessionId));
    }
    function submit(input) {
        // Capture caller-owned data before the first asynchronous boundary.
        let command;
        try { command = commandOf(input); }
        catch (error) { return Promise.reject(error); }
        return enqueue(async function () {
            const pending = await load();
            if (pending) {
                if (canonical(commandOf(pending)) !== canonical(command)) {
                    throw new Error("A different dialogue command is pending");
                }
                return lookup(pending);
            }
            const requestId = await id();
            if (typeof requestId !== "string" || !requestId || usedIds.has(requestId)) {
                throw new Error("Dialogue requestId must be fresh and unique");
            }
            usedIds.add(requestId);
            const record = { requestId, ...command };
            await write(snapshot(record));
            const envelope = snapshot({ requestId, kind: record.kind, target: record.target, payload: record.payload });
            return accept(record, await send(envelope, record.sessionId));
        });
    }
    // An explicit user action, never called from restore/recover/retry/submit.
    function resubmitOriginal(expectedRequestId) {
        return enqueue(async function () {
            const record = await load();
            if (!record || expectedRequestId && record.requestId !== expectedRequestId) return null;
            const response = await query({ requestId: record.requestId }, record.sessionId);
            if (response !== null && !canResumePlanned?.(response, record)) return accept(record, response);
            const current = await load();
            if (!current || canonical(current) !== canonical(record)) {
                throw new Error("Dialogue outbox ownership changed during query");
            }
            const envelope = snapshot({ requestId: record.requestId, kind: record.kind, target: record.target, payload: record.payload });
            return accept(record, await send(envelope, record.sessionId));
        });
    }
    function restore() { return enqueue(load); }
    function recover(expectedRequestId) {
        return enqueue(async function () {
            const record = await load();
            return record && (!expectedRequestId || record.requestId === expectedRequestId) ? lookup(record) : null;
        });
    }
    return { submit, restore, recover, retry: recover, resubmitOriginal };
}

export { createDialogueOutbox };

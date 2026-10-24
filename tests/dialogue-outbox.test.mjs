import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { createDialogueOutbox } from '../tavern-plugin/src/client/modules/dialogue-outbox.js';

const command = { sessionId: 'session-a', kind: 'submit', target: { revision: 3 }, payload: { text: 'hello' } };
const record = { requestId: 'request-1', ...command };
const reply = (status, requestId = 'request-1') => ({ command: { requestId, status } });
function fixture(overrides = {}) {
    let value = null;
    const events = [];
    const adapters = {
        read: async () => value === null ? null : structuredClone(value),
        write: async (next, expectedRequestId) => {
            if (next === null && value?.requestId !== expectedRequestId) return;
            events.push(['write', structuredClone(next)]);
            value = structuredClone(next);
        },
        send: async (envelope, sessionId) => { events.push(['send', envelope, sessionId]); return reply('running'); },
        query: async (identity, sessionId) => { events.push(['query', identity, sessionId]); return null; },
        id: () => 'request-1',
        ...overrides,
    };
    return { adapters, events, pending: () => value, make: () => createDialogueOutbox(adapters) };
}

test('persists the exact durable command before sending the protocol envelope', async () => {
    const f = fixture();
    assert.deepEqual(await f.make().submit(command), reply('running'));
    assert.deepEqual(f.pending(), record);
    assert.deepEqual(f.events, [
        ['write', record],
        ['send', { requestId: 'request-1', kind: 'submit', target: { revision: 3 }, payload: { text: 'hello' } }, 'session-a'],
    ]);
});

test('lost response survives restart: restore is read-only, retries and identical submits query only', async () => {
    const f = fixture({ send: async () => { throw new Error('response lost'); } });
    await assert.rejects(f.make().submit(command), /response lost/);
    const restarted = f.make();
    assert.deepEqual(await restarted.restore(), record);
    assert.equal(f.events.length, 1);
    for (const run of [() => restarted.recover(), () => restarted.retry(), () => restarted.submit(command)]) {
        assert.deepEqual(await run(), reply('pending'));
        assert.deepEqual(f.pending(), record);
    }
    assert.deepEqual(f.events.slice(1), Array(3).fill(['query', { requestId: 'request-1' }, 'session-a']));
    for (const changed of [ { payload: { text: 'changed' } }, { target: { revision: 4 } }, { kind: 'replace' }, { sessionId: 'session-b' } ]) {
        await assert.rejects(restarted.submit({ ...command, ...changed }), /pending/i);
        assert.deepEqual(f.pending(), record);
    }
});

for (const status of ['received', 'running', 'committed', 'projecting', 'completed', 'failed', 'interrupted']) {
    test(`${status}: only a matching terminal acknowledgement clears the slot`, async () => {
        const response = { command: { requestId: 'request-1', status, resultId: 'result-1', error: 'detail' }, view: { revision: 4 } };
        const f = fixture({ send: async () => response });
        assert.deepEqual(await f.make().submit(command), response);
        assert.deepEqual(f.pending(), ['completed', 'failed', 'interrupted'].includes(status) ? null : record);
    });
}

test('query completes the original command, while mismatched and invalid responses retain it', async () => {
    let response = reply('completed', 'other-request');
    const f = fixture({ query: async () => response });
    const box = f.make();
    await box.submit(command);
    for (const invalid of [response, {}, reply('mystery')]) {
        response = invalid;
        await assert.rejects(box.retry(), /invalid|mismatch/i);
        assert.deepEqual(f.pending(), record);
    }
    response = { ...reply('completed'), view: { text: 'saved result' } };
    assert.deepEqual(await box.recover(), response);
    assert.equal(f.pending(), null);
    assert.equal(await box.retry(), null);
});

test('a persistence failure prevents send; query failure and failed clear preserve retryability', async () => {
    const f = fixture({ write: async () => { throw new Error('disk full'); } });
    await assert.rejects(f.make().submit(command), /disk full/);
    assert.deepEqual(f.events, []);
    const g = fixture();
    const box = g.make();
    await box.submit(command);
    g.adapters.query = async () => { throw new Error('query offline'); };
    // A new owner picks up the new transport adapter, without changing persisted identity.
    await assert.rejects(g.make().recover(), /query offline/);
    assert.deepEqual(g.pending(), record);
    g.adapters.query = async () => reply('completed');
    g.adapters.write = async () => { throw new Error('clear failed'); };
    await assert.rejects(g.make().retry(), /clear failed/);
    assert.deepEqual(g.pending(), record);
});

test('concurrent submissions serialize: one send, identical query, different command rejected', async () => {
    const f = fixture();
    const box = f.make();
    const results = await Promise.allSettled([
        box.submit(command), box.submit(command), box.submit({ ...command, payload: { text: 'different' } }),
    ]);
    assert.deepEqual(results.map(result => result.status), ['fulfilled', 'fulfilled', 'rejected']);
    assert.deepEqual(f.events.map(event => event[0]), ['write', 'send', 'query']);
});

test('object key order does not change identity; callers cannot mutate captured commands', async () => {
    const f = fixture();
    const input = structuredClone(command);
    const box = f.make();
    const submitting = box.submit(input);
    input.payload.text = 'changed after submit';
    await submitting;
    const restored = await box.restore();
    restored.payload.text = 'changed returned record';
    assert.deepEqual(f.pending(), record);
    await box.submit({ payload: { text: 'hello' }, target: { revision: 3 }, kind: 'submit', sessionId: 'session-a' });
    assert.deepEqual(f.events.map(event => event[0]), ['write', 'send', 'query']);
});

test('a consumed id cannot be reused for another command after terminal completion', async () => {
    const f = fixture({ send: async () => reply('completed') });
    const box = f.make();
    await box.submit(command);
    await assert.rejects(box.submit({ ...command, payload: { text: 'new command' } }), /unique/);
    assert.equal(f.pending(), null);
    assert.equal(f.events.length, 2); // Persist and terminal clear only.
});

test('rejects non-JSON commands instead of silently changing their identity', async () => {
    const f = fixture();
    const box = f.make();
    for (const payload of [{ text: undefined }, { value: NaN }, { fn() {} }, { value: Infinity }]) {
        await assert.rejects(box.submit({ ...command, payload }), /JSON/);
    }
    assert.deepEqual(f.events, []);
});

test('disk-backed restart never resends even when the server does not know the original id', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'dialogue-outbox-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, 'outbox.json');
    await writeFile(path, 'null');
    let sends = 0;
    const queries = [];
    const persistence = {
        read: async () => JSON.parse(await readFile(path, 'utf8')),
        write: async value => writeFile(path, JSON.stringify(value)),
    };
    const first = createDialogueOutbox({
        ...persistence, id: () => 'request-1',
        send: async () => { sends++; throw new Error('connection lost'); },
        query: async () => { throw new Error('not expected'); },
    });
    await assert.rejects(first.submit(command), /connection lost/);
    assert.deepEqual(await persistence.read(), record);
    let response = null;
    const restarted = createDialogueOutbox({
        ...persistence,
        id: () => { throw new Error('must not generate a replacement id'); },
        send: async () => { sends++; throw new Error('must not resend'); },
        query: async (identity, sessionId) => { queries.push({ identity, sessionId }); return response; },
    });
    assert.deepEqual(await restarted.restore(), record);
    assert.equal(queries.length, 0);
    assert.deepEqual(await restarted.recover(), reply('pending'));
    assert.deepEqual(await restarted.retry(), reply('pending'));
    assert.deepEqual(await restarted.submit(command), reply('pending'));
    await assert.rejects(restarted.submit({ ...command, payload: { text: 'new' } }), /pending/i);
    assert.deepEqual(await persistence.read(), record);
    response = reply('interrupted');
    assert.deepEqual(await restarted.retry(), response);
    assert.equal(await persistence.read(), null);
    assert.equal(sends, 1);
    assert.deepEqual(queries, Array(4).fill({ identity: { requestId: 'request-1' }, sessionId: 'session-a' }));
});

test('classic browser include works with just the trailing named export removed and no effects on construction', async () => {
    const source = await readFile(new URL('../tavern-plugin/src/client/modules/dialogue-outbox.js', import.meta.url), 'utf8');
    const context = vm.createContext({});
    vm.runInContext(source.replace(/export\s*\{[^}]*\};?\s*$/, ''), context);
    assert.equal(typeof context.createDialogueOutbox, 'function');
    let calls = 0;
    const unexpected = () => { calls++; throw new Error('construction must be inert'); };
    const box = context.createDialogueOutbox({ read: unexpected, write: unexpected, send: unexpected, query: unexpected, id: unexpected });
    assert.deepEqual(Object.keys(box).sort(), ['recover', 'restore', 'resubmitOriginal', 'retry', 'submit']);
    assert.equal(calls, 0);
});

test('after completion a fresh id may send a changed payload', async () => {
    let sequence = 0;
    const sends = [];
    const f = fixture({
        id: () => `request-${++sequence}`,
        send: async envelope => { sends.push(envelope); return reply('completed', envelope.requestId); },
    });
    const box = f.make();
    await box.submit(command);
    await box.submit({ ...command, payload: { text: 'next' } });
    assert.deepEqual(sends.map(envelope => [envelope.requestId, envelope.payload.text]), [['request-1', 'hello'], ['request-2', 'next']]);
    assert.equal(f.pending(), null);
});

test('lost before acceptance: only explicit resubmitOriginal queries then sends the persisted identity', async () => {
    const f = fixture({ send: async () => { throw new Error('lost before accept'); } });
    await assert.rejects(f.make().submit(command), /lost before accept/);
    let ids = 0;
    f.adapters.id = () => { ids++; throw new Error('must retain original identity'); };
    f.adapters.send = async (envelope, sessionId) => {
        f.events.push(['explicit-send', envelope, sessionId]);
        return reply('received');
    };
    const box = f.make();
    await box.restore();
    await box.recover();
    await box.retry();
    await box.submit(command);
    assert.deepEqual(f.events.map(event => event[0]), ['write', 'query', 'query', 'query']);
    assert.deepEqual(await box.resubmitOriginal(), reply('received'));
    assert.deepEqual(f.events.slice(-2), [
        ['query', { requestId: 'request-1' }, 'session-a'],
        ['explicit-send', { requestId: 'request-1', kind: 'submit', target: { revision: 3 }, payload: { text: 'hello' } }, 'session-a'],
    ]);
    assert.deepEqual(f.pending(), record);
    assert.equal(ids, 0);
});

for (const source of ['send', 'query']) {
    test(`late terminal ${source} response does not clear a newer owner`, async () => {
        const newer = { ...record, requestId: 'request-2', payload: { text: 'new owner' } };
        const f = fixture();
        f.adapters[source] = async () => {
            await f.adapters.write(newer);
            return reply('completed');
        };
        const box = f.make();
        if (source === 'query') await box.submit(command);
        assert.deepEqual(await (source === 'query' ? box.retry() : box.submit(command)), reply('completed'));
        assert.deepEqual(f.pending(), newer);
        assert.ok(!f.events.some(event => event[0] === 'write' && event[1] === null));
    });
}

test('terminal clear passes expectedRequestId for atomic adapter CAS even if ownership changes after reload', async () => {
    let stored = null;
    let clearExpected;
    const newer = { ...record, requestId: 'request-2' };
    const box = createDialogueOutbox({
        read: async () => structuredClone(stored),
        write: async (value, expectedRequestId) => {
            if (value !== null) { stored = structuredClone(value); return; }
            clearExpected = expectedRequestId;
            // Another owner arrives between the factory reload and adapter CAS.
            stored = newer;
            if (stored?.requestId === expectedRequestId) stored = null;
        },
        id: () => 'request-1',
        send: async () => reply('completed'),
        query: async () => null,
    });
    await box.submit(command);
    assert.equal(clearExpected, 'request-1');
    assert.deepEqual(stored, newer);
});

for (const status of ['received', 'running', 'committed', 'projecting', 'completed', 'failed', 'interrupted']) {
    test(`explicit resubmitOriginal does not send when query reports ${status}`, async () => {
        let sends = 0;
        const f = fixture({
            send: async () => { sends++; throw new Error('lost response'); },
            query: async () => reply(status),
        });
        const box = f.make();
        await assert.rejects(box.submit(command), /lost response/);
        assert.deepEqual(await box.resubmitOriginal(), reply(status));
        assert.equal(sends, 1);
        assert.deepEqual(f.pending(), ['completed', 'failed', 'interrupted'].includes(status) ? null : record);
    });
}

test('explicit resubmitOriginal requires literal null, not a failed, missing or invalid query response', async () => {
    const f = fixture();
    await f.make().submit(command);
    for (const response of [undefined, {}, reply('completed', 'wrong-id'), reply('pending')]) {
        f.adapters.query = async () => response;
        const box = f.make();
        if (response === undefined) assert.deepEqual(await box.resubmitOriginal(), reply('pending'));
        else await assert.rejects(box.resubmitOriginal(), /invalid|mismatch/i);
        assert.deepEqual(f.pending(), record);
    }
    f.adapters.query = async () => { throw new Error('offline'); };
    await assert.rejects(f.make().resubmitOriginal(), /offline/);
    assert.equal(f.events.filter(event => event[0] === 'send').length, 1);
    assert.deepEqual(f.pending(), record);
    assert.equal(await fixture().make().resubmitOriginal(), null);
});

test('another lost response after explicit resend keeps identity; normal retry still only queries', async () => {
    let sends = 0;
    const f = fixture({ send: async () => { sends++; throw new Error('lost'); } });
    const box = f.make();
    await assert.rejects(box.submit(command), /lost/);
    await assert.rejects(box.resubmitOriginal(), /lost/);
    assert.deepEqual(f.pending(), record);
    assert.deepEqual(await box.retry(), reply('pending'));
    assert.deepEqual(await box.recover(), reply('pending'));
    assert.equal(sends, 2);
});

test('explicit resend refuses an ownership or payload change while its query was in flight', async () => {
    for (const changed of [null, { ...record, requestId: 'request-2' }, { ...record, payload: { text: 'changed' } }]) {
        const f = fixture();
        await f.make().submit(command);
        f.adapters.query = async () => { await f.adapters.write(changed, record.requestId); return null; };
        await assert.rejects(f.make().resubmitOriginal(), /ownership/i);
        assert.deepEqual(f.pending(), changed);
        assert.equal(f.events.filter(event => event[0] === 'send').length, 1);
    }
});

test('same-instance explicit resubmits serialize query and send, so the next query observes acceptance', async () => {
    const f = fixture({ send: async () => { throw new Error('not accepted'); } });
    await assert.rejects(f.make().submit(command), /not accepted/);
    let accepted = false;
    f.adapters.query = async () => {
        f.events.push(['explicit-query']);
        return accepted ? reply('received') : null;
    };
    f.adapters.send = async envelope => {
        f.events.push(['explicit-send', envelope.requestId]);
        accepted = true;
        return reply('received');
    };
    const box = f.make();
    assert.deepEqual(await Promise.all([box.resubmitOriginal(), box.resubmitOriginal()]), [reply('received'), reply('received')]);
    assert.deepEqual(f.events.slice(1), [['explicit-query'], ['explicit-send', 'request-1'], ['explicit-query']]);
    assert.deepEqual(f.pending(), record);
});

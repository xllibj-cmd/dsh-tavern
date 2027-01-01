'use strict';
const { performance } = require('node:perf_hooks');
const { randomUUID } = require('node:crypto');

// Backend readiness and a painted, connected browser are deliberately separate.
function createBootTrace({ bootId = randomUUID(), now = () => performance.now() } = {}) {
  const start = now();
  const stages = {};
  let active;
  let businessRequired = false;
  let frontend = { frontendReady: false };
  const snapshot = () => ({
    bootId,
    elapsedMs: Math.round(now() - start),
    stages: structuredClone(stages),
    businessReadyRequired: businessRequired,
    ...frontend,
  });
  return {
    stage(name) {
      const elapsedMs = Math.round(now() - start);
      if (active) stages[active].durationMs = elapsedMs - stages[active].startedMs;
      active = name;
      stages[name] = { startedMs: elapsedMs };
      return snapshot();
    },
    requireBusinessReadiness() {
      businessRequired = true;
    },
    acknowledge(value) {
      if (!value || value.bootId !== bootId) throw new Error('BOOT_ID_MISMATCH');
      if (value.mounted !== true) throw new Error('FRONTEND_NOT_MOUNTED');
      const states = ['connecting', 'connected', 'reconnecting', 'disconnected', 'failed'];
      if (!states.includes(value.state) || !Number.isSafeInteger(value.generation) || value.generation < 0)
        throw new Error('FRONTEND_STATE_INVALID');
      if (value.state === 'connected' && value.generation < 1) throw new Error('FRONTEND_GENERATION_MISSING');
      const elapsedMs = Math.round(now() - start);
      frontend = {
        ...frontend,
        mounted: true,
        connectionState: value.state,
        generation: value.generation,
        browserOnline: typeof value.browserOnline === 'boolean' ? value.browserOnline : null,
        businessReady: value.businessReady === true,
        frontendReady:
          value.state === 'connected' && value.generation > 0 && (!businessRequired || value.businessReady === true),
      };
      if (frontend.frontendReady) {
        frontend.frontendReadyMs = elapsedMs;
        frontend.firstFrontendReadyMs ??= elapsedMs;
      }
      return snapshot();
    },
    snapshot,
  };
}

function registerHostReadiness(context, trace, changed, capabilities = null) {
  const offInjection = context.on('webserver/index-inject', (table) => {
    table.push({ kind: 'global', name: '__DSH_HARMONY_BOOT_ID__', value: trace.snapshot().bootId });
    if (capabilities) table.push({ kind: 'global', name: '__DSH_HARMONY_CAPABILITIES__', value: capabilities });
  });
  // Exact Fetch routes use Connection's existing Host/Origin and cookie fence.
  // The shared /api interceptor belongs exclusively to the Typert Gateway.
  const offRpc = context.connection.fetch.register({
    path: '/api/harmony/ready',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      let envelope;
      try {
        envelope = await request.json();
      } catch {
        return new Response('', { status: 400 });
      }
      if (
        envelope?.type !== 'client-request' ||
        envelope.method !== 'harmony/ready' ||
        typeof envelope.rpcId !== 'string' ||
        envelope.rpcId.length > 128
      ) {
        return new Response('', { status: 400 });
      }
      let result;
      try {
        const timing = trace.acknowledge(envelope.payload);
        changed(timing);
        result = { ok: true, value: { bootId: timing.bootId, frontendReady: timing.frontendReady } };
      } catch (error) {
        result = { ok: false, error: { code: 'invalid-readiness', message: error.message, details: {} } };
      }
      return Response.json({ type: 'server-response', rpcId: envelope.rpcId, result });
    },
  });
  return async () => {
    offInjection();
    await offRpc();
  };
}
module.exports = { createBootTrace, registerHostReadiness };

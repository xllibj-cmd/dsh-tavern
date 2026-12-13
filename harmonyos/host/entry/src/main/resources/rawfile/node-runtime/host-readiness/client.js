window.__ModuleLoader__.load({
  id: 'dsh-harmony-host-readiness',
  factory(require) {
    const React = require('react');
    return {
      inject: ['connection', 'layout', 'slots'],
      apply(ctx) {
        function Readiness() {
          React.useEffect(() => {
            let disposed = false;
            let frame = 0;
            let painted = false;
            let pending = Promise.resolve();
            let last = '';
            let retryTimer = 0;
            let retryKey = '';
            let retries = 0;
            const retry = () => {
              if (disposed || retryTimer || retries >= 3) return;
              retryTimer = setTimeout(() => { retryTimer = 0; last = ''; publish(); }, 500 * (2 ** retries++));
            };
            const publish = () => {
              if (disposed || !painted) return;
              const state = ctx.connection.state.getSnapshot() || 'connecting';
              const generation = ctx.connection.generation.getSnapshot()?.id || 0;
              const value = { bootId: globalThis.__DSH_HARMONY_BOOT_ID__, mounted: true, state, generation,
                browserOnline: typeof navigator === 'undefined' ? null : navigator.onLine };
              const key = JSON.stringify(value);
              if (key === last) return;
              if (retryKey !== key) {
                retryKey = key; retries = 0;
                if (retryTimer) clearTimeout(retryTimer);
                retryTimer = 0;
              }
              last = key;
              // Preserve transition order. An old ack may never overwrite a newer state.
              pending = pending.then(async () => {
                if (disposed) return;
                const hostMode = globalThis.__DSH_HARMONY_CAPABILITIES__?.mode;
                const needsTavernCheck = hostMode === 'harmonyos-basic' || hostMode === 'harmonyos-phone' || hostMode === 'harmonyos-desktop';
                let businessReady = !needsTavernCheck;
                if (!businessReady && state === 'connected' && generation > 0) {
                  try {
                    const methods = hostMode === 'harmonyos-basic'
                      ? ['getMobileCapabilities', 'listCards', 'listSessions']
                      : ['listCards', 'listSessions'];
                    for (const method of methods) {
                      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
                        ? AbortSignal.timeout(8000) : undefined;
                      const response = await fetch('/api/dsh-tavern/' + method, {
                        method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}',
                        ...(signal ? { signal } : {})
                      });
                      const result = await response.json();
                      if (!response.ok || result.ok !== true) throw Error('TAVERN_BUSINESS_NOT_READY');
                      if (method === 'getMobileCapabilities' && result.capabilities?.mode !== 'harmonyos-basic') throw Error('TAVERN_MODE_MISMATCH');
                    }
                    businessReady = true;
                  } catch { console.error('[harmony-ready] Tavern business check failed'); }
                }
                if (disposed || ctx.connection.state.getSnapshot() !== state
                    || (ctx.connection.generation.getSnapshot()?.id || 0) !== generation) return;
                return ctx.connection.rpc.call('/api', 'harmony/ready', { ...value, businessReady });
              })
                .then(result => {
                  if (result && !result.ok) console.error('[harmony-ready] acknowledgment rejected');
                  if (result && state === 'connected' && (!result.ok || result.value?.frontendReady === false)) retry();
                })
                .catch(() => { last = ''; console.error('[harmony-ready] acknowledgment failed'); retry(); });
            };
            const offState = ctx.connection.state.subscribe(publish);
            const offGeneration = ctx.connection.generation.subscribe(publish);
            frame = requestAnimationFrame(() => {
              frame = requestAnimationFrame(() => { painted = true; publish(); });
            });
            return () => { disposed = true; cancelAnimationFrame(frame); if (retryTimer) clearTimeout(retryTimer); offState(); offGeneration(); };
          }, []);
          return null;
        }
        ctx.effect(() => ctx.slots.register({ name: 'shell.overlay', id: 'harmony-readiness' }, Readiness));
      }
    };
  }
});

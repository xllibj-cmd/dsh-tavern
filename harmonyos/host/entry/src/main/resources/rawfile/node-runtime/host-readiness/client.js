window.__ModuleLoader__.load({
  id: 'dsh-harmony-host-readiness',
  factory(require) {
    const React = require('react');
    function openHarmonyExternalUrl(rawUrl) {
      if (typeof rawUrl !== 'string') return false;
      const trimmed = rawUrl.trim();
      if (!/^https:\/\//i.test(trimmed) || trimmed.length > 4096) return false;
      try {
        window.location.assign('/__harmony_host__/open-external?url=' + encodeURIComponent(trimmed));
        return true;
      } catch {
        return false;
      }
    }
    function installHarmonyPopupBridge() {
      if (typeof window === 'undefined' || !globalThis.__DSH_HARMONY_BOOT_ID__) return;
      if (window.__dshHarmonyPopupBridgeInstalled) return;
      window.__dshHarmonyPopupBridgeInstalled = true;
      const originalOpen = typeof window.open === 'function' ? window.open.bind(window) : null;
      window.open = function harmonyOpen(url, target, features) {
        const text = url == null ? '' : String(url).trim();
        if (text === '' || text === 'about:blank') {
          const proxy = {
            closed: false,
            opener: null,
            close() {
              proxy.closed = true;
            },
            focus() {},
            location: {
              href: 'about:blank',
              replace(nextUrl) {
                if (proxy.closed) return;
                proxy.location.href = String(nextUrl || '');
                openHarmonyExternalUrl(proxy.location.href);
              },
              assign(nextUrl) {
                proxy.location.replace(nextUrl);
              },
            },
          };
          return proxy;
        }
        if (/^https:\/\//i.test(text)) {
          openHarmonyExternalUrl(text);
          return null;
        }
        return originalOpen ? originalOpen(url, target, features) : null;
      };
    }
    installHarmonyPopupBridge();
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
            let reconnectTimer = 0;
            let autoReconnects = 0;
            const isLocalHost =
              typeof window !== 'undefined' &&
              Boolean(globalThis.__DSH_HARMONY_BOOT_ID__) &&
              (window.location?.hostname === '127.0.0.1' || window.location?.hostname === 'localhost');
            const scheduleLocalReconnect = () => {
              if (disposed || !isLocalHost || reconnectTimer || autoReconnects >= 3) return;
              if (typeof ctx.connection.reconnect !== 'function') return;
              const delay = autoReconnects === 0 ? 50 : autoReconnects === 1 ? 1000 : 3000;
              autoReconnects++;
              reconnectTimer = setTimeout(() => {
                reconnectTimer = 0;
                if (disposed) return;
                if (ctx.connection.state.getSnapshot() === 'disconnected') {
                  try {
                    ctx.connection.reconnect();
                  } catch {
                    // Best effort: the readiness probe retries on its own.
                  }
                }
              }, delay);
            };
            const retry = () => {
              if (disposed || retryTimer || retries >= 3) return;
              retryTimer = setTimeout(
                () => {
                  retryTimer = 0;
                  last = '';
                  publish();
                },
                500 * 2 ** retries++,
              );
            };
            const publish = () => {
              if (disposed || !painted) return;
              const state = ctx.connection.state.getSnapshot() || 'connecting';
              if (state === 'connected') {
                autoReconnects = 0;
                if (reconnectTimer) {
                  clearTimeout(reconnectTimer);
                  reconnectTimer = 0;
                }
              } else if (state === 'disconnected') {
                scheduleLocalReconnect();
              }
              const generation = ctx.connection.generation.getSnapshot()?.id || 0;
              const value = {
                bootId: globalThis.__DSH_HARMONY_BOOT_ID__,
                mounted: true,
                state,
                generation,
                browserOnline: typeof navigator === 'undefined' ? null : navigator.onLine,
              };
              const key = JSON.stringify(value);
              if (key === last) return;
              if (retryKey !== key) {
                retryKey = key;
                retries = 0;
                if (retryTimer) clearTimeout(retryTimer);
                retryTimer = 0;
              }
              last = key;
              // Preserve transition order. An old ack may never overwrite a newer state.
              pending = pending
                .then(async () => {
                  if (disposed) return;
                  const hostMode = globalThis.__DSH_HARMONY_CAPABILITIES__?.mode;
                  const needsTavernCheck =
                    hostMode === 'harmonyos-basic' ||
                    hostMode === 'harmonyos-phone' ||
                    hostMode === 'harmonyos-desktop';
                  let businessReady = !needsTavernCheck;
                  if (!businessReady && state === 'connected' && generation > 0) {
                    try {
                      const methods =
                        hostMode === 'harmonyos-basic'
                          ? ['getMobileCapabilities', 'listCards', 'listSessions']
                          : ['listCards', 'listSessions'];
                      for (const method of methods) {
                        const signal =
                          typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
                            ? AbortSignal.timeout(8000)
                            : undefined;
                        const response = await fetch('/api/dsh-tavern/' + method, {
                          method: 'POST',
                          credentials: 'same-origin',
                          headers: { 'content-type': 'application/json' },
                          body: '{}',
                          ...(signal ? { signal } : {}),
                        });
                        const result = await response.json();
                        if (!response.ok || result.ok !== true) throw Error('TAVERN_BUSINESS_NOT_READY');
                        if (method === 'getMobileCapabilities' && result.capabilities?.mode !== 'harmonyos-basic')
                          throw Error('TAVERN_MODE_MISMATCH');
                      }
                      businessReady = true;
                    } catch {
                      console.error('[harmony-ready] Tavern business check failed');
                    }
                  }
                  if (
                    disposed ||
                    ctx.connection.state.getSnapshot() !== state ||
                    (ctx.connection.generation.getSnapshot()?.id || 0) !== generation
                  )
                    return;
                  return ctx.connection.rpc.call('/api', 'harmony/ready', { ...value, businessReady });
                })
                .then((result) => {
                  if (result && !result.ok) console.error('[harmony-ready] acknowledgment rejected');
                  if (result && state === 'connected' && (!result.ok || result.value?.frontendReady === false)) retry();
                })
                .catch(() => {
                  last = '';
                  console.error('[harmony-ready] acknowledgment failed');
                  retry();
                });
            };
            const offState = ctx.connection.state.subscribe(publish);
            const offGeneration = ctx.connection.generation.subscribe(publish);
            frame = requestAnimationFrame(() => {
              frame = requestAnimationFrame(() => {
                painted = true;
                publish();
              });
            });
            return () => {
              disposed = true;
              cancelAnimationFrame(frame);
              if (retryTimer) clearTimeout(retryTimer);
              if (reconnectTimer) clearTimeout(reconnectTimer);
              offState();
              offGeneration();
            };
          }, []);
          return null;
        }
        ctx.effect(() => ctx.slots.register({ name: 'shell.overlay', id: 'harmony-readiness' }, Readiness));
      },
    };
  },
});

/**
 * HTTP transport for the Antigravity private endpoints.
 *
 * Undici performs the requests, so an explicit HTTPS proxy works without OS
 * proxy settings and header/body timeouts stay bounded. Private calls use the
 * CLI header shape from `protocol/client-shape.ts`; when the optional
 * `wreq-js` module is installed the TLS handshake is delegated to it so the
 * ClientHello follows the official Go client instead of Node's OpenSSL shape.
 */
import { Readable } from 'node:stream';
import { createBrotliDecompress, createUnzip } from 'node:zlib';
import { Agent, ProxyAgent, fetch as undiciFetch, request as undiciRequest } from 'undici';
import { AGY_TLS_PROFILE, buildAgyRequestHeaders } from '../../protocol/client-shape.js';
import { GatewayError } from '../../shared/errors.js';
import { noopLogger } from '../logger.js';
import { defaultWindowsProxyReader, noProxyMatches, proxyFromEnv, systemProxy } from './proxy.js';
import { loadWreq, WreqPoster, WreqUnavailableError } from './wreq.js';
const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;
const DEFAULT_HEADER_TIMEOUT_MS = 180_000;
const DEFAULT_IDLE_TIMEOUT_MS = 180_000;
const MAX_DISPATCHERS = 4;
/** Header names the undici wire writer always frames itself. */
const FRAMED_BY_UNDICI = new Set(['host', 'content-length']);
export class AgyTransport {
    options;
    fetchImpl;
    postImpl;
    nodePostImpl;
    logger;
    wreqLoader;
    systemProxyReader;
    dispatchers = new Map();
    explicitProxy;
    shutdown = new AbortController();
    posterPromise;
    fingerprintNoticeLogged = false;
    fingerprintFallbackLogged = false;
    closed = false;
    constructor(options = {}) {
        this.options = {
            requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
            responseHeaderTimeoutMs: options.responseHeaderTimeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS,
            idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
            useSystemProxy: options.useSystemProxy ?? true,
            tlsFingerprint: options.tlsFingerprint ?? true,
        };
        this.fetchImpl = options.fetchImpl ?? ((url, init) => undiciFetch(url, init));
        this.postImpl = options.postImpl ?? options.fetchImpl;
        this.nodePostImpl = options.nodePostImpl ?? undiciPrivatePost;
        this.wreqLoader = options.wreqLoader ?? loadWreq;
        this.logger = options.logger ?? noopLogger;
        this.explicitProxy = options.proxyUrl;
        this.systemProxyReader = options.systemProxyReader ?? defaultWindowsProxyReader;
    }
    /** Resolve the proxy route for one target, or undefined when it goes direct. */
    proxyFor(url) {
        const configured = this.explicitProxy ??
            proxyFromEnv() ??
            (this.options.useSystemProxy ? systemProxy(this.systemProxyReader) : undefined);
        return configured !== undefined && !noProxyMatches(url.hostname) ? configured : undefined;
    }
    /** Resolve (and cache in a bounded pool) the dispatcher for one target URL. */
    dispatcherFor(url) {
        const proxy = this.proxyFor(url);
        const key = proxy !== undefined ? `proxy:${proxy}` : 'direct';
        const existing = this.dispatchers.get(key);
        if (existing) {
            // Refresh LRU insertion order.
            this.dispatchers.delete(key);
            this.dispatchers.set(key, existing);
            return existing;
        }
        if (this.dispatchers.size >= MAX_DISPATCHERS) {
            const oldest = this.dispatchers.entries().next().value;
            if (oldest) {
                this.dispatchers.delete(oldest[0]);
                void oldest[1].close().catch(() => { });
            }
        }
        const created = proxy !== undefined
            ? new ProxyAgent({
                uri: proxy,
                headersTimeout: this.options.responseHeaderTimeoutMs,
                bodyTimeout: this.options.idleTimeoutMs,
            })
            : new Agent({
                headersTimeout: this.options.responseHeaderTimeoutMs,
                bodyTimeout: this.options.idleTimeoutMs,
            });
        this.dispatchers.set(key, created);
        return created;
    }
    /** Load wreq-js once; a missing module is a logged, supported fallback. */
    async fingerprintPoster() {
        if (!this.options.tlsFingerprint)
            return undefined;
        this.posterPromise ??= this.createPoster();
        return this.posterPromise;
    }
    async createPoster() {
        let module;
        try {
            module = await this.wreqLoader();
        }
        catch (error) {
            this.logNotice('warn', 'the optional wreq-js module failed to load; using the Node TLS stack', {
                error: describe(error).slice(0, 200),
            });
            return undefined;
        }
        if (!module) {
            this.logNotice('info', 'wreq-js is not installed; private calls use the Node TLS stack', {});
            return undefined;
        }
        this.logNotice('info', 'wreq-js TLS transport active: private calls use the CLI-shaped ClientHello', {
            capturedAt: AGY_TLS_PROFILE.capturedAt,
            officialJa3: AGY_TLS_PROFILE.ja3,
            note: 'emulated JA3/JA4_c differ; see TECHNICAL §2.4',
        });
        return new WreqPoster(module, {
            connectTimeoutMs: this.options.responseHeaderTimeoutMs,
            readTimeoutMs: this.options.idleTimeoutMs,
        });
    }
    logNotice(level, message, data) {
        if (this.fingerprintNoticeLogged)
            return;
        this.fingerprintNoticeLogged = true;
        if (level === 'warn')
            this.logger.warn('transport', message, data);
        else
            this.logger.info('transport', message, data);
    }
    /** Close all pooled connections (plugin unload); destroys sockets, never waits for them. */
    async close() {
        this.closed = true;
        // One shared signal reaches every in-flight request, including open bodies.
        this.shutdown.abort(new Error('transport closed'));
        const poster = this.posterPromise !== undefined ? await this.posterPromise.catch(() => undefined) : undefined;
        await poster?.close().catch(() => { });
        const all = Array.from(this.dispatchers.values());
        this.dispatchers.clear();
        await Promise.allSettled(all.map((dispatcher) => (typeof dispatcher.destroy === 'function' ? dispatcher.destroy() : dispatcher.close())));
    }
    assertOpen() {
        if (this.closed)
            throw new GatewayError('The Antigravity transport is shutting down', 'TRANSPORT');
    }
    /**
     * General HTTP fetch sharing this transport's proxy configuration
     * (used for Google OAuth token/userinfo calls without forcing CLI headers).
     */
    async fetch(inputUrl, init = {}) {
        this.assertOpen();
        const url = new URL(inputUrl);
        const wait = watchResponseHeaders(init.signal, Math.min(this.options.requestTimeoutMs, 30_000));
        try {
            return await this.fetchImpl(inputUrl, {
                ...init,
                signal: AbortSignal.any([wait.signal, this.shutdown.signal]),
                // @ts-expect-error undici accepts a dispatcher on RequestInit
                dispatcher: this.dispatcherFor(url),
            });
        }
        finally {
            wait.dispose();
        }
    }
    /**
     * One POST to a private endpoint with the CLI header shape. Returns the
     * raw Response; the caller owns cancellation and body consumption.
     */
    async request(input) {
        this.assertOpen();
        let url;
        try {
            url = new URL(input.url);
        }
        catch {
            throw new GatewayError('The Antigravity endpoint URL is invalid', 'INVALID_REQUEST');
        }
        if (url.protocol !== 'https:' && url.protocol !== 'http:') {
            throw new GatewayError('The Antigravity endpoint must be HTTP(S)', 'INVALID_REQUEST');
        }
        const wait = watchResponseHeaders(input.signal, this.options.requestTimeoutMs);
        try {
            // Read the body first: a getter failure must be classified like any other
            // preparation fault, and the header order depends on its byte length.
            const body = input.body;
            const headers = buildAgyRequestHeaders({
                host: url.host,
                accessToken: input.accessToken,
                bodyLength: Buffer.byteLength(body),
            });
            const init = {
                method: 'POST',
                headers,
                body,
                signal: AbortSignal.any([wait.signal, this.shutdown.signal]),
            };
            // Keep the injected seam on the same continuation as the undici fetch it
            // replaced; the fingerprint path resolves its module asynchronously.
            if (this.postImpl !== undefined)
                return await this.postImpl(input.url, this.withDispatcher(url, init));
            return await this.sendPrivate(input.url, init);
        }
        catch (error) {
            if (this.closed)
                throw new GatewayError('The Antigravity transport is shutting down', 'TRANSPORT', { cause: error });
            throw requestFailure(error, input.signal);
        }
        finally {
            wait.dispose();
        }
    }
    /** Route one private POST through wreq-js when available, else through Node. */
    async sendPrivate(url, init) {
        const poster = await this.fingerprintPoster();
        if (poster !== undefined) {
            try {
                const proxy = this.proxyFor(new URL(url));
                return await poster.post(url, {
                    headers: init.headers,
                    body: String(init.body ?? ''),
                    ...(init.signal !== undefined && init.signal !== null ? { signal: init.signal } : {}),
                    ...(proxy !== undefined ? { proxy } : {}),
                });
            }
            catch (error) {
                if (!(error instanceof WreqUnavailableError))
                    throw error;
                // The module loaded but this machine cannot use it: stay usable.
                this.options.tlsFingerprint = false;
                this.posterPromise = undefined;
                if (!this.fingerprintFallbackLogged) {
                    this.fingerprintFallbackLogged = true;
                    this.logger.warn('transport', 'wreq-js could not build a transport; falling back to the Node TLS stack', {
                        error: describe(error).slice(0, 200),
                    });
                }
            }
        }
        return this.nodePostImpl(url, this.withDispatcher(new URL(url), init));
    }
    /** Attach the pooled undici dispatcher for the Node fallback path. */
    withDispatcher(url, init) {
        return {
            ...init,
            // @ts-expect-error undici accepts a dispatcher on RequestInit
            dispatcher: this.dispatcherFor(url),
        };
    }
    get idleTimeoutMs() {
        return this.options.idleTimeoutMs;
    }
    /** Total per-attempt budget the caller should honor for headers plus body. */
    get requestTimeoutMs() {
        return this.options.requestTimeoutMs;
    }
}
/**
 * Private POST on Node's stack: undici's low-level writer, so no browser-shaped
 * defaults (`accept-language`, `sec-fetch-mode`) are appended to the CLI header
 * set. Response bodies are re-exposed as a web `Response`; gzip is decoded here
 * because `fetch`'s automatic decoding is not available on this path.
 */
const undiciPrivatePost = async (url, init = {}) => {
    const pairs = headerPairs(init.headers).filter(([name]) => !FRAMED_BY_UNDICI.has(name.toLowerCase()));
    const dispatcher = init.dispatcher;
    const response = await undiciRequest(url, {
        method: init.method ?? 'POST',
        headers: pairs.flat(),
        body: init.body,
        signal: init.signal ?? undefined,
        ...(dispatcher !== undefined ? { dispatcher } : {}),
    });
    const headers = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) {
            for (const item of value)
                headers.append(name, item);
        }
        else if (value !== undefined) {
            headers.set(name, String(value));
        }
    }
    const encoding = String(response.headers['content-encoding'] ?? '').toLowerCase();
    if (response.statusCode === 204 || response.statusCode === 304) {
        response.body.destroy();
        return new Response(null, { status: response.statusCode, headers });
    }
    const body = decodeBody(response.body, encoding);
    return new Response(Readable.toWeb(body), { status: response.statusCode, headers });
};
/** Normalize the header forms accepted by `RequestInit` into ordered pairs. */
function headerPairs(headers) {
    if (!headers)
        return [];
    if (Array.isArray(headers)) {
        const pairs = [];
        for (const entry of headers) {
            if (Array.isArray(entry))
                pairs.push([String(entry[0]), String(entry[1])]);
        }
        if (pairs.length > 0)
            return pairs;
        // Flat form: name, value, name, value …
        for (let index = 0; index + 1 < headers.length; index += 2) {
            pairs.push([String(headers[index]), String(headers[index + 1])]);
        }
        return pairs;
    }
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
        const pairs = [];
        headers.forEach((value, name) => pairs.push([name, value]));
        return pairs;
    }
    return Object.entries(headers).map(([name, value]) => [name, String(value)]);
}
function decodeBody(body, encoding) {
    if (encoding === 'gzip' || encoding === 'deflate')
        return body.pipe(createUnzip());
    if (encoding === 'br')
        return body.pipe(createBrotliDecompress());
    return body;
}
/** Share only synchronous setup/cleanup; each caller awaits fetch itself. */
function watchResponseHeaders(outer, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('request timeout')), timeoutMs);
    const onAbort = () => controller.abort(outer?.reason);
    outer?.addEventListener('abort', onAbort, { once: true });
    if (outer?.aborted)
        controller.abort(outer.reason);
    return {
        controller,
        signal: controller.signal,
        dispose() {
            clearTimeout(timer);
            outer?.removeEventListener('abort', onAbort);
        },
    };
}
function requestFailure(error, signal) {
    if (signal?.aborted) {
        return new GatewayError('The Antigravity request was cancelled', 'ABORTED', { cause: error });
    }
    const detail = describeTransportFailure(error);
    if (/timeout|timed out|aborted/i.test(detail)) {
        return new GatewayError(`Antigravity request timed out: ${detail}`, 'TIMEOUT', { cause: error });
    }
    return new GatewayError(`Antigravity transport failure: ${detail}`, 'TRANSPORT', { cause: error });
}
function describe(value) {
    return value instanceof Error ? value.message : String(value);
}
/** Surface the undici cause chain (codes like UND_ERR_CONNECT_TIMEOUT) in messages. */
function describeTransportFailure(error) {
    const message = error instanceof Error ? error.message : String(error);
    let cause = error instanceof Error ? error.cause : undefined;
    let depth = 0;
    while (cause !== undefined && depth < 3) {
        const code = typeof cause.code === 'string' ? cause.code : undefined;
        const causeMessage = cause instanceof Error ? cause.message : String(cause);
        if (code !== undefined && !message.includes(code))
            return `${message} [${code}]`;
        if (causeMessage && causeMessage !== message && !message.includes(causeMessage))
            return `${message} [${causeMessage}]`;
        cause = cause instanceof Error ? cause.cause : undefined;
        depth += 1;
    }
    return message;
}
//# sourceMappingURL=http-client.js.map
/**
 * DSH LLM adapter for the Antigravity Cloud Code wire protocol.
 *
 * One adapter instance owns the configured provider routes. It resolves the
 * account credential, builds the CLI-shaped envelope, streams SSE events into
 * DSH chunks, and classifies failures into the provider-neutral taxonomy.
 */
import { LlmAdapter, LlmError, } from '@deepseek-ai/dsh-llm';
import { accountCacheKey } from '../core/catalog.js';
import { noopLogger } from '../core/logger.js';
import { cancelResponse, readBoundedText } from '../core/transport/index.js';
import { PATH_STREAM } from '../protocol/constants.js';
import { MODEL_DEFINITIONS, resolveRoute } from '../protocol/models.js';
import { buildEnvelope, requestSessionKey, RequestSessionStore } from '../protocol/payload.js';
import { GatewayError, isGatewayError, parseRetryAfterMs, reportsContextOverflow, reportsModelCapacity, sanitizeProviderText, statusToError, } from '../shared/errors.js';
import { abortedChunk, assembleStreamChunks, toLlmError } from './stream-assembler.js';
export { toLlmError };
const MAX_CAPACITY_RETRIES = 2;
const CAPACITY_RETRY_BASE_DELAY_MS = 1500;
const CAPACITY_RETRY_MAX_DELAY_MS = 8000;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
/** Cap for the opt-in request dump; the file holds conversation content. */
const DUMP_MAX_BYTES = 8 * 1024 * 1024;
function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new GatewayError('The Antigravity request was cancelled', 'ABORTED'));
        }, { once: true });
    });
}
function canRetryBeforeOutput(hasEmitted, signal) {
    return !hasEmitted && !signal?.aborted;
}
export class AntigravityGatewayAdapter extends LlmAdapter {
    options;
    logger;
    sessions = new RequestSessionStore();
    dumpCapped = false;
    /** Serializes the dump's check-and-append so concurrent streams share one cap. */
    dumpQueue = Promise.resolve();
    constructor(options) {
        super();
        this.options = options;
        this.logger = options.logger ?? noopLogger;
    }
    owns(provider) {
        return this.options.providers.includes(provider);
    }
    /** Read the preference when a failover is about to happen, not when the stream starts. */
    autoSwitchEnabled() {
        return this.options.getAutoSwitchAccount?.() ?? this.options.autoSwitchAccount ?? false;
    }
    providerInfo(provider) {
        if (!this.owns(provider))
            throw new LlmError('Unknown Antigravity gateway provider route', 'NO_ADAPTER');
        return { id: provider, name: 'Antigravity Gateway' };
    }
    async listModels(provider, signal) {
        this.providerInfo(provider);
        let definitions;
        try {
            definitions = await this.options.catalog.list(signal);
        }
        catch (error) {
            // Before sign-in (or when discovery is unavailable) the selector still
            // shows the advisory pinned snapshot; requests carry the login hint.
            if (isGatewayError(error) && error.code === 'AUTH') {
                definitions = MODEL_DEFINITIONS;
            }
            else {
                throw error;
            }
        }
        const inputModalities = this.options.imageInput === false ? ['text'] : ['text', 'image'];
        return definitions.map((definition) => {
            const detail = this.options.catalog.getModelDetail?.(definition.id);
            const exhausted = detail !== undefined && 'status' in detail && detail.status === 'quota-exhausted';
            return {
                provider,
                id: definition.id,
                name: definition.name,
                ...(definition.description !== undefined ? { description: definition.description } : {}),
                inputModalities,
                ...(exhausted
                    ? { badge: { text: { en: 'Quota 0%', zh: '配额已用尽' }, tone: 'warning' } }
                    : {}),
            };
        });
    }
    async resolveModel(provider, model, _signal) {
        this.providerInfo(provider);
        let resolved;
        try {
            resolved = resolveRoute(model);
        }
        catch (error) {
            throw toLlmError(error);
        }
        const definition = resolved.definition;
        const inputModalities = this.options.imageInput === false ? ['text'] : ['text', 'image'];
        return {
            provider,
            id: definition.id,
            name: definition.name,
            ...(definition.description !== undefined ? { description: definition.description } : {}),
            inputModalities,
            context: { contextWindow: definition.contextWindow },
            defaultMaxTokens: resolved.route.maxOutputTokens,
            ...(definition.efforts.length > 0
                ? {
                    reasoning: {
                        efforts: definition.efforts.map((effort) => ({ id: effort.id, name: effort.name })),
                        ...(definition.defaultEffort !== undefined ? { defaultEffort: definition.defaultEffort } : {}),
                    },
                }
                : {}),
        };
    }
    /** Best-effort diagnostic dump; the check and the append are serialized. */
    writeDump(line) {
        const run = this.dumpQueue.then(async () => {
            const file = this.options.dumpRequestsTo;
            if (!file)
                return;
            const maxBytes = this.options.dumpMaxBytes ?? DUMP_MAX_BYTES;
            const { appendFile, chmod, stat } = await import('node:fs/promises');
            const lineBytes = Buffer.byteLength(line);
            const info = await stat(file).catch(() => undefined);
            // Fix the mode of an existing dump first, even when it is already full.
            if (info !== undefined)
                await chmod(file, 0o600).catch(() => { });
            const existing = info?.size ?? 0;
            if (existing + lineBytes > maxBytes) {
                // The cap covers the first entry too: one oversized envelope is skipped.
                if (!this.dumpCapped) {
                    this.dumpCapped = true;
                    this.logger.warn('request', 'request dump reached its size cap; request not written', {
                        file,
                        maxBytes,
                        bytes: lineBytes,
                    });
                }
                return;
            }
            await appendFile(file, line, { encoding: 'utf8', mode: 0o600 });
        }).catch(() => {
            // Diagnostic dump is best-effort.
        });
        this.dumpQueue = run;
        return run;
    }
    async *stream(options) {
        if (!this.owns(options.provider)) {
            throw new LlmError('The Antigravity gateway received an unknown provider route', 'NO_ADAPTER');
        }
        const signal = options.signal;
        if (signal?.aborted) {
            yield abortedChunk();
            return;
        }
        let resolved;
        try {
            resolved = resolveRoute(options.model, options.reasoningEffort);
        }
        catch (error) {
            throw toLlmError(error);
        }
        const hasEmitted = { value: false };
        const triedAccountIds = new Set();
        let authReplayed = false;
        let capacityAttempt = 0;
        const startedAt = Date.now();
        const tryFailover = async (failedAccountId, failedAccountKey, cooldownUntilMs) => {
            // The last check before any replay: preference, cancellation and output.
            const stillAllowed = () => this.autoSwitchEnabled() && canRetryBeforeOutput(hasEmitted.value, signal);
            this.options.catalog.markAccountQuotaExhausted?.(failedAccountKey, resolved.modelId, cooldownUntilMs);
            if (failedAccountId)
                triedAccountIds.add(failedAccountId);
            if (!stillAllowed() || typeof this.options.auth.listAccounts !== 'function') {
                return false;
            }
            const accounts = await this.options.auth.listAccounts();
            if (accounts.length <= 1)
                return false;
            const status = typeof this.options.auth.status === 'function' ? await this.options.auth.status() : undefined;
            // Preferences and the caller can change during those awaits.
            if (!stillAllowed())
                return false;
            const currentActiveId = status?.activeAccountId;
            if (failedAccountId && currentActiveId && currentActiveId !== failedAccountId && !triedAccountIds.has(currentActiveId)) {
                return stillAllowed();
            }
            const candidate = this.options.catalog.selectBestAccountForModel?.(accounts, failedAccountId ?? currentActiveId ?? '', resolved.modelId, triedAccountIds);
            if (!candidate)
                return false;
            let switched = false;
            if (failedAccountId && typeof this.options.auth.switchAccountIfCurrent === 'function') {
                switched = await this.options.auth.switchAccountIfCurrent(failedAccountId, candidate.id, stillAllowed);
                if (!switched) {
                    const latest = await this.options.auth.status?.();
                    if (latest?.activeAccountId && latest.activeAccountId !== failedAccountId && !triedAccountIds.has(latest.activeAccountId)) {
                        return stillAllowed();
                    }
                    // A concurrent manual switch owns the active account; never override it.
                    return false;
                }
            }
            else if (typeof this.options.auth.switchAccount === 'function') {
                await this.options.auth.switchAccount(candidate.id);
                switched = true;
            }
            if (!switched || !stillAllowed())
                return false;
            this.options.catalog.onActiveAccountChanged?.();
            this.logger.info('request', 'quota exhausted; switched to backup account', {
                model: resolved.modelId,
                fromAccountId: failedAccountId ?? 'unknown',
                toAccountId: candidate.id,
            });
            return true;
        };
        for (;;) {
            let credential;
            try {
                credential = await this.options.auth.getCredential(signal, authReplayed);
            }
            catch (error) {
                throw toLlmError(error);
            }
            if (!credential) {
                throw new LlmError('Antigravity login is required; run /agw login (or /agw import)', 'AUTH');
            }
            const accountId = 'id' in credential && typeof credential.id === 'string' ? credential.id : undefined;
            const accountKey = accountCacheKey(credential);
            if (this.autoSwitchEnabled() &&
                canRetryBeforeOutput(hasEmitted.value, signal) &&
                !triedAccountIds.has(accountId ?? '') &&
                this.options.catalog.isAccountQuotaExhausted?.(accountKey, resolved.modelId)) {
                const detail = this.options.catalog.getModelDetail?.(resolved.modelId, accountKey);
                const resetMs = detail && 'resetTime' in detail && typeof detail.resetTime === 'string'
                    ? Date.parse(detail.resetTime)
                    : Number.NaN;
                const until = Number.isFinite(resetMs) ? resetMs : Date.now() + 60_000;
                if (await tryFailover(accountId, accountKey, until)) {
                    authReplayed = false;
                    capacityAttempt = 0;
                    continue;
                }
            }
            const sessionKey = requestSessionKey(options.sessionId);
            const scope = this.sessions.beginRequest(sessionKey);
            const payloadRequest = {
                provider: options.provider,
                model: options.model,
                ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
                messages: options.messages,
                ...(options.system !== undefined ? { system: options.system } : {}),
                ...(options.tools !== undefined ? { tools: options.tools } : {}),
                ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
                ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
                ...(options.stop !== undefined ? { stop: options.stop } : {}),
                ...(options.sessionId !== undefined ? { sessionId: String(options.sessionId) } : {}),
            };
            let envelope;
            try {
                envelope = await buildEnvelope({
                    request: payloadRequest,
                    resolved,
                    ...(credential.projectId !== undefined ? { projectId: credential.projectId } : {}),
                    session: scope.session,
                    timestamp: scope.timestamp,
                    resolveImage: this.imageResolver(signal),
                });
            }
            catch (error) {
                throw toLlmError(error);
            }
            if (this.options.dumpRequestsTo) {
                await this.writeDump(`${JSON.stringify(envelope)}\n`);
            }
            const body = JSON.stringify(envelope);
            const attemptStartedAt = Date.now();
            let response;
            let lastTransportError;
            for (const endpoint of this.options.endpoints) {
                try {
                    // Await here so an additional continuation cannot delay body consumption.
                    response = await this.options.transport.request({
                        url: `${endpoint}${PATH_STREAM}?alt=sse`,
                        accessToken: credential.accessToken,
                        body,
                        ...(signal !== undefined ? { signal } : {}),
                    });
                    lastTransportError = undefined;
                    break;
                }
                catch (error) {
                    lastTransportError = error;
                    if (isGatewayError(error) && error.code === 'ABORTED')
                        throw toLlmError(error);
                    this.logger.warn('request', 'endpoint transport failure; trying fallback', {
                        endpoint,
                        error: String(error).slice(0, 200),
                    });
                }
            }
            if (response === undefined) {
                throw toLlmError(lastTransportError ?? new GatewayError('All Antigravity endpoints failed', 'TRANSPORT'));
            }
            if (!response.ok) {
                const status = response.status;
                const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'));
                let errorText = '';
                try {
                    errorText = sanitizeProviderText(await readBoundedText(response, MAX_ERROR_BODY_BYTES, signal));
                }
                catch (error) {
                    // B1: an explicit cancellation wins over the provider's error class.
                    if (isGatewayError(error) && error.code === 'ABORTED') {
                        await cancelResponse(response);
                        throw toLlmError(error);
                    }
                    // Other body-read failures keep the lenient classification below.
                }
                // Keep cleanup and the following abort check in the same continuation.
                await cancelResponse(response);
                if ((status === 401 || status === 403) && !authReplayed && canRetryBeforeOutput(hasEmitted.value, signal)) {
                    authReplayed = true;
                    this.logger.info('request', 'credential rejected; refreshing once', { status });
                    continue;
                }
                if (status === 429) {
                    const until = Date.now() + (retryAfter ?? 60_000);
                    if (canRetryBeforeOutput(hasEmitted.value, signal) && (await tryFailover(accountId, accountKey, until))) {
                        authReplayed = false;
                        capacityAttempt = 0;
                        continue;
                    }
                    const failure = statusToError(status, errorText || 'Antigravity rate limit reached', retryAfter);
                    this.logFailure(resolved, startedAt, failure);
                    throw toLlmError(failure);
                }
                if (status === 400 && reportsContextOverflow(errorText)) {
                    const failure = new GatewayError('The request exceeded the model context window', 'CONTEXT_WINDOW_EXCEEDED', { status });
                    this.logFailure(resolved, startedAt, failure);
                    throw toLlmError(failure);
                }
                if (status === 503 &&
                    capacityAttempt < MAX_CAPACITY_RETRIES &&
                    canRetryBeforeOutput(hasEmitted.value, signal) &&
                    reportsModelCapacity(errorText)) {
                    capacityAttempt += 1;
                    const base = this.options.capacityRetryBaseDelayMs ?? CAPACITY_RETRY_BASE_DELAY_MS;
                    const delay = Math.min(base * 2 ** (capacityAttempt - 1), CAPACITY_RETRY_MAX_DELAY_MS);
                    this.logger.info('request', 'model at capacity; backing off', { attempt: capacityAttempt, delayMs: delay });
                    await sleep(delay, signal);
                    continue;
                }
                if (status === 404) {
                    const unsupported = await this.diagnoseUnavailableModel(resolved.modelId, signal);
                    if (unsupported !== undefined) {
                        this.logFailure(resolved, startedAt, unsupported);
                        throw unsupported;
                    }
                }
                const failure = statusToError(status, errorText);
                this.logFailure(resolved, startedAt, failure);
                throw toLlmError(failure);
            }
            try {
                const transportBudget = this.options.transport.requestTimeoutMs;
                const deadlineAt = typeof transportBudget === 'number' ? attemptStartedAt + transportBudget : undefined;
                yield* assembleStreamChunks({
                    response,
                    ...(signal !== undefined ? { signal } : {}),
                    idleTimeoutMs: this.options.transport.idleTimeoutMs,
                    ...(deadlineAt !== undefined ? { deadlineAt } : {}),
                    resolved,
                    hasEmitted,
                    startedAt,
                    logger: this.logger,
                });
                return;
            }
            catch (error) {
                if (isGatewayError(error) && error.code === 'AUTH' && !authReplayed && canRetryBeforeOutput(hasEmitted.value, signal)) {
                    authReplayed = true;
                    continue;
                }
                if (isGatewayError(error) &&
                    error.code === 'RATE_LIMIT' &&
                    canRetryBeforeOutput(hasEmitted.value, signal) &&
                    (await tryFailover(accountId, accountKey, Date.now() + (error.providerRetryAfterMs ?? 60_000)))) {
                    authReplayed = false;
                    capacityAttempt = 0;
                    continue;
                }
                this.logFailure(resolved, startedAt, error);
                throw toLlmError(error);
            }
        }
    }
    imageResolver(signal) {
        if (this.options.imageInput === false)
            return undefined;
        const maxBytes = this.options.maxImageBytes ?? 10 * 1024 * 1024;
        return async (attachment) => {
            const attachments = this.options.getAttachments?.();
            if (!attachments || attachment === undefined || attachment === null)
                return undefined;
            try {
                const stored = await attachments.readImage(attachment, signal);
                if (!stored?.data || stored.data.byteLength === 0 || stored.data.byteLength > maxBytes)
                    return undefined;
                return { data: Buffer.from(stored.data).toString('base64'), mimeType: stored.ref.mediaType };
            }
            catch {
                return undefined;
            }
        };
    }
    async diagnoseUnavailableModel(modelId, signal) {
        try {
            let detail = this.options.catalog.getModelDetail?.(modelId);
            if (detail === undefined && typeof this.options.catalog.getAvailabilityReport === 'function') {
                const report = await this.options.catalog.getAvailabilityReport({ force: true, ...(signal ? { signal } : {}) });
                detail = report.unavailable.find((item) => item.id === modelId);
            }
            if (detail && ('status' in detail) && (detail.status === 'disabled' || detail.status === 'not-offered')) {
                const parts = [detail.reasonTitle, detail.reasonDetail].filter((item) => typeof item === 'string' && item.length > 0);
                const suffix = parts.length > 0 ? `: ${parts.join(' — ')}` : '';
                return new LlmError(`Model "${modelId}" is not available on this account${suffix}`, 'MODEL_UNSUPPORTED', { status: 404 });
            }
        }
        catch {
            // Fall back to standard HTTP_404 if availability lookup itself fails.
        }
        return undefined;
    }
    logFailure(resolved, startedAt, error) {
        const code = isGatewayError(error) ? error.code : error instanceof LlmError ? error.code : 'UNKNOWN';
        const status = isGatewayError(error) ? error.status : error instanceof LlmError ? error.failure.status : undefined;
        this.logger.warn('request', 'failed', {
            model: resolved.modelId,
            wire: resolved.route.wire,
            durationMs: Date.now() - startedAt,
            code,
            ...(status !== undefined ? { status } : {}),
        });
    }
}
/** @deprecated Use {@link AntigravityGatewayAdapter}. Kept during 0.x for compatibility. */
export const AntigravityBridgeAdapter = AntigravityGatewayAdapter;
//# sourceMappingURL=adapter.js.map
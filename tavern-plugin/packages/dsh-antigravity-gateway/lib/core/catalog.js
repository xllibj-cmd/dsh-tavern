/**
 * Per-account live model catalog, availability detection, quota summary,
 * and multi-account failover candidate selection.
 */
import fs from 'node:fs';
import { ANTIGRAVITY_ENDPOINT_FALLBACKS, PATH_AVAILABLE_MODELS, PATH_QUOTA, } from '../protocol/constants.js';
import { accountCacheKey, buildReportFromParsed, defaultMaxOutput, definitionAvailable, parseLiveCatalog, parseLiveModelIds, parseQuotaSummary, selectQuotaForModel, } from '../protocol/catalog-parser.js';
import { MODEL_DEFINITIONS, normalizeModelId } from '../protocol/models.js';
import { GatewayError, isGatewayError } from '../shared/errors.js';
import { writeFileAtomicSync } from '../shared/fs-atomic.js';
import { isRecord, raceWithAbort, createDeadline } from '../shared/guards.js';
import { noopLogger } from './logger.js';
import { cancelResponse, readBoundedText } from './transport/index.js';
export { accountCacheKey, definitionAvailable, parseLiveCatalog, parseLiveModelIds, parseQuotaSummary, selectQuotaForModel, };
const MAX_CATALOG_BYTES = 512 * 1024;
const ERROR_RETRY_COOLDOWN_MS = 10_000;
const DEFAULT_QUOTA_COOLDOWN_MS = 60_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 6_000;
export const DEFAULT_PROBE_TOTAL_BUDGET_MS = 14_000;
export class ModelCatalog {
    auth;
    transport;
    ttlMs;
    probeTimeoutMs;
    probeTotalBudgetMs;
    extraModels;
    logger;
    endpoints;
    cacheFile;
    onUpdated;
    accountCaches = new Map();
    quotaCooldowns = new Map();
    lastAccountKey;
    lastAdvertised;
    generation = 0;
    inFlightFetches = new Map();
    constructor(auth, transport, options = {}) {
        this.auth = auth;
        this.transport = transport;
        this.ttlMs = options.ttlMs ?? 30_000;
        this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
        this.probeTotalBudgetMs =
            options.probeTimeoutMs !== undefined
                ? this.probeTimeoutMs * Math.max(1, (options.endpoints ?? ANTIGRAVITY_ENDPOINT_FALLBACKS).length)
                : DEFAULT_PROBE_TOTAL_BUDGET_MS;
        this.extraModels = options.extraModels ?? [];
        this.logger = options.logger ?? noopLogger;
        this.endpoints = options.endpoints ?? ANTIGRAVITY_ENDPOINT_FALLBACKS;
        this.cacheFile = options.cacheFile;
        this.onUpdated = options.onUpdated;
    }
    stateFor(accountKey) {
        let state = this.accountCaches.get(accountKey);
        if (!state) {
            state = { quotaGroups: [], fullReport: false, expiresAt: 0, lastErrorAt: 0 };
            this.accountCaches.set(accountKey, state);
        }
        return state;
    }
    /** Forget account-bound availability (logout / cache reset). */
    invalidate(accountKey) {
        this.generation += 1;
        this.inFlightFetches.clear();
        if (accountKey !== undefined) {
            this.accountCaches.delete(accountKey);
            for (const key of this.quotaCooldowns.keys()) {
                if (key.startsWith(`${accountKey}::`))
                    this.quotaCooldowns.delete(key);
            }
            if (this.lastAccountKey === accountKey)
                this.lastAdvertised = undefined;
            if (this.cacheFile) {
                try {
                    const map = this.readDiskMap();
                    if (accountKey in map) {
                        delete map[accountKey];
                        if (Object.keys(map).length === 0) {
                            if (fs.existsSync(this.cacheFile))
                                fs.unlinkSync(this.cacheFile);
                        }
                        else {
                            writeFileAtomicSync(this.cacheFile, JSON.stringify({ version: 2, entries: map }));
                        }
                    }
                }
                catch {
                    // Best effort.
                }
            }
            return;
        }
        this.accountCaches.clear();
        this.quotaCooldowns.clear();
        this.lastAccountKey = undefined;
        this.lastAdvertised = undefined;
        if (this.cacheFile) {
            try {
                if (fs.existsSync(this.cacheFile))
                    fs.unlinkSync(this.cacheFile);
            }
            catch {
                // Best effort.
            }
        }
    }
    /** Signal that the active account changed (manual switch or failover). */
    onActiveAccountChanged() {
        this.lastAdvertised = undefined;
        try {
            this.onUpdated?.();
        }
        catch {
            // Observer failures cannot break callers.
        }
    }
    /** Record runtime quota exhaustion for `(accountKey, modelId)` until `untilMs`. */
    markAccountQuotaExhausted(accountKey, modelId, untilMs = Date.now() + DEFAULT_QUOTA_COOLDOWN_MS) {
        this.quotaCooldowns.set(`${accountKey}::${modelId}`, untilMs);
    }
    clearAccountQuotaExhausted(accountKey, modelId) {
        if (modelId !== undefined) {
            this.quotaCooldowns.delete(`${accountKey}::${modelId}`);
            return;
        }
        for (const key of this.quotaCooldowns.keys()) {
            if (key.startsWith(`${accountKey}::`))
                this.quotaCooldowns.delete(key);
        }
    }
    isAccountQuotaExhausted(accountKey, modelId, now = Date.now()) {
        const cooldownKey = `${accountKey}::${modelId}`;
        const until = this.quotaCooldowns.get(cooldownKey);
        if (until !== undefined) {
            if (until > now)
                return true;
            this.quotaCooldowns.delete(cooldownKey);
        }
        const cached = this.accountCaches.get(accountKey);
        if (cached?.report && now < cached.expiresAt) {
            const detail = cached.report.available.find((item) => item.id === modelId);
            if (detail && (detail.status === 'quota-exhausted' || detail.remainingFraction === 0)) {
                if (detail.resetTime) {
                    const resetMs = Date.parse(detail.resetTime);
                    if (Number.isFinite(resetMs) && resetMs <= now)
                        return false;
                }
                return true;
            }
        }
        return false;
    }
    /** Choose the best eligible failover account for `modelId`. */
    selectBestAccountForModel(accounts, currentAccountId, modelId, triedAccountIds, now = Date.now()) {
        let bestAccount;
        let bestScore = -1;
        for (const account of accounts) {
            if (account.id === currentAccountId || triedAccountIds.has(account.id))
                continue;
            const key = accountCacheKey(account);
            if (this.isAccountQuotaExhausted(key, modelId, now))
                continue;
            const report = this.accountCaches.get(key)?.report ?? this.readDiskCache(key)?.report;
            if (report) {
                const disabled = report.unavailable.some((u) => u.id === modelId && u.status === 'disabled');
                if (disabled)
                    continue;
                const detail = report.available.find((a) => a.id === modelId);
                if (detail) {
                    if (detail.remainingFraction !== undefined) {
                        if (detail.remainingFraction <= 0) {
                            const resetMs = detail.resetTime ? Date.parse(detail.resetTime) : Number.NaN;
                            if (!Number.isFinite(resetMs) || resetMs > now)
                                continue;
                        }
                        const score = 2 + detail.remainingFraction;
                        if (score > bestScore) {
                            bestScore = score;
                            bestAccount = account;
                        }
                        continue;
                    }
                    if (2 > bestScore) {
                        bestScore = 2;
                        bestAccount = account;
                    }
                    continue;
                }
            }
            if (1 > bestScore) {
                bestScore = 1;
                bestAccount = account;
            }
        }
        return bestAccount;
    }
    /** Enabled live wire ids for the active account, cached with a TTL. */
    async liveIds(signal, force = false) {
        const { parsed } = await this.fetchLiveState(signal, force, false);
        return parsed.enabledIds;
    }
    /**
     * Full availability + quota report for Settings UI and `/agw models`.
     * Pass `force: true` to bypass the TTL cache and probe upstream now.
     */
    async getAvailabilityReport(options = {}) {
        const force = options.force === true;
        const signal = options.signal;
        const key = await this.currentAccountKey();
        const cached = this.accountCaches.get(key);
        if (!force && cached?.report && cached.fullReport && Date.now() < cached.expiresAt) {
            return cached.report;
        }
        try {
            const { report, definitions } = await this.fetchLiveState(signal, force, true);
            this.notifyIfChanged(this.withExtraModels(definitions));
            return report;
        }
        catch (error) {
            if (isGatewayError(error) && error.code === 'AUTH')
                throw error;
            const message = error instanceof Error ? error.message : String(error);
            const fallback = this.offlineReport(key, message);
            return fallback.report;
        }
    }
    /**
     * Definitions to advertise in the DSH model picker: ONLY enabled models
     * from the live catalog (or cached live snapshot if temporarily offline),
     * plus configured `extraModels`.
     */
    async list(signal) {
        const key = await this.currentAccountKey();
        let definitions;
        try {
            const state = await this.fetchLiveState(signal, false, false);
            definitions = state.definitions;
            if (definitions.length === 0) {
                this.logger.warn('catalog', 'live catalog matched no pinned models; offering the pinned snapshot');
                definitions = [...MODEL_DEFINITIONS];
            }
        }
        catch (error) {
            if (isGatewayError(error) && error.code === 'AUTH')
                throw error;
            this.logger.warn('catalog', 'live catalog unavailable; falling back', {
                error: String(error).slice(0, 200),
            });
            const offline = this.offlineReport(key, error instanceof Error ? error.message : String(error));
            definitions = offline.definitions;
        }
        const merged = this.withExtraModels(definitions);
        this.notifyIfChanged(merged);
        return merged;
    }
    /**
     * Return the cached per-model availability/quota status for an enabled or
     * disabled model, used for badges in listModels and 404 diagnostics in stream.
     */
    getModelDetail(modelId, accountKey) {
        const key = accountKey ?? this.lastAccountKey;
        if (!key)
            return undefined;
        const report = this.accountCaches.get(key)?.report ?? this.readDiskCache(key)?.report;
        if (!report)
            return undefined;
        return (report.available.find((item) => item.id === modelId) ??
            report.unavailable.find((item) => item.id === modelId));
    }
    withExtraModels(definitions) {
        const merged = [...definitions];
        for (const id of this.extraModels) {
            const extra = MODEL_DEFINITIONS.find((definition) => definition.id === normalizeModelId(id));
            if (extra && !merged.some((definition) => definition.id === extra.id))
                merged.push(extra);
        }
        return merged;
    }
    notifyIfChanged(merged) {
        const signature = merged.map((definition) => definition.id).join(',');
        if (signature !== this.lastAdvertised) {
            this.lastAdvertised = signature;
            try {
                this.onUpdated?.();
            }
            catch {
                // Observer failures cannot break the catalog.
            }
        }
    }
    async currentAccountKey() {
        if (typeof this.auth.status === 'function') {
            try {
                const status = await this.auth.status();
                if (!status.loggedIn)
                    return 'unauthenticated';
                return accountCacheKey({
                    ...(status.activeAccountId ? { id: status.activeAccountId } : {}),
                    ...(status.projectId ? { projectId: status.projectId } : {}),
                    ...(status.email ? { email: status.email } : {}),
                });
            }
            catch {
                // Fall through.
            }
        }
        return this.lastAccountKey ?? 'default';
    }
    async fetchLiveState(signal, force, includeTierAndQuota) {
        if (signal?.aborted) {
            throw new GatewayError('The Antigravity request was cancelled', 'ABORTED');
        }
        const preKey = await this.currentAccountKey();
        const flightKey = `${preKey}:${includeTierAndQuota ? 'full' : 'list'}`;
        if (!force) {
            const existing = this.inFlightFetches.get(flightKey);
            if (existing) {
                return raceWithAbort(existing, signal);
            }
        }
        const gen = this.generation;
        const flight = this.runFetchLiveState(preKey, gen, force, includeTierAndQuota).finally(() => {
            if (this.inFlightFetches.get(flightKey) === flight) {
                this.inFlightFetches.delete(flightKey);
            }
        });
        this.inFlightFetches.set(flightKey, flight);
        return raceWithAbort(flight, signal);
    }
    async runFetchLiveState(preKey, gen, force, includeTierAndQuota) {
        const preState = this.accountCaches.get(preKey);
        if (!force &&
            preState &&
            preState.lastErrorAt > 0 &&
            Date.now() - preState.lastErrorAt < ERROR_RETRY_COOLDOWN_MS &&
            preKey !== 'unauthenticated') {
            throw new GatewayError('Live model catalog recently failed; using cached snapshot briefly', 'TRANSPORT');
        }
        const startedBudget = Date.now();
        const credentialDeadline = createDeadline(this.probeTotalBudgetMs);
        let credential;
        try {
            // The caller's whole wait is bounded; cancelling this waiter detaches from
            // the shared token refresh instead of aborting it for everyone.
            credential = await this.auth.getCredential(credentialDeadline.signal);
        }
        catch (error) {
            if (isGatewayError(error) && (error.code === 'ABORTED' || error.code === 'TIMEOUT')) {
                // A cold credential that cannot arrive in time degrades like a transport
                // failure instead of surfacing a misleading auth error.
                throw new GatewayError('Model discovery could not obtain a credential within its budget', 'TRANSPORT');
            }
            if (this.generation === gen && isGatewayError(error) && (error.code === 'TRANSPORT' || error.code === 'TIMEOUT')) {
                const state = this.stateFor(preKey);
                state.lastErrorAt = Date.now();
                this.lastAccountKey = preKey;
            }
            throw error;
        }
        finally {
            credentialDeadline.dispose();
        }
        if (!credential)
            throw new GatewayError('Antigravity login is required before model discovery', 'AUTH');
        if (!credential.accessToken)
            throw new GatewayError('The stored credential has no usable access token', 'INVALID_CREDENTIAL');
        const key = accountCacheKey(credential);
        const state = this.stateFor(key);
        if (!force && state.parsed && state.report && Date.now() < state.expiresAt) {
            if (!includeTierAndQuota || state.fullReport) {
                this.lastAccountKey = key;
                return {
                    parsed: state.parsed,
                    definitions: this.definitionsForReport(state.report),
                    report: state.report,
                };
            }
        }
        let parsed;
        let tier = force ? undefined : state.report?.tier;
        let quotaGroups = force ? [] : state.quotaGroups;
        let fullReport = state.fullReport;
        try {
            if (includeTierAndQuota) {
                // Whatever the credential wait already consumed comes out of the budget.
                const remainingBudget = Math.max(1_000, this.probeTotalBudgetMs - (Date.now() - startedBudget));
                const tierDeadline = createDeadline(remainingBudget);
                try {
                    const [probedParsed, fetchedTier, fetchedQuota] = await Promise.all([
                        this.probeAvailableModels(credential.accessToken, credential.projectId, undefined, remainingBudget),
                        typeof this.auth.getAccountTier === 'function'
                            ? this.auth.getAccountTier(tierDeadline.signal, force).catch(() => undefined)
                            : Promise.resolve(undefined),
                        this.probeQuotaSummary(credential.accessToken, credential.projectId, undefined, remainingBudget).catch(() => []),
                    ]);
                    parsed = probedParsed;
                    if (fetchedTier !== undefined)
                        tier = fetchedTier;
                    if (fetchedQuota.length > 0)
                        quotaGroups = fetchedQuota;
                    fullReport = true;
                }
                finally {
                    tierDeadline.dispose();
                }
            }
            else {
                parsed = await this.probeAvailableModels(credential.accessToken, credential.projectId, undefined, Math.max(1_000, this.probeTotalBudgetMs - (Date.now() - startedBudget)));
                fullReport = false;
            }
            if (this.generation === gen)
                state.lastErrorAt = 0;
        }
        catch (error) {
            if (this.generation === gen) {
                state.lastErrorAt = Date.now();
                this.lastAccountKey = key;
            }
            throw error;
        }
        const checkedAt = new Date().toISOString();
        const { definitions, report } = buildReportFromParsed(parsed, checkedAt, tier, quotaGroups);
        if (this.generation === gen) {
            state.parsed = parsed;
            state.report = report;
            state.quotaGroups = quotaGroups;
            state.fullReport = fullReport;
            state.expiresAt = Date.now() + this.ttlMs;
            this.lastAccountKey = key;
            for (const item of report.available) {
                if (item.remainingFraction !== undefined && item.remainingFraction > 0) {
                    this.clearAccountQuotaExhausted(key, item.id);
                }
            }
            this.writeDiskCache(key, definitions, report);
        }
        this.logger.debug('catalog', 'live catalog refreshed', {
            accountKey: key,
            enabled: report.available.length,
            unavailable: report.unavailable.length,
        });
        return { parsed, definitions, report };
    }
    definitionsForReport(report) {
        const byId = new Map(MODEL_DEFINITIONS.map((definition) => [definition.id, definition]));
        return report.available
            .map((item) => byId.get(item.id))
            .filter((definition) => definition !== undefined);
    }
    offlineReport(accountKey, errorMessage) {
        this.lastAccountKey = accountKey;
        const cached = this.accountCaches.get(accountKey);
        if (cached?.report) {
            return {
                definitions: this.definitionsForReport(cached.report),
                report: { ...cached.report, source: 'cached', error: errorMessage },
            };
        }
        const fromDisk = this.readDiskCache(accountKey);
        if (fromDisk) {
            const state = this.stateFor(accountKey);
            state.report = fromDisk.report;
            const byId = new Map(MODEL_DEFINITIONS.map((definition) => [definition.id, definition]));
            const definitions = fromDisk.availableIds
                .map((id) => byId.get(id))
                .filter((definition) => definition !== undefined);
            return {
                definitions: definitions.length > 0 ? definitions : this.definitionsForReport(fromDisk.report),
                report: { ...fromDisk.report, source: 'cached', error: errorMessage },
            };
        }
        const available = MODEL_DEFINITIONS.map((definition) => ({
            id: definition.id,
            name: definition.name,
            efforts: definition.efforts.map((effort) => effort.id),
            contextWindow: definition.contextWindow,
            maxOutputTokens: defaultMaxOutput(definition),
            status: 'available',
        }));
        return {
            definitions: [...MODEL_DEFINITIONS],
            report: {
                source: 'fallback-snapshot',
                checkedAt: new Date().toISOString(),
                error: errorMessage,
                quotaGroups: [],
                available,
                unavailable: [],
            },
        };
    }
    async probeAvailableModels(accessToken, projectId, signal, budgetMs = this.probeTotalBudgetMs) {
        let lastError;
        const deadline = Date.now() + budgetMs;
        for (const endpoint of this.endpoints) {
            const remaining = deadline - Date.now();
            if (remaining <= 0)
                break;
            const attemptTimeoutMs = Math.min(this.probeTimeoutMs, remaining);
            try {
                const value = await this.postJson(endpoint, PATH_AVAILABLE_MODELS, accessToken, projectId ? { project: projectId } : {}, projectId !== undefined, attemptTimeoutMs, signal);
                return parseLiveCatalog(value);
            }
            catch (error) {
                lastError = error;
                if (isGatewayError(error) && (error.code === 'ABORTED' || error.code === 'AUTH'))
                    throw error;
                this.logger.debug('catalog', 'live catalog endpoint failed', { endpoint, error: String(error).slice(0, 200) });
            }
        }
        throw lastError instanceof Error ? lastError : new GatewayError('Live model catalog unavailable', 'TRANSPORT');
    }
    async probeQuotaSummary(accessToken, projectId, signal, budgetMs = this.probeTotalBudgetMs) {
        const deadline = Date.now() + budgetMs;
        for (const endpoint of this.endpoints) {
            const remaining = deadline - Date.now();
            if (remaining <= 0)
                break;
            const attemptTimeoutMs = Math.min(this.probeTimeoutMs, remaining);
            try {
                const value = await this.postJson(endpoint, PATH_QUOTA, accessToken, projectId ? { project: projectId } : {}, false, attemptTimeoutMs, signal);
                return parseQuotaSummary(value);
            }
            catch (error) {
                if (isGatewayError(error) && error.code === 'ABORTED')
                    throw error;
            }
        }
        return [];
    }
    async postJson(endpoint, apiPath, accessToken, body, retryEmptyOn403, timeoutMs, signal) {
        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort(new Error('catalog probe timeout'));
        }, timeoutMs);
        const onOuterAbort = () => controller.abort(signal?.reason);
        signal?.addEventListener('abort', onOuterAbort, { once: true });
        if (signal?.aborted)
            controller.abort(signal.reason);
        try {
            let response = await this.transport.request({
                url: `${endpoint}${apiPath}`,
                accessToken,
                body: JSON.stringify(body),
                signal: controller.signal,
            });
            if (response.status === 403 && retryEmptyOn403) {
                const retry = await this.transport.request({
                    url: `${endpoint}${apiPath}`,
                    accessToken,
                    body: JSON.stringify({}),
                    signal: controller.signal,
                });
                if (retry.ok) {
                    await cancelResponse(response);
                    response = retry;
                }
                else {
                    await cancelResponse(retry);
                }
            }
            if (!response.ok) {
                const text = await readBoundedText(response, 8192, controller.signal).catch(() => '');
                await cancelResponse(response);
                if (response.status === 401 || response.status === 403) {
                    throw new GatewayError('Antigravity rejected the credential during model discovery', 'AUTH', { status: response.status });
                }
                throw new GatewayError(`Catalog endpoint failed (${response.status}): ${text.slice(0, 200)}`, 'TRANSPORT', { status: response.status });
            }
            const text = await readBoundedText(response, MAX_CATALOG_BYTES, controller.signal);
            try {
                return JSON.parse(text);
            }
            catch {
                throw new GatewayError('The Antigravity live model catalog was not JSON', 'PROTOCOL_DRIFT');
            }
        }
        catch (error) {
            if (timedOut && !signal?.aborted) {
                throw new GatewayError(`Antigravity catalog probe timed out after ${timeoutMs}ms`, 'TIMEOUT', { cause: error });
            }
            throw error;
        }
        finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onOuterAbort);
        }
    }
    readDiskMap() {
        if (!this.cacheFile)
            return {};
        try {
            if (!fs.existsSync(this.cacheFile))
                return {};
            const value = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
            if (!isRecord(value))
                return {};
            if (value.version === 2 && isRecord(value.entries)) {
                const out = {};
                for (const [k, entry] of Object.entries(value.entries)) {
                    if (isRecord(entry) && entry.accountKey === k && Array.isArray(entry.availableIds) && isRecord(entry.report)) {
                        out[k] = entry;
                    }
                }
                return out;
            }
            if (typeof value.accountKey === 'string' && Array.isArray(value.availableIds) && isRecord(value.report)) {
                return { [value.accountKey]: value };
            }
            return {};
        }
        catch {
            return {};
        }
    }
    readDiskCache(accountKey) {
        if (!this.cacheFile || !accountKey)
            return undefined;
        return this.readDiskMap()[accountKey];
    }
    writeDiskCache(accountKey, definitions, report) {
        if (!this.cacheFile)
            return;
        try {
            const map = this.readDiskMap();
            map[accountKey] = {
                accountKey,
                checkedAt: report.checkedAt,
                availableIds: definitions.map((definition) => definition.id),
                report,
            };
            writeFileAtomicSync(this.cacheFile, JSON.stringify({ version: 2, entries: map }));
        }
        catch {
            // Cache persistence is best-effort.
        }
    }
}
//# sourceMappingURL=catalog.js.map
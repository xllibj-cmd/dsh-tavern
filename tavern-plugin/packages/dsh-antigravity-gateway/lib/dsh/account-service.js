/**
 * Account service: one implementation, two callers (settings UI + /agw
 * commands). RPC routes live under `/api/antigravity-gateway-account/*`.
 */
import fs from 'node:fs';
import { accountCacheKey } from '../core/catalog.js';
import { noopLogger } from '../core/logger.js';
import { writeFileAtomicSync } from '../shared/fs-atomic.js';
import { GatewayError } from '../shared/errors.js';
import { isRecord } from '../shared/guards.js';
import { ACCOUNT_ENDPOINTS, ACCOUNT_RPC_NAMESPACE, } from '../shared/rpc-contracts.js';
import { LOOPBACK_REQUIRED_MESSAGE, RpcBadRequestError, accountModeFor, registerRpcNamespace, } from './rpc.js';
export { ACCOUNT_RPC_NAMESPACE, LOOPBACK_REQUIRED_MESSAGE, accountModeFor };
export class AccountService {
    auth;
    catalog;
    oauthPort;
    loginTimeoutMs;
    providers;
    preferencesFile;
    logger;
    autoSwitchEnabled;
    constructor(options) {
        this.auth = options.auth;
        this.catalog = options.catalog;
        this.oauthPort = options.oauthPort;
        this.loginTimeoutMs = options.loginTimeoutMs;
        this.providers = options.providers?.length ? [...options.providers] : ['antigravity-gateway'];
        this.preferencesFile = options.preferencesFile;
        this.logger = options.logger ?? noopLogger;
        this.autoSwitchEnabled = this.readStoredAutoSwitch() ?? options.autoSwitchAccount ?? false;
    }
    getAutoSwitchAccount() {
        return this.autoSwitchEnabled;
    }
    readStoredAutoSwitch() {
        if (!this.preferencesFile)
            return undefined;
        try {
            if (!fs.existsSync(this.preferencesFile))
                return undefined;
            const parsed = JSON.parse(fs.readFileSync(this.preferencesFile, 'utf8'));
            if (isRecord(parsed) && typeof parsed.autoSwitchAccount === 'boolean') {
                return parsed.autoSwitchAccount;
            }
            return undefined;
        }
        catch {
            return undefined;
        }
    }
    writeStoredAutoSwitch(enabled) {
        if (!this.preferencesFile)
            return true;
        try {
            let existing = {};
            if (fs.existsSync(this.preferencesFile)) {
                try {
                    const parsed = JSON.parse(fs.readFileSync(this.preferencesFile, 'utf8'));
                    if (isRecord(parsed))
                        existing = parsed;
                }
                catch {
                    existing = {};
                }
            }
            writeFileAtomicSync(this.preferencesFile, JSON.stringify({ ...existing, autoSwitchAccount: enabled }, null, 2));
            return true;
        }
        catch (error) {
            this.logger.warn('account', 'failed to persist auto-switch preference', {
                error: String(error).slice(0, 200),
            });
            return false;
        }
    }
    async status() {
        const base = await this.auth.status();
        return {
            ...base,
            providers: [...this.providers],
            autoSwitchAccount: this.autoSwitchEnabled,
        };
    }
    /** Start sign-in; returns the authorization URL for manual opening. */
    async login() {
        const handle = await this.auth.login({ port: this.oauthPort, timeoutMs: this.loginTimeoutMs });
        handle.done.then(async (res) => {
            const key = accountCacheKey({
                ...(res?.accountId ? { id: res.accountId } : {}),
                ...(res?.projectId ? { projectId: res.projectId } : {}),
                ...(res?.email ? { email: res.email } : {}),
            });
            this.catalog.invalidate(key === 'default' ? undefined : key);
            this.catalog.onActiveAccountChanged?.();
            void this.catalog.list().catch(() => { });
        }, () => { });
        return { url: handle.url };
    }
    cancel() {
        return { cancelled: this.auth.cancelLogin() };
    }
    async logout(options = {}) {
        let removedKey;
        if (!options.all) {
            const before = await this.auth.status();
            const target = options.accountId
                ? before.accounts?.find((a) => a.id === options.accountId)
                : before.accounts?.find((a) => a.id === before.activeAccountId);
            if (target) {
                removedKey = accountCacheKey(target);
            }
        }
        await this.auth.logout(options.accountId, options.all === true);
        this.catalog.invalidate(options.all ? undefined : removedKey);
        this.catalog.onActiveAccountChanged?.();
        // Report the observable result: a store that still holds a grant is not signed out.
        const after = await this.auth.status();
        return {
            loggedOut: after.loggedIn === false,
            ...(after.activeAccountId ? { activeAccountId: after.activeAccountId } : {}),
        };
    }
    async import() {
        const result = await this.auth.importFromAntigravityAuth();
        const key = accountCacheKey(result);
        this.catalog.invalidate(key === 'default' ? undefined : key);
        this.catalog.onActiveAccountChanged?.();
        void this.catalog.list().catch(() => { });
        return result;
    }
    async switch(accountId) {
        if (typeof accountId !== 'string' || accountId.trim().length === 0) {
            throw new RpcBadRequestError('accountId is required');
        }
        const active = await this.auth.switchAccount(accountId.trim());
        this.catalog.onActiveAccountChanged?.();
        void this.catalog.list().catch(() => { });
        return { active };
    }
    setAutoSwitch(enabled) {
        if (typeof enabled !== 'boolean') {
            throw new RpcBadRequestError('enabled must be a boolean');
        }
        if (!enabled) {
            // Disable first: the next request is safe even when the preference write fails.
            this.autoSwitchEnabled = false;
            if (!this.writeStoredAutoSwitch(false)) {
                throw new GatewayError('Auto-switch is disabled for this session but the preference could not be saved', 'TRANSPORT');
            }
            this.logger.info('account', 'auto-switch preference updated', { autoSwitchAccount: false });
            return { autoSwitchAccount: false };
        }
        if (!this.writeStoredAutoSwitch(true)) {
            throw new GatewayError(this.autoSwitchEnabled
                ? 'The auto-switch preference could not be saved; the previous setting stays in effect'
                : 'The auto-switch preference could not be saved; it stays disabled', 'TRANSPORT');
        }
        this.autoSwitchEnabled = true;
        this.logger.info('account', 'auto-switch preference updated', { autoSwitchAccount: true });
        return { autoSwitchAccount: true };
    }
    async models(options = {}) {
        const status = await this.auth.status();
        const accountCount = status.accounts?.length ?? (status.loggedIn ? 1 : 0);
        const activeAccount = status.loggedIn
            ? {
                id: status.activeAccountId ?? 'default',
                ...(status.email ? { email: status.email } : {}),
                ...(status.projectId ? { projectId: status.projectId } : {}),
            }
            : undefined;
        const common = {
            providers: [...this.providers],
            autoSwitchAccount: this.autoSwitchEnabled,
            accountCount,
            ...(activeAccount ? { activeAccount } : {}),
        };
        if (typeof this.catalog.getAvailabilityReport === 'function') {
            const report = await this.catalog.getAvailabilityReport({ force: options.force === true });
            return { ...report, models: report.available, ...common };
        }
        const definitions = await this.catalog.list();
        return {
            models: definitions.map((definition) => ({
                id: definition.id,
                name: definition.name,
                efforts: definition.efforts.map((effort) => effort.id),
                ...(definition.description !== undefined ? { description: definition.description } : {}),
            })),
            ...common,
        };
    }
    /** Dispatch one validated RPC endpoint call. */
    async dispatch(endpoint, payload) {
        switch (endpoint) {
            case 'status':
                return this.status();
            case 'login':
                return this.login();
            case 'cancel':
                return this.cancel();
            case 'logout':
                return this.logout({
                    ...(typeof payload?.accountId === 'string' ? { accountId: payload.accountId } : {}),
                    ...(payload?.all === true ? { all: true } : {}),
                });
            case 'import':
                return this.import();
            case 'models':
                return this.models({ force: payload?.force === true });
            case 'switch':
                return this.switch(typeof payload?.accountId === 'string' ? payload.accountId : '');
            case 'auto-switch':
                return this.setAutoSwitch(payload?.enabled);
        }
    }
}
/**
 * Register the account RPC routes behind the loopback guard. A blocked
 * composition registers inert routes that never reach the service.
 */
export function registerAccountAccess(ctx, service, logger = noopLogger) {
    return registerRpcNamespace(ctx, {
        namespace: ACCOUNT_RPC_NAMESPACE,
        endpoints: ACCOUNT_ENDPOINTS,
        requireLoopback: true,
        blockedLogScope: 'account',
        blockedLogMessage: 'account RPC blocked: WebServer is not loopback-bound',
        logger,
        handle: (endpoint, payload) => service.dispatch(endpoint, payload),
    });
}
//# sourceMappingURL=account-service.js.map
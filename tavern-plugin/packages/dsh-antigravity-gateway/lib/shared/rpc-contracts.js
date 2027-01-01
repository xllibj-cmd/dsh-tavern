/**
 * Shared RPC channel, namespace, endpoint, and DTO contracts between the DSH
 * host services (`src/dsh/*`) and the settings UI (`client.js`).
 */
export const RPC_CHANNEL = '/api';
export const ACCOUNT_RPC_NAMESPACE = 'antigravity-gateway-account';
export const ACCOUNT_ENDPOINTS = ['status', 'login', 'cancel', 'logout', 'import', 'models', 'switch', 'auto-switch'];
export const LOG_RPC_NAMESPACE = 'antigravity-gateway-logs';
export const LOG_ENDPOINTS = ['read', 'stat', 'clear', 'level'];
export const REQUEST_DIAGNOSTICS_VERSION = 1;
export const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'off'];
export function isValidLogLevel(value) {
    return typeof value === 'string' && LOG_LEVELS.includes(value);
}
//# sourceMappingURL=rpc-contracts.js.map
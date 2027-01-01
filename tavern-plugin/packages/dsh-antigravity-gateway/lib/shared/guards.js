/**
 * Shared runtime type guards, numeric bounds, and caller-abort helpers.
 * Zero DSH or I/O dependencies.
 */
import { GatewayError } from './errors.js';
export function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function boundedString(value, max = 512) {
    return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
}
export function stringValue(value) {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}
export function numberValue(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
export function parseFraction(value) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return undefined;
    return Math.min(Math.max(value, 0), 1);
}
export function parsePositiveInt(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}
export function boundedInteger(value, min, max, field) {
    if (!Number.isFinite(value))
        throw new GatewayError(`${field} must be a finite number`, 'INVALID_REQUEST');
    return Math.min(Math.max(Math.round(value), min), max);
}
/**
 * A deadline signal backed by a referenced timer.
 *
 * `AbortSignal.timeout()` uses an unref'd timer, so a pending caller can be
 * reported as never settling when nothing else keeps the loop alive (bundlers,
 * tests, or a host with no other handles). This keeps the wait observable and
 * aborts with the given reason; pass a parent signal to link cancellation.
 */
export function createDeadline(ms, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(options.reason ?? new GatewayError('The operation exceeded its deadline', 'TIMEOUT')), ms);
    const parent = options.signal;
    const onAbort = () => controller.abort(parent?.reason);
    if (parent) {
        if (parent.aborted)
            controller.abort(parent.reason);
        else
            parent.addEventListener('abort', onAbort, { once: true });
    }
    return {
        signal: controller.signal,
        dispose() {
            clearTimeout(timer);
            parent?.removeEventListener('abort', onAbort);
        },
    };
}
/**
 * Race a shared promise against one caller's AbortSignal without aborting the
 * underlying work for other concurrent waiters.
 */
export function raceWithAbort(promise, signal, message = 'The Antigravity request was cancelled') {
    if (!signal)
        return promise;
    if (signal.aborted)
        return Promise.reject(new GatewayError(message, 'ABORTED'));
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            reject(new GatewayError(message, 'ABORTED'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then((value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
        }, (error) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
        });
    });
}
//# sourceMappingURL=guards.js.map
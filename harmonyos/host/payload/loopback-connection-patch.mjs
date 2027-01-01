import { createHash } from 'node:crypto';
const hash = (value) => createHash('sha256').update(value).digest('hex');
export const PATCH_VERSION = 'native-loopback-network-v1';
const BASELINE = '319cc46762af6ccb7ac74c9bab37ab8377be212dad9de4dba1f892b7e5b4d8a1';
export function patchLoopbackConnection(input) {
  const beforeSha256 = hash(input);
  if (beforeSha256 !== BASELINE) throw Error(PATCH_VERSION + ': baseline SHA256 mismatch');
  const before = 'function watchBrowserNetwork(controller) {\n\t\t\tconst browser = globalThis.window;';
  if (input.split(before).length !== 2) throw Error(PATCH_VERSION + ': sentinel drift');
  // navigator.onLine describes an external network, not this process's loopback
  // carrier. Keep real WebSocket errors/backoff; never mutate navigator or force
  // a connection generation. Only the native host boot declaration opts in.
  const after =
    before +
    `
            // DSH_OHOS_NATIVE_LOOPBACK_NETWORK_V1
            if (typeof globalThis.__DSH_HARMONY_BOOT_ID__ === "string"
                && typeof location !== "undefined" && isLoopbackHostname(location.hostname)) return () => {};
`;
  const code = input.replace(before, after);
  return { code, audit: { version: PATCH_VERSION, beforeSha256, afterSha256: hash(code) } };
}

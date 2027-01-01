# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| `v3.6-harmony` branch and the latest `v3.6.0-harmony.*` pre-release | :white_check_mark: |
| `main` | :x: — older upstream baseline, lags behind the HarmonyOS line |

Security fixes land on `v3.6-harmony` and ship in the next `v3.6.0-harmony.*` pre-release. Older pre-releases do not get separate patches.

## Reporting a vulnerability

Use GitHub private vulnerability reporting: **Security → Report a vulnerability** on this repository. It reaches the maintainer directly and allows shipping a fix together with an advisory. Please do not open a public issue or discussion with exploit details.

This is an individually maintained project; the target is to acknowledge a report within 7 days. If a report stays unanswered after that, follow up through the same channel.

Include the release (`v3.6.0-harmony.N`), the device type (`phone`, `tablet` or `2in1`), a reproduction or proof of concept, and the host logs when available (`node-status.json` and `node-crash.log` live in the host root directory).

## Trust model

Read this before reporting. Several things that look like sandbox escapes are documented design decisions.

### Content you import is code

- **Character cards and world-info scripts** run on the host through `tavern-plugin/lib/domain/server-script-worker.js`, inside a `node:vm` context backed by a jsdom window that emulates a browser iframe. Scripts can use the Web APIs that window exposes, including dynamic `import()` of remote URLs. `node:vm` is **not** a security boundary. Import cards only from sources you trust. This mirrors the upstream Tavern design and is not treated as a vulnerability.
- **STcontext preset hooks** prefer a QuickJS WebAssembly runtime with no host bindings. On the jitless HarmonyOS runtime (no WebAssembly) they fall back to `node:vm` with a null-prototype sandbox, no host functions, module loader, network, filesystem, timers or credentials, a 1–2000 ms timeout, an 8 MiB output cap, WebAssembly code generation disabled, and `eval`/`Function` removed in template mode. Treat this as best-effort isolation for a documented gap, not a hard boundary.
- **Third-party plugins**, whether user plugins under the data root or bundled ones such as `dsh-antigravity-gateway`, run with the full privileges of the host process. Bundled third-party plugins ship disabled and are enabled explicitly from the plugin page.
- Build-time `vm.Script` in `bin/` and the `new Function` in `chat-answer-boot-patch.js` only handle first-party artefacts.

### HarmonyOS host surface

- The web UI listens on `127.0.0.1` only. The entry URL goes through DSH's cookie exchange and is verified at boot (`authenticatedUrl`, `verifyAuthenticatedEntry`); DSH enforces the cookie-based authentication for the UI and RPC endpoints.
- WebView debugging is enabled only in verification builds (`setWebDebuggingAccess`).
- Provider and plugin credentials live in the host credential store; they are never written to `settings.json` or bundled into client code.

### Supply chain and releases

- Dependencies are locked in `pnpm-lock.yaml`; CI installs with `--frozen-lockfile`. `pnpm audit --prod` runs in CI as a non-blocking report.
- Pre-releases attach an **unsigned** HAP. Verify its SHA-256 against the release notes before signing or installing.
- The vendored copy of `dsh-antigravity-gateway` carries a small local patch; it is listed in the `THIRD_PARTY_NOTICE.md` next to the package. Keep that list in sync when updating the vendored version.

### Out of scope

- Code execution by a card or plugin you deliberately imported.
- Issues that need physical access to an unlocked device or root privileges on it.
- Vulnerabilities in upstream DSH packages (`@deepseek-ai/*`); report those to DeepSeek.

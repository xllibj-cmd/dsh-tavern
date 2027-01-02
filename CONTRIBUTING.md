# Contributing

DSH Tavern is a role-play front end on top of the DSH agent runtime. This repository carries the HarmonyOS port line. Code conventions for agents live in [AGENTS.md](AGENTS.md), architecture notes in [docs/](docs/README.md), and the HarmonyOS host guide in [harmonyos/host/README.md](harmonyos/host/README.md).

## Toolchain

- Node `24.12.0` (`.nvmrc`, for version managers) and pnpm `11.8.0` (`packageManager`, picked up by corepack).
- Building the HarmonyOS HAP additionally needs the OHOS command-line tools or DevEco Studio; see [harmonyos/host/README.md](harmonyos/host/README.md).
- `pnpm install`. The lockfile is authoritative; CI installs with `--frozen-lockfile`.

## Branches

- `main` mirrors an older upstream baseline and lags behind the HarmonyOS line. Do not send changes there.
- `v3.6-harmony` is the HarmonyOS port line and the default target for pull requests and fixes.
- Releases are cut from `v3.6-harmony` as `v3.6.0-harmony.N` pre-releases with an unsigned HAP attached.

## Before you commit

1. **Tests.** Run the files you touched with `node --test tests/<name>.test.mjs`. Most tests need nothing but Node. `bin/test-tavern.mjs` drives the full suite and needs a real DSH runtime installed. Some HarmonyOS tests skip themselves when no staged runtime tree is present; that is expected.
2. **Lint and format.** `pnpm lint` runs `biome ci`; `pnpm format` rewrites in place. Biome only covers the HarmonyOS-owned JavaScript listed in `biome.json` (`harmonyos/**`, the HarmonyOS tests and fixtures, the HarmonyOS audit scripts, and the handful of files the port added under `tavern-plugin/lib/domain`). Upstream files are deliberately left untouched so merges stay clean. Add new HarmonyOS files to `files.includes` so they are covered. The authoritative list is what the branch added on top of the upstream v3.6 baseline (the parent of the first HarmonyOS commit): `git diff --diff-filter=A --name-only <base>..HEAD -- '*.js' '*.mjs' '*.cjs'`, minus vendored packages. Packages that upstream ships, such as the narrative plugins, stay out even when the port modifies them.
3. **Audits.** `node bin/check-child-process-error-listener.mjs` (every async `spawn`/`fork` needs an `error` listener) and `node bin/check-empty-catch.mjs` (no empty `catch` in host code; a comment inside the block documents an intentional ignore; needs `acorn` from the workspace install).

CI runs the same checks on `main`, `v*-harmony` and pull requests. [quality.yml](.github/workflows/quality.yml) gates on Biome, the two audits and 50% line coverage of `harmonyos/**`; the four upstream `*-checks` workflows run their test subsets.

## Commits and pull requests

- Conventional Commits in English (`fix(harmonyos): …`, `ci: …`, `docs: …`), one logical change per commit.
- Describe the behaviour change, how it was verified, and link the issue. Screenshots help for UI changes.
- Keep vendored packages byte-identical to their npm release. A local patch is documented in the `THIRD_PARTY_NOTICE.md` next to the vendored package.

## Changing the HarmonyOS host

The host runs a staged snapshot of the runtime, so source edits do not take effect until the tree is re-staged.

1. Re-stage with `node harmonyos/host/tools/stage-tavern-runtime.mjs`.
2. Run the HarmonyOS tests (`node --test tests/harmonyos-*.test.mjs`) and the verification passes described in `harmonyos/host/VERIFICATION*.md`.
3. Bump the default `runtimeSequence` in `harmonyos/host/tools/build.mjs`, build with `node harmonyos/host/tools/build.mjs`, and verify the embedded payload before attaching the HAP to a release.
4. Commit the regenerated `runtime-payload.json` together with the change.

Rules that are easy to get wrong:

- Never hand-edit generated files: the `*/lib/client.js` bundles and `runtime-payload.json`. Run `pnpm build:client` instead.
- The CRLF shims and fixtures listed under `overrides` in `biome.json` are byte-checked; keep their bytes and line endings.
- `.git-blame-ignore-revs` hides the one-off formatter commit. Append large mechanical rewrites there.

## Reporting bugs

Open an issue with the bug template. Include the release (`v3.6.0-harmony.N`), device type (`phone`, `tablet`, `2in1`), steps to reproduce, and the host logs from the host root (`node-status.json`, `node-crash.log`). Remove credentials and personal data before attaching anything. Security problems go through [SECURITY.md](.github/SECURITY.md) instead of a public issue.

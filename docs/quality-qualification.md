# Quality qualification

[Agentic Engineering Baseline v1.9](https://fitchhub.com/standards/agent-baseline/v1.9.md) · [Strict Oxlint and Oxfmt v6.5](https://fitchhub.com/standards/oxlint-oxfmt/v6.5.md) · [ISO C23 v1.4.2](https://fitchhub.com/standards/c23/v1.4.2.md)

[Standards record](../.fitchhub/standards-record.json) · [Supported runtimes](reference.md#requirements) · [Verification commands](development.md#install-and-verify) · [Required CI](../.github/workflows/pi-compatibility.yml)

## Standards record and waivers

[`.fitchhub/standards-record.json`](../.fitchhub/standards-record.json) pins the adopted editions. It records no standing waivers or `sizeOverrides`.

- **Waiver enforcement:** `node scripts/check-waivers.mjs --probe` checks the record format, tracked scope, expiry, and any removal probes. It fails when a probe shows that its waiver is no longer needed or the probe itself breaks.
- **Size gate:** [`scripts/check-size.sh`](../scripts/check-size.sh) checks tracked source and test files against the shared byte and physical-line ceilings, honoring finite overrides in the record and generated or ignored file classifications.

## Declaration qualification

The [host typecheck](../tsconfig.json) checks maintained TypeScript, Roam web JSX, and JavaScript tooling. The [build project](../tsconfig.build.json) emits the shipped declarations. `scripts/check-policy.ts` verifies effective compiler options, import closure, and the absence of handwritten `.d.ts` files.

The development install overrides `ws` only under `@earendil-works/pi-roam@1.12.0`, which pins 8.23.2. Remove the override when updating to a Roam release that resolves a fixed version, then verify with `npm ci`, `npm ls ws`, `npm audit`, and `npm run check:roam`.

`skipLibCheck: true` is limited to the host typecheck and its declaration build. With `skipLibCheck: false` and exact optional properties enabled, the official 1.12.0 SDKs report `TS2344` at `@earendil-works/chord/dist/contracts/evolve.d.ts:24` (`MembersShape`) and `@earendil-works/pi-roam/dist/src/api/v1/index.d.ts:90` (`Principal`), plus `TS7016` for `ws` in `pi-roam/dist/src/api/v1/server.d.ts`. The UI declarations also reference DOM globals absent from the Node project. Recheck both projects with `--noEmit --skipLibCheck false` on SDK updates.

The [host tests](../test/roam-plugin-pack.test.ts) exercise all three packed runtime imports and strictly check the independent root declarations. Official 1.12.0 cannot strictly check the Durable and Roam subpaths because of the SDK errors above.

On pull requests and again for the retained release candidate, [the external consumer](../scripts/check-packed.ts) installs the actual `.tgz` with the corrected SDK packages built from the resolved Fitch Pi commit. It checks `.`, `./durable`, and `./roam/contract` together using NodeNext, `strict: true`, `exactOptionalPropertyTypes: true`, and `skipLibCheck: false`, then loads them in Node. The SDK cache includes Roam and is separate from the public coding host artifact.

## Verification architecture

- **Lint, formatting, and policy:** [Oxlint](../.oxlintrc.json) runs type-aware checks with the Node plugin plus React and `jsx-a11y` overrides scoped to `roam/`. Only `test/*.test.ts` receives the top-level `nodeTest` registration alias allowance; nested `t.test` calls must be awaited or returned. [`scripts/language-policy.ts`](../scripts/language-policy.ts) enforces stack-safe spread limits across `src/`, `extensions/`, and `roam/` and prevents production modules from importing test-only helpers. [Oxfmt](../.oxfmtrc.json) owns formatting for supported files, while npm owns `package-lock.json`.
- **Native C23 verification:** [`scripts/native.mjs`](../scripts/native.mjs) defines strict C23 compiler flags. The [native checks](development.md#platform-and-host-prerequisites) cover formatting, banned C APIs and VLAs, standalone headers, Clang Static Analyzer, fatal sanitizers where supported, forced fallback, and release fixtures with always-active checks. Static prebuild checks cover exports, Linux x64 ELF and glibc 2.35 constraints, and Android arm64 ELF, 16 KiB load alignment, and its Android identification note. ABI inspection does not qualify runtime execution.
- **Host CI:** The [compatibility workflow](../.github/workflows/pi-compatibility.yml) checks official Pi (declared and latest) on macOS arm64, Fitch Pi on Linux x64, and Git consumers on Node 26. CI requires the Roam CLI check and its Node 26.15.1 minimum. The [release workflow](../.github/workflows/npm-release.yml) qualifies the packed tarball.

## Workflow policy

[`scripts/check-workflows.sh`](../scripts/check-workflows.sh) verifies full 40-character commit SHAs for external actions and reusable workflows, including first-party calls. Container images require a digest, and relative workflow calls resolve to the caller commit. Host qualification, release, and versioning share one pinned automation commit across reusable calls, literal inputs, and checkouts. Repository and input names are case-insensitive; paths and revisions are not.

The check runs `shellcheck -x` on the workflow and size scripts and runs `actionlint` on all workflows. The sole parser workaround is the exact `concurrency.queue` diagnostic in [`npm-version.yml`](../.github/workflows/npm-version.yml): `yq` verifies `queue: max` with no cancellation before `actionlint` ignores that diagnostic in that file.

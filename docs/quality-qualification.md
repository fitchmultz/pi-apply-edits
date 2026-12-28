# Quality qualification

[Agentic Engineering Baseline v1.5](https://fitchhub.com/standards/agent-baseline/v1.5.md) · [Strict Oxlint and Oxfmt v6.2](https://fitchhub.com/standards/oxlint-oxfmt/v6.2.md) · [ISO C23 v1.2](https://fitchhub.com/standards/c23/v1.2.md)

[Supported runtimes](reference.md#requirements) · [Verification commands](development.md#install-and-verify) · [Required CI](../.github/workflows/pi-compatibility.yml)

## Ownership

- Use the [pinned npm and development tools](../package.json) with `npm ci`. The root [NodeNext project](../tsconfig.json) checks production (`extensions`, `src`, `scripts`), tests and their helpers (`test`), including the JavaScript addon builder. TypeScript checks negative cases separately from Node's runtime collection. There are no standalone templates, project references or maintained declarations. With `skipLibCheck: false`, the installed Pi provider declarations lack JSON import attributes and Google Gen AI references DOM globals. The scope check rejects handwritten declarations under `skipLibCheck: true`.
- [Oxlint](../.oxlintrc.json) retains the Node plugin and the repository's assertion, runtime spread and test-import checks. Only `test/*.test.ts` gets the `node:test` registration alias allowance. Keep `nodeTest` at module scope; await or return nested `t.test` calls. [Node plans](https://nodejs.org/docs/latest-v24.x/api/test.html#contextplancount-options) count exact `t.assert` calls and subtests, not the suite's `node:assert/strict` calls. They cannot replace checks for optional paths, swallowed assertion failures or local helpers. The three diagnostics share one Oxc traversal and one set of [helper bindings](../scripts/node-test-collector.ts).
- [Oxfmt](../.oxfmtrc.json) owns supported files, including hidden editor and workflow configuration. npm owns the lockfile. [esbuild](../scripts/build.mjs) generates `dist/extensions` for Pi. CI exercises Git consumers and the [automatic release workflow](../.github/workflows/npm-release.yml) qualifies the packed artifact.

## Adoption evidence, 27 December 2026

The migration based on [`7b81c9b`](https://github.com/fitchmultz/pi-apply-edits/commit/7b81c9b8ee10749ab7cc925fbcf14b8867b3f1b2) has verification input ID `b223c12aec128fff28911944da71070049422e1b`. Reproduce it from the checked-out revision, excluding this record:

```sh
git ls-files --stage -- extensions src scripts test native package.json package-lock.json tsconfig.json .oxlintrc.json .oxfmtrc.json .clang-format .github/workflows | git hash-object --stdin
```

- `npm ci --ignore-scripts` on Node 26.15.1 and npm 12.2.3 resolved Oxlint and `@oxlint/plugins` 1.99.0, Oxfmt 0.84.0, `oxc-parser` 0.163.0, tsrs 7.1.0, and TypeScript 7.1.2. The published directory companion (`npm:@fitchmultz/pi-change-working-dir@0.6.2`) passed all 22 runtime and unsupported-filesystem tests.
- Git's maintained JS/TS inventory, `npm run --silent lint -- --debug=files`, and `tsc --listFilesOnly` agreed on 121 paths: 56 extension/source modules, 30 scripts, 28 runtime suites, four helpers, and three negative type suites. The compiler also follows the imported `package.json` and `.oxlintrc.json`. `tsc --showConfig`, `oxlint --print-config`, `npm run policy:check`, `npm run lint`, `npm run typecheck`, and `npm run format:check` passed. [Profile checks](../scripts/quality-config.ts) cover production, ordinary tests, and negative type tests. No bulk suppressions or nested configs.
- On Apple Silicon, `node --test test/quality-*.test.ts test/native-metadata.test.ts test/linux-fs.test.ts test/macos-acl.test.ts test/runtime.test.ts test/unsupported-filesystem.test.ts` passed 96 tests, skipped 11 platform-specific cases, and failed none.

### Native verification (C23 Appendix B)

The hosted and Node-API 8 prebuild profiles cover `native/macos-acl.c`, `native/linux-fs.[ch]`, `native/compat_c23.h`, and the four `test/fixtures/*.c` programs and interposer. The [shared recipe](../scripts/native.mjs) enforces `-std=c23 -Wall -Wextra -Werror -Wpedantic -Wswitch-enum -Wformat=2 -Wconversion -Wsign-conversion -Wshadow`. Prebuilds use `-O2`. No C waivers. TSan is inapplicable: Node owns scheduling, each worker owns its job until completion, and no mutable C state is shared across concurrent jobs. The standalone fixtures are single-threaded.

| Target        | Compiler, sysroot, and verification                                                                                                                                                                                                                                                                                                                                                                              |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS arm64   | Apple Clang 21.0.0, SDK 27.3, deployment target 11.0. `npm run build:macos`, `otool -l`, and the shipped addon tests passed on macOS 27.3. CI retests an independent rebuild.                                                                                                                                                                                                                                    |
| Linux x64     | Cross-built with Clang/LLD 23, the Ubuntu 22.04 glibc 2.35 sysroot, and Node 24.22.3 headers. `readelf -l -d --version-info native/linux-x64.node` found only `libc.so.6`, no interpreter or `GLIBC_PRIVATE`, and a highest symbol version of `GLIBC_2.3`. `PI_APPLY_EDITS_REQUIRE_NATIVE=1 node --test test/linux-fs.test.ts` passed all five tests on glibc 2.35 and Node 24.22.3 under Docker. No musl claim. |
| Linux arm64   | Ubuntu 24.04, glibc 2.39, Node 24.22.3. Native fixtures passed under `CC=clang-19` (19.1.1) and `CC=gcc-14` (14.2.0). The Linux metadata test compiled the `dlsym` interposer and verified ACL/xattr preservation and refusal on injected failure. No arm64 glibc prebuild.                                                                                                                                      |
| Android arm64 | NDK r30 Clang 21, Bionic API 24, Node 24.22.3 headers. Strict cross-build and Clang analysis passed. `llvm-readelf -h -l -d -n -s` confirmed AArch64, API 24, only `libc.so`, and the Node-API registration export. Device execution was not verified in this revision.                                                                                                                                          |

`node scripts/check.ts native` passed on macOS and Linux arm64. It runs clang-format 23.1.8 (`--dry-run --Werror`), Clang Static Analyzer with fatal findings or GCC `-fanalyzer -Werror`, ASan and UBSan with recovery disabled plus `-fsanitize=function` on Clang, and separate `-O2` fixtures with assertions enabled. `-DCOMPAT_C23_FORCE_FALLBACK` repeats checked arithmetic, zero and nonzero leading-bit counts, bounded erasure, and Linux path and xattr size checks without relying on C23 libc availability.

All three tracked binaries matched their source and recipe digests. On Ubuntu 22.04 without a compiler, `npm pack` followed by `npm install --omit=dev` of the tarball produced a working `replace_text` tool. The same edit preserved the neighboring line and xattr both with the addon (three native jobs) and with the optional binary removed in a fresh process (zero). The macOS harness separately exercises clone and copy fallback.

### Workflow ownership

External actions use full commit IDs. First-party `fitchmultz/.github` workflows follow `@main`; the [resolver](https://github.com/fitchmultz/.github/blob/main/.github/workflows/resolve-hosts.yml) checks out `job.workflow_sha` unless given the release's automation revision. Both lanes consume the resolved revision. The required static job verifies the [actionlint 1.7.12 archive](https://github.com/rhysd/actionlint/releases/tag/v1.7.12) by SHA-256 and runs ShellCheck through actionlint. The [local command](development.md#platform-and-host-prerequisites) passed with ShellCheck 0.12.0. The [workflow gate](../scripts/check-workflows.sh) verifies `concurrency.queue: max` in [npm version](../.github/workflows/npm-version.yml) and ignores the [unrecognized key](https://github.com/rhysd/actionlint/issues/657) only there. Probes rejected the same key in other `.yml` and `.yaml` files, a changed queue value, and missing ShellCheck. Remove the ignore when actionlint recognizes that key.

## Historical v6.0 evidence: [PR #193](https://github.com/fitchmultz/pi-apply-edits/pull/193)

Compared with `6f92fc0` on Apple Silicon, Node 26.15.1 and npm 12.2.3. The frozen install resolved Oxlint and `@oxlint/plugins` 1.98.0, `oxc-parser` 0.163.0, Oxfmt 0.83.0, tsrs 7.1.0-rc.5 and TypeScript 7.1.2. The tsrs backend reports 7.1.1-rc; `tsc --noEmit` remains authoritative.

- Git inventory, `npm run --silent lint -- --debug=files` and `tsc --listFilesOnly` agreed on all 108 maintained paths: 52 shipped modules, 24 scripts (including one `.mjs`), 25 runtime suites, four test helpers and three negative type suites. `tsc --showConfig`, `oxlint --print-config`, policy, lint, typecheck and formatting passed. No bulk suppression file or nested configuration was present.
- Temporary CLI probes reported floating calls to the real `writeFiles` export from TS and JS, unawaited `t.test`, discarded callback results, assertion-free tests and unused directives. Top-level `nodeTest` passed. Removing all 20 expected-error comments in temporary type-test copies produced the intended diagnostics. The focused patch, alias, real Pi working-directory and native addon checks passed. See the linked review for integrated host results.

## QX-003 — exhaustive variant assertions

[Authorized sites](../scripts/quality-exceptions.json) bind each `node-test/no-conditional-assertions` next-line exception to its file, enclosing scenario, branch and operation. With Oxlint 1.99.0 the rule reports assertions conditional on the scenario even when both outcomes are tested. For example, a queued move must preserve link contents while a delete must leave no destination. Replacing these operations with a combined Boolean loses the native failure details.

Only the conditional diagnostic is waived. `node-test/valid-exceptions` still requires assertions on every arm, and `node-test/expect-assertions` checks passing paths. [Flow probes](../test/quality-flow.test.ts) reject empty arms and optional loops; [policy tests](../test/quality-policy.test.ts) reject moved, stale and duplicated exceptions. Recheck when the runner, plugin or any authorized scenario changes.

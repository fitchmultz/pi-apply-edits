# Quality qualification

[Strict Oxlint and Oxfmt Engineering Standard v6.0](https://fitchhub.com/standards/oxlint-oxfmt/v6.0.md) · [Supported runtimes](reference.md#requirements) · [Verification commands](development.md#install-and-verify) · [Required CI](../.github/workflows/pi-compatibility.yml)

## Ownership

- Use the [pinned npm and development tools](../package.json) with `npm ci`. The root [NodeNext project](../tsconfig.json) checks production (`extensions`, `src`, `scripts`), tests and their helpers (`test`), including the JavaScript addon builder. TypeScript checks negative cases separately from Node's runtime collection. There are no standalone templates, project references or maintained declarations. With `skipLibCheck: false`, the installed Pi provider declarations lack JSON import attributes and Google Gen AI references DOM globals. The scope check rejects handwritten declarations under `skipLibCheck: true`.
- [Oxlint](../.oxlintrc.json) retains the Node plugin and the repository's assertion, runtime spread and test-import checks. Only `test/*.test.ts` gets the `node:test` registration alias allowance. Keep `nodeTest` at module scope; await or return nested `t.test` calls. [Node plans](https://nodejs.org/docs/latest-v24.x/api/test.html#contextplancount-options) count exact `t.assert` calls and subtests, not the suite's `node:assert/strict` calls. They cannot replace checks for optional paths, swallowed assertion failures or local helpers. The three diagnostics share one Oxc traversal and one set of [helper bindings](../scripts/node-test-collector.ts).
- [Oxfmt](../.oxfmtrc.json) owns supported files, including hidden editor and workflow configuration. npm owns the lockfile. The Apple Silicon job exercises the shipped addon, verifies its C and recipe digest, then builds and tests a separate copy. Linux compiles the xattr fixture for its metadata tests. Pi loads the shipped TypeScript directly; CI exercises Git consumers and the [automatic release workflow](../.github/workflows/npm-release.yml) qualifies the packed artifact.

## Adoption evidence — [PR #193](https://github.com/fitchmultz/pi-apply-edits/pull/193)

Compared with `6f92fc0` on Apple Silicon, Node 26.15.1 and npm 12.2.3. The frozen install resolved Oxlint and `@oxlint/plugins` 1.98.0, `oxc-parser` 0.163.0, Oxfmt 0.83.0, tsrs 7.1.0-rc.5 and TypeScript 7.1.2. The tsrs backend reports 7.1.1-rc; `tsc --noEmit` remains authoritative.

- Git inventory, `npm run --silent lint -- --debug=files` and `tsc --listFilesOnly` agreed on all 108 maintained paths: 52 shipped modules, 24 scripts (including one `.mjs`), 25 runtime suites, four test helpers and three negative type suites. `tsc --showConfig`, `oxlint --print-config`, policy, lint, typecheck and formatting passed. No bulk suppression file or nested configuration was present.
- Temporary CLI probes reported floating calls to the real `writeFiles` export from TS and JS, unawaited `t.test`, discarded callback results, assertion-free tests and unused directives. Top-level `nodeTest` passed. Removing all 20 expected-error comments in temporary type-test copies produced the intended diagnostics. The focused patch, alias, real Pi working-directory and native addon checks passed. See the linked review for integrated host results.

## QX-003 — exhaustive variant assertions

[Authorized sites](../scripts/quality-exceptions.json) bind each `node-test/no-conditional-assertions` next-line exception to its file, enclosing scenario, branch and operation. With Oxlint 1.98.0 the rule reports assertions conditional on the scenario even when both outcomes are tested. For example, a queued move must preserve link contents while a delete must leave no destination. Replacing these operations with a combined Boolean loses the native failure details.

Only the conditional diagnostic is waived. `node-test/valid-exceptions` still requires assertions on every arm, and `node-test/expect-assertions` checks passing paths. [Flow probes](../test/quality-flow.test.ts) reject empty arms and optional loops; [policy tests](../test/quality-policy.test.ts) reject moved, stale and duplicated exceptions. Recheck when the runner, plugin or any authorized scenario changes.

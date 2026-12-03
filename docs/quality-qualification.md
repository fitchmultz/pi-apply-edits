# Engineering-standard qualification

## Appendix B: Adoption record

`fitchmultz/pi-apply-edits` adopts the [Strict Oxlint and Oxfmt Engineering Standard v5.8](https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md). The [adoption pull request](https://github.com/fitchmultz/pi-apply-edits/pulls?q=is%3Apr+head%3Achore%2Foxlint-oxfmt-v5-8) records the verified revision, local command results, and hosted checks.

The extension supports Node 24.22.3 through 24.x and Node 26.13.1 or later. Development uses npm 12.2.0. The locked official Pi host is 1.8.0. Hosted CI also resolves latest official Pi and current Fitch Pi independently.

| Tool            | Installed version |
| --------------- | ----------------- |
| Oxlint          | 1.96.0            |
| tsrs            | 7.1.0-beta.tsrs8  |
| Oxfmt           | 0.81.0            |
| TypeScript      | 7.0.2             |
| @oxlint/plugins | 1.96.0            |
| oxc-parser      | 0.156.0           |

`.oxlintrc.json` applies Appendix A, the Node plugin, and the repository's `node-test` assertion rules. The test profile covers suites and test-only helpers. It allows unawaited registrations only for `test as nodeTest` from `node:test` under Section 6.4. `tsconfig.json` checks runtime code, tooling, tests, and the checked JavaScript addon build script. It uses NodeNext, ES2024 libraries, and erasable syntax. TypeScript, rather than Oxlint's compiler option, owns compiler acceptance. There are no handwritten declaration files; `*.test-d.ts` are compiler-checked TypeScript tests of public contracts.

Oxfmt owns supported maintained files. npm owns `package-lock.json`. The native C addon and its generated binary follow the build and freshness checks described below. The [quality coverage map](../QUALITY.md) lists the gates and source owners.

Run `npm ci`, `npm run check`, and `npm run check:compat`. Inspect `oxlint --print-config` and `oxlint --debug=files .` for configuration and actual lint scope. The CI qualifier runs `check:compat` with each selected host and loads a fresh Git consumer through Pi's CLI. Local platform skips do not qualify those platforms.

## Appendix B: Quality exceptions

### QX-003: Exhaustive variant assertions

**Finding and scope.** The repository's `node-test/no-conditional-assertions` rule reports conditional assertions, including the exhaustive variants listed in `scripts/quality-exceptions.json`. Each next-line directive disables that rule for one matching file, operation, and branch. `node-test/valid-exceptions` still checks each variant for assertion ownership.

**Comparison.** `assertFailure` accepts a regular expression or a predicate. An unconditional `assert.equal(expected instanceof RegExp ? expected.test(error) : expected(error), true)` would discard the native pattern-mismatch diagnostic and combine two distinct validation contracts. The listed publication, cleanup, and platform scenarios likewise use different assertions for different outcomes. Keeping the assertions in the matching branches preserves those diagnostics and behavior.

**Evidence and remaining protection.** `test/quality-flow.test.ts` checks exhaustive branches, optional branches and loops, swallowed failures, and local assertion ownership. `test/quality-policy.test.ts` checks file and operation identity, replaced IDs, duplication, and stale records. `npm run lint` also rejects unused directives. An earlier unconditional assertion does not make an optional branch eligible. Revisit this exception when the assertion plugin or an authorized scenario changes.

### Retired exceptions

- `QX-001` is now the Section 6.4 test-runner mapping. The alias is limited to test scope. Inside a test, call and await or return the context's subtest method. The lint allowance matches the imported name and does not infer where a call runs.
- `QX-002` retired with the five-parameter baseline. `applyPatchToFiles`, `publishNewFile`, and the three Pi `execute` callbacks keep their positional signatures without directives. The previous limit of four required five directives on these existing contracts.
- `QX-004` retired when the Node-API addon replaced the JXA script.
- `QX-005` retired because Section 5.1 now requires `tsrs`. The canonical compiler stays on TypeScript 7.0.2.

## macOS addon qualification

`test/macos-acl.test.ts` compares the digest embedded in the shipped addon with a fresh SHA-256 of `native/macos-acl.c` and `scripts/build-macos-addon.mjs`. An input change without a rebuild fails the test. The macOS CI jobs then build the addon to a temporary path and run the direct addon tests against that copy.

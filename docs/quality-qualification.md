# Quality Qualification Record

## Adoption record

- **Repository & standard:** `fitchmultz/pi-apply-edits` — [Strict Oxlint and Oxfmt Engineering Standard v5.8](https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md).
- **Runtime & toolchain:** [Supported Pi hosts](reference.md#requirements), Node `>=24.22.3 <25 || >=26.13.1`, `npm@12.2.0`; `oxlint 1.96.0`, `@oxlint/plugins 1.96.0`, `oxc-parser 0.156.0`, `tsrs 7.1.0-beta.tsrs8`, `oxfmt 0.81.0`, `typescript 7.0.2` ([`package.json`](../package.json)).
- **Configs, profiles & gates:** [`.oxlintrc.json`](../.oxlintrc.json), [`.oxfmtrc.json`](../.oxfmtrc.json), and [`tsconfig.json`](../tsconfig.json). Production profile: `src/`, `extensions/`, `scripts/`; test profile: `test/*.test.ts` and test support; type-test profile: `test/*.test-d.ts` (no handwritten `.d.ts`). Canonical acceptance: `npm run check` / `npm run check:compat`.
- **Ownership & verification:** `oxfmt` owns supported tracked files, `npm` owns `package-lock.json`, and `npm run build:macos` (`scripts/build-macos-addon.mjs`) owns `native/darwin-arm64.node` (verified by `test/macos-acl.test.ts`). Verified in [#152](https://github.com/fitchmultz/pi-apply-edits/pull/152) (`ce35fa0`) via `npm ci`, `oxlint --print-config`, `oxlint --debug=files .`, `npm run check`, `npm run check:compat`, and passing hosted Official/Fitch Pi CI.

## Quality-exception record

- **`QX-003` — Exhaustive variant assertions (`node-test/no-conditional-assertions`; `oxlint 1.96.0` / `@oxlint/plugins 1.96.0`):**
  - **Scope & adjustment:** Single-site `oxlint-disable-next-line` directives bound to exact file, rule, and operation selectors in [`scripts/quality-exceptions.json`](../scripts/quality-exceptions.json).
  - **Contract, alternative & eligibility:** `assertFailure` accepts a `RegExp` or predicate, and exhaustive publication/cleanup/platform tests assert distinct per-variant contracts; collapsing `assertFailure` into `assert.equal(expected instanceof RegExp ? expected.test(error) : expected(error), true)` discards native pattern-mismatch diagnostics and merges distinct contracts without safety benefit (supported-contract harm).
  - **Verification, retained protection & revisit trigger:** Verified via `npm run lint`, `npm run check:compat`, `test/quality-flow.test.ts`, and `test/quality-policy.test.ts`. `node-test/valid-exceptions` still requires assertion ownership in every exhaustive branch and rejects optional branches/loops; revisit whenever the assertion plugin or an authorized scenario changes.

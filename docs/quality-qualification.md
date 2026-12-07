# Quality Qualification Record

- **Standard:** `fitchmultz/pi-apply-edits` adopts [Oxlint/Oxfmt v5.8](https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md) (verified in [#152](https://github.com/fitchmultz/pi-apply-edits/pull/152), `ce35fa0`).
- **Toolchain & ownership:** Runtime/tool versions in [`package.json`](../package.json); [`.oxlintrc.json`](../.oxlintrc.json), [`.oxfmtrc.json`](../.oxfmtrc.json), and [`tsconfig.json`](../tsconfig.json) cover `src/`, `extensions/`, `scripts/`, and `test/`; `oxfmt` owns formatting, `npm` owns `package-lock.json`, `build:macos` owns `native/darwin-arm64.node`; gate is `npm run check:compat`.
- **Active `QX-003`:** Single-branch `node-test/no-conditional-assertions` sites in [`scripts/quality-exceptions.json`](../scripts/quality-exceptions.json) preserve RegExp-vs-predicate `assertFailure` diagnostics and distinct variant contracts (verified by `node-test/valid-exceptions` and `test/quality-*.test.ts`).

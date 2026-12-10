# pi-apply-edits

Apple Silicon macOS and Linux are actively tested. Windows (`win32`) support is best-effort and is not tested in CI; file an issue or PR if you hit a Windows issue.

## Editing and test invariants

- Exercise mutations through `replaceTextInFiles`, `writeFiles`, or `applyPatchToFiles`; do not recreate a single-file executor or upsert adapter for tests.
- Keep text-matching tables in `test/apply-edits.test.ts` and patch grammar/context tables in `test/patch.test.ts`. Filesystem race tests may intercept syscalls to reach nondeterministic publication, metadata, and cleanup boundaries.
- Editing functions return error receipts rather than rejecting. Assert `details.error` plus the `applied`, `failed`, `unattempted`, and `uncertain` file outcomes; a fulfilled promise alone never proves publication.
- Preserve native filesystem, queue, metadata, work-budget, lifecycle, and transport guards. Platform skips are not platform qualification.
- Do not edit source or tests while `npm run check:compat` is running in the same checkout.
- Follow the [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md) (Appendix B adoption and `QX-003` exception record in [`docs/quality-qualification.md`](docs/quality-qualification.md), bound in `scripts/quality-exceptions.json`). `npm run check:compat` enforces policy, lint, formatting, compiler, tests, and `npm pack --dry-run`.

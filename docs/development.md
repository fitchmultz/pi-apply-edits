# Development

Use Node `>=24.22.3 <25 || >=26.13.1`, Git, and the npm version in `package.json`.

## Install and verify

```sh
npm ci
PI_OFFLINE=1 npm run check:compat
```

`npm ci` installs the pinned `pi-change-working-dir` Git companion using `.npmrc` (`allow-git=root`; transitive Git dependencies remain blocked). `npm run check:compat` runs both phases of `scripts/check.ts`. `npm run check:static` runs policy, lint, formatting, quality probes and `npm pack --dry-run` once. `npm run check:runtime` runs typechecking and the remaining tests against each distinct host, starting the longest suites first. Use `npm run lint:agent`, `npm run lint:fix`, and `npm run format` during iteration.

`tsconfig.json` maps `@earendil-works/pi-ai` to `pi-coding-agent/dist/core/extensions/pi-ai-extension-view.d.ts`, matching the view Pi's loader provides to extensions.

`npm run policy:check` compares maintained files with the actual lint command's `--debug=files` output and the root compiler's effective options and import closure. Check [quality qualification](quality-qualification.md) when changing source ownership, test helpers or tool versions. The [automatic npm release workflow](https://github.com/fitchmultz/.github/blob/main/docs/npm-releases.md) verifies the packed extension on both hosts.

## Platform and host prerequisites

- **Apple Silicon macOS:** Uses shipped `native/darwin-arm64.node` (`clonefile(2)` with a `copyfile(3)` fallback; `test/macos-acl.test.ts` verifies its embedded SHA-256 against `native/macos-acl.c` and `scripts/build-macos-addon.mjs`). Rebuild after C or build-script edits with `npm run build:macos`. Temp directories inherited from `/tmp` may need the user's primary group for permission-bit tests.
- **Linux:** Metadata tests require GNU `cp`, `attr`, `acl`, `libcap` (`getcap`), and a C compiler for `test/fixtures/reject-xattr.c`.
- **Android/Termux:** Requires `coreutils` (GNU `mv --exchange` and `--no-clobber`), `attr`, and `libacl`.

Platform skips are not platform qualification. The `@earendil-works/pi-coding-agent` dev dependency sets the local development version and the declared official Pi target in CI. CI also tests the latest official release and `fitchmultz/pi`. See the [host requirements](reference.md#requirements) for the supported runtime floor.

## A/B evaluation harness

Run `node scripts/eval/ab-harness.ts --dry-run` to validate all eight fixtures without model calls, or compare two checkouts:

```sh
node scripts/eval/ab-harness.ts --baseline ../before/extensions/apply-edits.ts --candidate ../after/extensions/apply-edits.ts
```

Live runs write `results.json` and `report.md` under `.dogfood/eval-ab/`.

## Quality exceptions

`scripts/quality-exceptions.json` binds `QX-003` (`node-test/no-conditional-assertions` on exhaustive variant branches; decision record in [`quality-qualification.md`](quality-qualification.md)) to exact file, rule, and operation selectors, while `node-test/valid-exceptions` still verifies assertion ownership in every branch. Update `scripts/quality-exceptions.json`, `docs/quality-qualification.md`, and the quality tests together if an authorized test operation changes.

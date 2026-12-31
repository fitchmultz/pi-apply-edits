# Development

Use Git, the npm version in `package.json`, and Node 26.15.1 or later for full verification. CI qualifies Node 26; see the [runtime requirements](reference.md#requirements) for consumer support.

## Install and verify

```sh
npm ci --ignore-scripts
PI_OFFLINE=1 npm run check:compat
```

The install skips the `prepare` lifecycle build because the verification command builds explicitly. For standalone commands that need `dist/`, run `npm run build` first.

`npm run check:compat` combines both phases of `scripts/check.ts` with one explicit build:

- `npm run check:static` checks native sources and prebuilds, repository policy, file sizes, waivers, type-aware lint, formatting, and quality probes. `pack:check` lists package contents with `npm pack --dry-run`.
- `npm run check:runtime` runs C23 checks on macOS and Linux, type-checks the host programs through the build and `typecheck`, runs `check:roam`, and runs the non-quality test files concurrently. Those tests include the packed runtime and strict root declaration checks. On older supported Node versions, a local run skips the Roam CLI check and its CLI subtest; CI requires them.

To split the runtime tests across workers, run `npm run build` once before starting them, then run `npm run test:shard -- 1/2` and `npm run test:shard -- 2/2` in parallel against the same build. Node distributes files largest-first, round-robin, with a separate process per file. The static checks own `test/quality*.test.ts`. CI runs the complete runtime suite on each host.

CI also runs the [strict external consumer](quality-qualification.md#declaration-qualification) against every typed export. To reproduce with a checkout of the same Fitch Pi revision and its local SDK set (`scripts/pack-packages.mjs --include-roam --out .artifacts/sdk` in that checkout), run `node scripts/check-packed.ts <fork> <fork>/.artifacts/sdk/manifest.json <package.tgz>`. This check installs the tarball and real peers in a temporary project and needs registry access.

Use `npm run lint:agent`, `npm run lint:fix`, `npm run format`, and `npm run check:roam` (`pi-roam plugin check .`) during iteration.

## Build outputs and declarations

`npm run build` (`node scripts/build.mjs`) cleans `dist/` and emits one shared Node graph, two isolated platform-neutral entries, and TypeScript declarations:

1. **Node graph (`dist/index.js`, `dist/extensions/apply-edits.js`, `dist/diff-worker.js`, and shared `dist/chunk-*.js`)**: Node ESM (`target: "node24"`, `splitting: true`, `packages: "external"`) with named entries for the root `.` package export, the Pi coding-agent extension, and the diff worker. The root and extension entries share mutation queue and adapter state through the shared chunks.
2. **`dist/durable/index.js`**: platform-neutral ESM (`platform: "neutral"`, `target: "es2024"`, external dependencies) for the `./durable` export.
3. **`dist/roam/contract.js`**: platform-neutral ESM with the same external settings for the public `./roam/contract` export.
4. **Type declarations**: `tsc -p tsconfig.build.json` emits `dist/src/index.d.ts`, `dist/src/durable/index.d.ts`, and `dist/roam/contract.d.ts` for the three typed exports.

`npm run prepare` (`scripts/prepare.mjs`) runs `scripts/build.mjs` directly when `esbuild` and `typescript` are present, or installs them into a disposable temporary prefix for devDependency-free Git installs.

`tsconfig.json` maps `@earendil-works/pi-ai` to `pi-coding-agent/dist/core/extensions/pi-ai-extension-view.d.ts`, matching the view Pi's loader provides to extensions.

`npm run policy:check` compares maintained files with the lint command's `--debug=files` output and validates effective compiler options and import closure. See [quality qualification](quality-qualification.md) when changing source ownership, test helpers, or tool versions. The [npm release workflow](../.github/workflows/npm-release.yml) qualifies the packed extension on the official and fork hosts.

## Platform and host prerequisites

- **Apple Silicon macOS:** `native/darwin-arm64.node` uses `clonefile(2)` with a `copyfile(3)` fallback. Rebuild with Apple Clang 21 or later, Apple Silicon Node, and `npm run build:macos`. Temp directories inherited from `/tmp` may need the user's primary group for permission-bit tests.
- **Linux x64:** Build `native/linux-x64.node` with `npm run build:linux` on glibc 2.35 or use a matching sysroot. Metadata tests require GNU `cp`, `attr`, `acl`, `getcap`, and a C23 compiler. Install binutils for `readelf` and Clang 19 or later for static analysis and sanitizer fixtures.
- **Android arm64:** Build `native/android-arm64.node` for Bionic API 24 with 16 KiB ELF load alignment. `npm run build:linux` uses the current host and Node headers; for a cross-build use the [Linux/Android recipe](../scripts/build-linux-addon.mjs) with the Android toolchain, matching sysroot, and target Node headers. See the [Termux runtime tools](reference.md#requirements) for local execution.

Preserve the build recipe's flags and `sourceDigest()` when cross-compiling. The digest covers the target's C source, applicable headers, builder, and shared `scripts/native.mjs`. Verify rebuilt addons on their targets and commit the affected binaries together. Neither `build` nor `check:compat` regenerates the tracked prebuilds; consumers do not need a compiler.

`npm run check:native` combines C source and prebuild checks with native fixtures. Use the CI `clang-format` version (23.1.8) and set `CC` to select a supported compiler. The macOS and Linux runtime checks exercise standalone headers, `-Wvla`, Clang Static Analyzer, fatal ASan/UBSan and TSan, forced compatibility fallback, and `-O2 -DNDEBUG` release fixtures. Android ELF inspection is not a substitute for a Termux run.

```sh
npm run check:native
npm run check:size
npm run check:waivers
npm run check:workflows
npm run check:roam
node --test test/macos-acl.test.ts test/linux-fs.test.ts test/native-*.test.ts
```

`npm run check:workflows` requires actionlint, ShellCheck, `yq`, and `jq`. Update the shared automation pin across the compatibility, release, and version workflows together. See [workflow policy](quality-qualification.md#workflow-policy).

The pinned `@earendil-works/pi-coding-agent` dev dependency selects the declared official Pi target in CI. CI also tests the latest official release and `fitchmultz/pi`.

## A/B evaluation harness

Run `node scripts/eval/ab-harness.ts --dry-run` to validate fixtures without model calls, or compare two checkouts:

```sh
node scripts/eval/ab-harness.ts --baseline ../before/extensions/apply-edits.ts --candidate ../after/extensions/apply-edits.ts
```

Run with `--help` for model, repeat, timeout, and gate flags. The default suite runs 8 synthetic fixtures; `--tasks history` selects 15 development cases from public commits, `--tasks all` runs both, and `--tasks heldout` selects 4 held-out public-commit cases (individual task IDs also work). History and held-out suites require a checkout with full Git history, not a shallow clone. Live runs write `results.json` and `report.md` under `.dogfood/eval-ab/` and fail if any model breaches the regression gate. See [editing evaluation](editing-evaluation.md) for the primary evidence and field methodology.

- **First mutation vs. staged completion:** **First turn correct** grades the first non-preview mutation turn independently of later work. It requires a correct workspace and no edit failures or shell changes that turn. **No edit failures** counts verified editor-only completions, including staged work.
- **Retries and collateral:** **Retries** count later-turn attempts to recover previously failed files, even across tool switches or unrelated edits. Same-turn siblings cannot respond to one another’s outcomes. **Wrong-file runs** flag unexpected mutations on either the first mutation snapshot or the final workspace.
- **Tokens per verified task:** **Tokens/success** divides all reported tokens (including failed, timed-out, and abandoned runs) by verified passing tasks. Incomplete provider usage yields `n/a` and fails the gate.
- **Shell attribution:** Each Bash call compares the workspace before and after execution, ignoring `.git`. Changes overlapping an editor call are unattributed. Shell-assisted and unattributed completions count toward verified tasks, not clean editor completions or recoveries. A command that leaves no change does not affect attribution.
- **Limitations:** Runs invoke the `pi` CLI with `--no-extensions`, so live runs rely on Pi's built-in credentials unless an arm supplies its own. Workspace comparisons are not a shell sandbox.

## Standards record and waivers

[`.fitchhub/standards-record.json`](../.fitchhub/standards-record.json) pins the adopted FitchHub standards and records any standing waivers or size overrides. `npm run check:waivers` validates the record against the pinned format, checks expiry and tracked scopes, and runs any recorded removal probes.

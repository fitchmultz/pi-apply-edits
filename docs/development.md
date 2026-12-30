# Development

Use Node `>=24.22.3 <25 || >=26.13.1`, Git, and the npm version in `package.json`. CI qualifies Node 26.

## Install and verify

```sh
npm ci
PI_OFFLINE=1 npm run check:compat
```

`npm ci` installs the published `@fitchmultz/pi-change-working-dir` companion under the `pi-change-working-dir` alias alongside pinned `@earendil-works/pi-coding-agent`, `@earendil-works/pi-durable`, and `@earendil-works/pi-roam` dev dependencies.

`npm run check:compat` runs both phases of `scripts/check.ts`:

- `npm run check:static` checks native C formatting, banned C APIs, and prebuild exports/ELF constraints (`readelf`/`llvm-readelf` for Linux/Android and `nm` on macOS), then runs `policy:check`, `check:size` (`scripts/check-size.sh`), `build`, `check:waivers` (`node scripts/check-waivers.mjs --probe`), `lint`, `format:check`, `quality:probes`, and `pack:check` (`npm pack --dry-run`) once.
- `npm run check:runtime` runs native C23 checks on macOS and Linux (standalone headers, `-Wvla`, Clang Static Analyzer, fatal ASan/UBSan, forced compatibility fallback, `-O2 -DNDEBUG` release fixtures, and Clang TSan), then executes gates in order: `build`, `typecheck`, `check:roam` (required in CI; locally skips only the CLI check and its CLI subtest on Node `< 26.15.1`), and finally the runtime test suites (`test/*.test.ts` excluding `quality*.test.ts`, ordered largest-first and run concurrently). Run `PI_OFFLINE=1 npm run check:compat` on Node `>=26.15.1` for full Roam CLI validation.

Use `npm run lint:agent`, `npm run lint:fix`, `npm run format`, and `npm run check:roam` (`pi-roam plugin check .`) during iteration.

## Build outputs and declarations

`npm run build` (`node scripts/build.mjs`) cleans `dist/` and emits one shared Node graph, two isolated platform-neutral entries, and TypeScript declarations:

1. **Node graph (`dist/index.js`, `dist/extensions/apply-edits.js`, `dist/diff-worker.js`, and shared `dist/chunk-*.js`)**: Node ESM (`target: "node24"`, `splitting: true`, `packages: "external"`) with named entries for the root `.` package export, the Pi coding-agent extension, and the diff worker. Both entries import the same shared chunks, so mutation queue and adapter state is one module instance and the diff runner resolves `./diff-worker.js` from the shared chunk to `dist/diff-worker.js`.
2. **`dist/durable/index.js`**: platform-neutral ESM (`platform: "neutral"`, `target: "es2024"`, external dependencies) for the `./durable` export.
3. **`dist/roam/contract.js`**: platform-neutral ESM with the same external settings for the public `./roam/contract` export.
4. **Type declarations**: `tsc -p tsconfig.build.json` with `rootDir: "."` emits declarations for `src/index.ts`, `src/durable/index.ts`, and `roam/contract.ts` to `dist/src/...`, `dist/src/durable/...`, and `dist/roam/...`; package `exports` `types` conditions point to those emitted paths.

`npm run prepare` (`scripts/prepare.mjs`) runs `scripts/build.mjs` directly when `esbuild` and `typescript` are present, or installs them into a disposable temporary prefix for devDependency-free Git installs.

`tsconfig.json` maps `@earendil-works/pi-ai` to `pi-coding-agent/dist/core/extensions/pi-ai-extension-view.d.ts`, matching the view Pi's loader provides to extensions.

`npm run policy:check` compares maintained files with the actual lint command's `--debug=files` output and validates both `tsconfig.json` and `tsconfig.build.json` effective options and import closure. Check [quality qualification](quality-qualification.md) when changing source ownership, test helpers, or tool versions. The [automatic npm release workflow](https://github.com/fitchmultz/.github/blob/main/docs/npm-releases.md) verifies the packed extension on both hosts.

## Platform and host prerequisites

- **Apple Silicon macOS:** Uses `native/darwin-arm64.node` (`clonefile(2)` with a `copyfile(3)` fallback). Rebuild with Apple Clang 21 or newer and `npm run build:macos`. Temp directories inherited from `/tmp` may need the user's primary group for permission-bit tests.
- **Linux:** Metadata tests require GNU `cp`, `attr`, `acl`, `libcap` (`getcap`), and a C23 compiler for `test/fixtures/reject-xattr.c`. Use Clang 19+ with compiler-rt or GCC 14+ and install binutils for `readelf`.
- **Android/Termux:** Requires `coreutils` (GNU `mv --exchange` and `--no-clobber`), `attr`, and `libacl`.

For Linux x64 (glibc 2.35) and Android arm64 (Bionic API 24), run `npm run build:linux` on each target with Clang and the running Node's headers, or cross-compile with the matching sysroot and target Node headers. Use the flags and `sourceDigest()` from the [build recipe](../scripts/build-linux-addon.mjs). Commit the affected binaries together. The digest covers each platform's C source, private headers, builder, and shared `scripts/native.mjs`. Consumers do not compile addons.

`npm run check:static` requires clang-format 23.1.8, checks banned C APIs, and verifies tracked prebuild exports and ELF/glibc constraints. `npm run check:runtime` runs standalone header and `-Wvla` checks, analyzes the C sources with Clang Static Analyzer and Node headers, then runs fatal ASan/UBSan, forced compatibility fallback (`-DCOMPAT_C23_FORCE_FALLBACK`), `-O2 -DNDEBUG` release, and Clang TSan fixtures on macOS and Linux. `npm run check:native` combines these native checks. Set `CC` to select another supported compiler. On Termux, include the Clang runtime in `LD_LIBRARY_PATH` when running native checks.

```sh
npm run check:native
npm run check:size
npm run check:waivers
npm run check:workflows
npm run check:roam
node --test test/macos-acl.test.ts test/linux-fs.test.ts test/native-metadata.test.ts
```

`npm run check:workflows` (`bash scripts/check-workflows.sh`) requires actionlint, ShellCheck, `yq`, and `jq`. It runs `shellcheck -x` on `scripts/check-workflows.sh` and `scripts/check-size.sh`, checks `concurrency.queue: max` in `npm-version.yml` before ignoring actionlint's unsupported-key diagnostic (`rhysd/actionlint#657`) for that file alone, runs strict actionlint on every other `.yml` and `.yaml` workflow, and enforces 40-character lowercase hex commit SHA pinning for every third-party `uses:` entry. The `fitchmultz/.github/.github/workflows/*@main` waiver in `.fitchhub/standards-record.json` applies only to job-level reusable workflow calls.

Platform skips are not platform qualification. The `@earendil-works/pi-coding-agent`, `@earendil-works/pi-durable`, and `@earendil-works/pi-roam` dev dependencies set the local development versions and the declared official target in CI. CI also tests the latest official release and `fitchmultz/pi`. See the [host requirements](reference.md#requirements) for the supported runtime floor.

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

[`.fitchhub/standards-record.json`](../.fitchhub/standards-record.json) pins the adopted FitchHub standards, standing waivers, and `sizeOverrides`. `npm run check:waivers` (`node scripts/check-waivers.mjs --probe`) validates the schema, checks waiver expiry dates and tracked scopes, and probes active `removalCommand` checks so resolved waivers fail CI instead of lingering. Run `npm run build` first when invoking the waiver check directly in a fresh checkout: the TypeScript probe checks tests that import the built package exports. See [`quality-qualification.md`](quality-qualification.md) for the repository's verification architecture.

# pi-apply-edits

## Overview

Install `@fitchmultz/pi-apply-edits` from npm or Git on a [supported Pi host](docs/reference.md#requirements). One package serves Pi coding-agent (`./dist/extensions/apply-edits.js`), Pi Durable (`@fitchmultz/pi-apply-edits/durable`), and Pi Roam (`./roam` plugin). Pi coding-agent uses the local Node filesystem backend (`src/fs/*`); Pi Durable and Pi Roam execute strictly through `ExecutionEnv` (`src/env/*`). Android/Termux coding-agent hosts need the utilities in `docs/reference.md`.

Apple Silicon macOS and Linux are actively tested. Windows (`win32`) support is best-effort and is not tested in CI; file an issue or PR if you hit a Windows issue.

## Architecture and code map

- `extensions/apply-edits.ts` registers Pi coding-agent tools, resolves execution directories, and manages built-in selection. `src/tools.ts` adapts Pi coding-agent calls to `src/apply-edits.ts` and `src/patch/`, and `src/index.ts` exports the root Node API, queue adapter, and shared schemas.
- `src/patch/` parses and matches patch hunks. `src/editing/` owns text matching, per-file planning, batch execution, queues, receipts, and shared JSON/receipt schemas (`src/editing/schemas.ts`).
- `src/file-system.ts` and `src/fs/` handle local Node observation, staging, atomic replacement, and cleanup. `src/tool-results.ts` and `src/tool-rendering.ts` present coding-agent outcomes.
- `src/env/` implements the `ExecutionEnv` backend (`apply-edits.ts`, `commit.ts`, `fs-io.ts`, `move.ts`, `path-keys.ts`, `paths.ts`, `planning.ts`, `queue.ts`, `tool-runner.ts`, `types.ts`) used by both Pi Durable and Pi Roam.
- `src/durable/index.ts` exports the Pi Durable extension (`createApplyEditsExtension`, `applyEditsExtension`), tool factories (`createApplyEditsTools`), `withEnvMutationQueue`, and `ExecutionEnv` editing helpers (`@fitchmultz/pi-apply-edits/durable`).
- `roam/` implements the Pi Roam plugin (`plugin.json`, `plugin.ts`, `contract.ts`, `server.ts`, `worker.ts`, `web.tsx`, `cards.tsx`, `card-receipts.ts`, `card-words.ts`, `diff-parser.ts`, `messages.ts`) with per-workspace tool switches (`fitchmultz.apply-edits.tools`) and transcript diff cards.

## Documentation map

- Human: [README.md](README.md) for installation and first use. `docs/reference.md` covers exports, tools, platforms, preview semantics, and backend guarantees.
- Agent (contributor/explorer): `docs/development.md` and `docs/quality-qualification.md` cover build outputs, checks, and policy.
- Agent (runtime): `src/tools.ts`, `src/durable/index.ts`, `src/editing/schemas.ts`, and `roam/contract.ts` define the tool contracts. No skills or prompt templates.

## Invariants and gotchas

- Before writing new code, search the repository for existing functions that already do what you need, and call them instead of writing your own.
- Exercise mutations through `replaceTextInFiles`, `writeFiles`, or `applyPatchToFiles`; do not recreate a single-file executor or upsert adapter for tests.
- Keep text-matching tables in `test/apply-edits.test.ts` and patch grammar/context tables in `test/patch.test.ts`. Filesystem race tests may intercept syscalls to reach nondeterministic publication, metadata, and cleanup boundaries.
- Editing functions return error receipts rather than rejecting. Assert `details.error`, the `applied`, `failed`, `unattempted`, and `uncertain` file outcomes, and actual file contents, including unchanged spans and neighboring content inside intentionally modified files; a fulfilled promise alone never proves publication.
- `npm run build` and `check:compat` never regenerate the three tracked prebuilds. Rebuild on Apple Silicon after editing `native/macos-acl.c` or `scripts/build-macos-addon.mjs`. Rebuild both Linux x64 and Termux arm64 after editing `native/linux-fs.[ch]`, `native/compat_c23.h`, or `scripts/build-linux-addon.mjs`. Changes to `scripts/native.mjs` require all three. See [native verification](docs/development.md#platform-and-host-prerequisites).
- Preserve native filesystem, queue, metadata, work-budget, lifecycle, and transport guards. Platform skips are not platform qualification.
- Do not edit source or tests while `npm run check:compat` is running in the same checkout.

## Verification

- Follow the [Agentic Engineering Baseline](https://fitchhub.com/standards/agent-baseline.md), [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md), and [ISO C23 Engineering Standard](https://fitchhub.com/standards/c23.md). Pinned standard versions, standing waivers, and `sizeOverrides` live in [`.fitchhub/standards-record.json`](.fitchhub/standards-record.json) (summary in [`docs/quality-qualification.md`](docs/quality-qualification.md)).
- Docs: `npm run format:check`. Full gate: `PI_OFFLINE=1 npm run check:compat`.
- `npm run check:compat` enforces policy, file size (`scripts/check-size.sh`), standing waivers (`node scripts/check-waivers.mjs --probe`), type-aware lint, formatting, build, compiler, `check:roam` (on Node `>=26.15.1`, matching `@earendil-works/pi-roam`; fails closed in CI on older Node), native C23 checks, tests, and `npm pack --dry-run`. Run `bash scripts/check-workflows.sh` when changing workflows or shell scripts. Run on Node `>=26.15.1` for full Roam CLI validation.
- Reserve `nodeTest` for top-level `node:test` registration in `test/*.test.ts`; await or return nested subtests. Keep negative type cases in `*.test-d.ts` or `*.spec-d.ts`.
- Keep [packed declaration checks](docs/quality-qualification.md#declaration-qualification) strict. The PR and release workflows run `scripts/check-packed.ts` against actual tarballs and the resolved fork SDK, separate from the offline host gates.

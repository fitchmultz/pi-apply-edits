# Changelog

## Unreleased

## 1.1.39 - 2026-12-31

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore(standards): adopt FitchHub engineering standards v1.8, Oxlint/Oxfmt v6.4, and ISO C23 v1.4 (#227) ([3d8f838](https://github.com/fitchmultz/pi-apply-edits/commit/3d8f83853e48db1ba0894779db27af141009dad1))

### What's Changed

- chore(standards): adopt FitchHub engineering standards v1.8, Oxlint/Oxfmt v6.4, and ISO C23 v1.4 by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/227
- Fix dependency and CI audit findings from #227 by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/228
- Adopt FitchHub v1.9 and verify packed editing APIs through release by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/229

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.38...v1.1.39

## 1.1.38 - 2026-12-30

<!-- npm-release:unreleased:start -->

- Apply Edits declares its Harness and Files dependencies in Pi Roam. File links, diff line links, and copy buttons are easier to tap on small screens and touch devices.

<!-- npm-release:unreleased:end -->

- Make Apply Edits controls easier to tap in Pi Roam (#213) ([7b6716f](https://github.com/fitchmultz/pi-apply-edits/commit/7b6716f0c08b5e9b513e8f616084ccd3a5fff55d))

### What's Changed

- Make Apply Edits controls easier to tap in Pi Roam by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/213
- Align Pi Roam diff line numbers with their code by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/214
- fix: defer images when scanning session branch for suppressed writers by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/215
- Land 100 verified correctness, parity, resilience, and performance improvements by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/216
- fix(roam): 25 diff-parser, card-words, and transcript card improvements by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/217
- fix(quality): 25 AST lint, flow-analysis, and policy enforcement improvements by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/218
- fix(fs): 22 local observation, snapshot, planning, and native-path improvements by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/221
- fix(fs): 33 publication, rollback, staging, cleanup, and platform-probe improvements by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/224
- fix(eval): 25 eval harness isolation, metrics, observation, and reporting improvements by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/220
- fix(patch): 37 patch parser, matching, sequence, similarity, and diagnostics improvements by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/219
- fix(editing): 22 batch orchestration, queue, receipt, and validation improvements by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/223
- fix(surfaces): 20 extension lifecycle, tool routing, and TUI rendering improvements by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/222
- fix(editing): 38 matching, planning, ambiguity, diagnostics, and diff improvements by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/225
- fix(env): 39 ExecutionEnv and Pi Durable parity, safety, queue, and rollback improvements by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/226

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.37...v1.1.38

## 1.1.37 - 2026-12-28

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: migrate to FitchHub standards v1.5 / v6.2 (#208) ([7cf724f](https://github.com/fitchmultz/pi-apply-edits/commit/7cf724f5865da152a9c3a1e672ecd1d8c5171673))

### What's Changed

- chore: migrate to FitchHub standards v1.5 / v6.2 by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/208
- feat: add Pi Durable and Pi Roam compatibility across Vanilla and Fitch runtimes by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/209
- feat(env,durable,roam): adopt FileInfo.mode, ExecutionEnv.os, and host withFileMutationQueues by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/210
- fix: end-to-end audit remediation across local fs, ExecutionEnv, TUI, and Pi Roam by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/211
- chore(ci): qualify Node 26 only and drop Node 24 lanes by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/212

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.36...v1.1.37

## 1.1.36 - 2026-12-27

<!-- npm-release:unreleased:start -->

- Keep Pi responsive during large edit batches by running expensive diffs off the main thread. Preview text, expanded edit cards and patch parsing do less repeated work.

<!-- npm-release:unreleased:end -->

- Update A/B harness default models and split held-out help output (#200) ([2271ed0](https://github.com/fitchmultz/pi-apply-edits/commit/2271ed0814e6ae1fb8ec0c598ce9a4e02ab0b993))

### What's Changed

- fix: update A/B harness default models and split held-out tasks in --help by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/200
- chore: bump Pi development dependencies to 1.12.0 (PIF-447) by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/201
- ci: batch automatic npm versioning daily (PIF-450) by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/202
- feat(native): add ISO C23 Linux and Android Node-API fs leaf (PIF-452) by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/203
- fix(native): upgrade macos-acl.c to ISO C23, fix 4 lifetime/TOCTOU bugs, and enforce sanitizer/GLIBC gates (PIF-453) by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/204
- feat: show +N -M diff stats on edit cards, fix queue fallback rejection, fail-closed Linux C23 sanitizers (PIF-455) by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/205
- Keep Pi responsive during large edits and repeated diff redraws by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/206
- fix(diff-runner): harden worker disposal, error recovery, and batch reuse by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/207

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.35...v1.1.36

## 1.1.35 - 2026-12-22

<!-- npm-release:unreleased:start -->

- Suggest an `@@` anchor for an ambiguous `apply_patch` chunk only when replaying it uniquely selects the indicated source span.

<!-- npm-release:unreleased:end -->

- Verify apply_patch retry hints against the original file and hunks (#199) ([0ec5913](https://github.com/fitchmultz/pi-apply-edits/commit/0ec5913cc3db188470b9d94a8d30dc43132f05d1))

### What's Changed

- Verify apply_patch retry hints against the original file and hunks by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/199

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.34...v1.1.35

## 1.1.34 - 2026-12-21

<!-- npm-release:unreleased:start -->

- Prevent multi-file edits from hanging when Pi’s built-in `edit` queues several spellings of the same path on official Pi 1.11.0.

<!-- npm-release:unreleased:end -->

- Clarify file-content checks and tracked macOS add-on rebuilds (#197) ([11d3921](https://github.com/fitchmultz/pi-apply-edits/commit/11d392137b74fe03254ee05d8820084325871895))

### What's Changed

- Clarify file-content checks and tracked macOS add-on rebuilds by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/197
- Avoid deadlock with native edits on official Pi 1.11.0 by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/198

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.33...v1.1.34

## 1.1.33 - 2026-12-21

<!-- npm-release:unreleased:start -->

- Extend Gemini 4 editing guidance to both `gemini-4-helium` and `gemini-helium`, scope prompt guidance to visible tools owned by this extension, and tighten tool descriptions and nested receipt guidance.
- Accept a raw patch string or `{ patch, preview? }` in `apply_patch` alongside the canonical `{ input, preview? }` form, while rejecting calls that pass both `input` and `patch`.
- Improve partial-failure and recovery diagnostics: omit misleading "No changes were written." text after verified or uncertain commits, list omitted failing files and nested per-file failure statuses, fix the 50,000-line correction budget when a file ends with a newline, and refine ambiguous `apply_patch` excerpts and `@@` anchor suggestions.

<!-- npm-release:unreleased:end -->

- ci: unblock official macOS lane from static and enable npm caching (#195) ([3456cd2](https://github.com/fitchmultz/pi-apply-edits/commit/3456cd26fd2cb3e1b11e45634eeb685e923625a8))

### What's Changed

- ci: unblock official macOS lane from static and enable npm caching by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/195
- Make Gemini and GPT edits easier to target and recover by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/196

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.32...v1.1.33

## 1.1.32 - 2026-12-20

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Prebuild the apply-edits extension and split the edit engine (#194) ([835a8e4](https://github.com/fitchmultz/pi-apply-edits/commit/835a8e4cec433b03d575f2a7eae7241db9d50717))

### What's Changed

- Prebuild the apply-edits extension and split the edit engine by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/194

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.31...v1.1.32

## 1.1.31 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Adopt strict Oxlint and Oxfmt v6 and share Node test checks (#193) ([057881f](https://github.com/fitchmultz/pi-apply-edits/commit/057881fd14dc5725c0768e20da8005f3bf890bc7))

### What's Changed

- Adopt strict Oxlint and Oxfmt v6 and share Node test checks by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/193

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.30...v1.1.31

## 1.1.30 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: index corrected line matches and defer editing engines (#192) ([a30346e](https://github.com/fitchmultz/pi-apply-edits/commit/a30346ec31e094d0174afd77c07884ddf022de57))

### What's Changed

- perf: index corrected line matches and defer editing engines by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/192

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.29...v1.1.30

## 1.1.29 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor: split static/runtime compatibility gates, wire release coverage reuse, and speed up tests (#189) ([e28bb85](https://github.com/fitchmultz/pi-apply-edits/commit/e28bb85cb21b6e1df2b094ab671cf6d27fd54ee0))

### What's Changed

- refactor: split static/runtime compatibility gates, wire release coverage reuse, and speed up tests by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/189
- Schedule larger runtime suites first and refresh CI action pins by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/190
- perf: guard mid-session builtin edit/write re-activation and tighten tool schemas by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/191

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.28...v1.1.29

## 1.1.28 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor: use native FileHandle.readFile and plain jsdiff receipts (#188) ([821d913](https://github.com/fitchmultz/pi-apply-edits/commit/821d913998631534e909b57fd09e0499bef6f1df))

### What's Changed

- refactor: use native FileHandle.readFile and plain jsdiff receipts by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/188

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.27...v1.1.28

## 1.1.27 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: optimize batch publication, diffing, matching, and cross-model recovery (#187) ([ade5178](https://github.com/fitchmultz/pi-apply-edits/commit/ade5178d638e1840bd27bff439a6fd6e81c2c6ae))

### What's Changed

- perf: optimize batch publication, diffing, matching, and cross-model recovery by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/187

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.26...v1.1.27

## 1.1.26 - 2026-12-15

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- docs: explain editing tools and partial results (#186) ([6166d94](https://github.com/fitchmultz/pi-apply-edits/commit/6166d94f2d0b697fc22c19c5f755eb84abb63c7a))

### What's Changed

- docs: clarify editing tools and partial batch results in README and map architecture in AGENTS.md by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/186

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.25...v1.1.26

## 1.1.25 - 2026-12-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: lazy-load native addon/probes on first edit and replace macOS /bin/cp spawns with copyfile(3) (#185) ([ef28dd6](https://github.com/fitchmultz/pi-apply-edits/commit/ef28dd6a453a4b452a1ab79df6ad793468a032b1))

### What's Changed

- perf: lazy-load native addon/probes on first edit and replace macOS /bin/cp spawns with copyfile(3) by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/185

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.24...v1.1.25

## 1.1.24 - 2026-12-14

<!-- npm-release:unreleased:start -->

- Prevent a batch from hanging when Pi's built-in edit queues overlapping file name spellings at the same time.

<!-- npm-release:unreleased:end -->

- Prevent batches from deadlocking with Pi’s built-in edit (#184) ([d33155d](https://github.com/fitchmultz/pi-apply-edits/commit/d33155d61c78d468a7abb2d7b67c8e17d2b383ce))

### What's Changed

- fix: reserve multi-file mutation queues atomically when host supports withFileMutationQueues by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/184

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.23...v1.1.24

## 1.1.23 - 2026-12-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Simplify patch preflight by removing the parsed patch cache (PAE-209) (#183) ([48342c5](https://github.com/fitchmultz/pi-apply-edits/commit/48342c52c902cfec1fc5967866aef42a50369d06))

### What's Changed

- Simplify patch preflight by removing the parsed patch cache by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/183

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.22...v1.1.23

## 1.1.22 - 2026-12-14

<!-- npm-release:unreleased:start -->

- Let Fitch Pi check directory instructions before edits, including moves and calls from codemode. Previews stay read-only.

<!-- npm-release:unreleased:end -->

- Let Fitch Pi check directory instructions before editing files (#182) ([18b3a4d](https://github.com/fitchmultz/pi-apply-edits/commit/18b3a4d6ce572da1cc37876b720cf34f58f5ade6))

### What's Changed

- Let Fitch Pi check directory instructions before editing files by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/182

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.21...v1.1.22

## 1.1.21 - 2026-12-14

<!-- npm-release:unreleased:start -->

- Keep requested edit counts and measured source sizes in failed receipts. Omit unavailable byte counts instead of reporting empty files.
- Show patch retry guidance once per batch, even when several chunks are ambiguous. It no longer asks for lines the tool could not show.

<!-- npm-release:unreleased:end -->

- Keep edit counts and source sizes on failure and give patch retry advice once (#181) ([7ff2044](https://github.com/fitchmultz/pi-apply-edits/commit/7ff2044568c1f20ae0666735e4762058009c34f8))

### What's Changed

- Keep edit counts and source sizes on failure and give patch retry advice once by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/181

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.20...v1.1.21

## 1.1.20 - 2026-12-14

<!-- npm-release:unreleased:start -->

- Show which edits used corrected matching in files that were written even when another file in the same `replace_text` or `apply_patch` call failed.

<!-- npm-release:unreleased:end -->

- Show corrected matches in files written before an edit batch fails (#180) ([654b184](https://github.com/fitchmultz/pi-apply-edits/commit/654b184bc01e10d48964e33e5f6983b084d09199))

### What's Changed

- Show corrected matches when an edit batch partially succeeds by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/180

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.19...v1.1.20

## 1.1.19 - 2026-12-12

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Limit fuzzy range endings to complete source lines (#179) ([3683617](https://github.com/fitchmultz/pi-apply-edits/commit/3683617a634dd1b392b2d92f99dd67f49c4fe9ee))

### What's Changed

- Limit fuzzy range endings to complete source lines by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/179

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.18...v1.1.19

## 1.1.18 - 2026-12-11

<!-- npm-release:unreleased:start -->

- Reject batch entries that name the same missing Windows file with different casing, so the batch returns a duplicate-file error instead of hanging on Pi's file queue.

<!-- npm-release:unreleased:end -->

- Sync Pi development dependencies to 1.10.0 (PEA-246) (#178) ([956ac1c](https://github.com/fitchmultz/pi-apply-edits/commit/956ac1c2b58bc8762c37e59118f8264f694f0656))

### What's Changed

- Sync Pi development dependencies to 1.10.0 (PEA-246) by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/178

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.17...v1.1.18

## 1.1.17 - 2026-12-11

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: upgrade dependencies to latest and remove unused exports (#177) ([8fea697](https://github.com/fitchmultz/pi-apply-edits/commit/8fea6976d71f86c771786290ff1d3911c54f0eba))

### What's Changed

- chore: upgrade dependencies and remove dead exports by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/177

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.16...v1.1.17

## 1.1.16 - 2026-12-11

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: upgrade Pi devDependencies to 1.9.1 (PEA-244) (#175) ([b045af2](https://github.com/fitchmultz/pi-apply-edits/commit/b045af20a06f40c377b2b83f54b55e5c0ef9766c))

### What's Changed

- chore: upgrade Pi devDependencies to 1.9.1 by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/175
- fix: sample interior lines in closest-block diagnostics and scope missing endText hints after oldText by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/176

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.15...v1.1.16

## 1.1.15 - 2026-12-11

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor(patch,policy): make invalid planner states and runtime spread overflows unrepresentable (#174) ([8574699](https://github.com/fitchmultz/pi-apply-edits/commit/857469957ca24b36b3643123883c8681136d6dad))

### What's Changed

- refactor(patch,policy): make invalid planner states and runtime spread overflows unrepresentable by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/174

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.14...v1.1.15

## 1.1.14 - 2026-12-11

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor(patch): remove out-of-order chunk fallback and simplify sequence planner (#173) ([6ceb217](https://github.com/fitchmultz/pi-apply-edits/commit/6ceb217083b5f702c452813d781bdbc850526471))

### What's Changed

- refactor(patch): remove out-of-order chunk fallback and simplify sequence planner by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/173

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.13...v1.1.14

## 1.1.13 - 2026-12-10

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Use the shared APT installer for Linux compatibility CI (#171) ([190a441](https://github.com/fitchmultz/pi-apply-edits/commit/190a4419abfa40cbfe18a3096516657dfce771a8))

### What's Changed

- Use the shared APT installer for Linux compatibility CI by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/171
- fix: sharpen apply_patch context guidance and allow disjoint unique out-of-order chunks by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/172

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.12...v1.1.13

## 1.1.12 - 2026-12-10

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: disambiguate ordered patch chunks, commit valid batch siblings, and report complete diagnostics (#170) ([4842b6c](https://github.com/fitchmultz/pi-apply-edits/commit/4842b6c46bb059ec30309918878f30a77d1eeab3))

### What's Changed

- fix: disambiguate ordered patch chunks, commit valid batch siblings, and report complete diagnostics by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/170

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.11...v1.1.12

## 1.1.11 - 2026-12-10

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Omit OS allowlist from package metadata (PAE-208) (#169) ([94c69f7](https://github.com/fitchmultz/pi-apply-edits/commit/94c69f7507a3b05ce2c1e68260ed31b9a484476b))

### What's Changed

- Omit OS allowlist from package metadata (PAE-208) by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/169

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.10...v1.1.11

## 1.1.10 - 2026-12-10

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Enable best-effort Windows installation (PAE-207) (#168) ([0d423dc](https://github.com/fitchmultz/pi-apply-edits/commit/0d423dc75917c8eeb425963d349758659b01074f))

### What's Changed

- Enable best-effort Windows installation (PAE-207) by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/168

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.9...v1.1.10

## 1.1.9 - 2026-12-09

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Isolate the replace-all heap test from Pi SDK startup (#167) ([9f10f8e](https://github.com/fitchmultz/pi-apply-edits/commit/9f10f8ee8c1802ffc8d1afe759fbd4ebbdef420b))

### What's Changed

- Isolate the replace-all heap test from Pi SDK startup by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/167
- Declare supported POSIX and Android OS targets in package.json (PEA-243) by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/166

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.8...v1.1.9

## 1.1.8 - 2026-12-09

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Raise the Pi floor to 1.9.0 (PEA-243) (#165) ([6b2a55a](https://github.com/fitchmultz/pi-apply-edits/commit/6b2a55a4ddb6a3042f831342ed3c0a4f1c4954a1))

### What's Changed

- Raise the Pi floor to 1.9.0 (PEA-243) by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/165

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.7...v1.1.8

## 1.1.7 - 2026-12-07

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore(deps): override transitive minimatch to 11.0.10 (#164) ([af222b2](https://github.com/fitchmultz/pi-apply-edits/commit/af222b251222dff5395959dd96620461f7a257f5))

### What's Changed

- chore(deps): override transitive minimatch to 11.0.10 by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/164

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.6...v1.1.7

## 1.1.6 - 2026-12-07

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore(docs): audit, enforce, and ablate unstructured agent docs (#163) ([2366450](https://github.com/fitchmultz/pi-apply-edits/commit/2366450171731873aea319b2f8eb803e4d06c031))

### What's Changed

- chore(docs): audit, enforce, and ablate unstructured agent docs by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/163

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.5...v1.1.6

## 1.1.5 - 2026-12-06

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(apply-edits): steer Gemini 4 toward replace_text via before_agent_start guidance (#162) ([871c049](https://github.com/fitchmultz/pi-apply-edits/commit/871c0496b2e07fb13c1f0d83401478c1172fe536))

### What's Changed

- feat(apply-edits): steer Gemini 4 toward replace_text via before_agent_start guidance by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/162

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.4...v1.1.5

## 1.1.4 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Add 5-model A/B evaluation harness for editing changes (#160) ([982d3e9](https://github.com/fitchmultz/pi-apply-edits/commit/982d3e9bd33ab4b831181037eeaf74a1b996a70d))

### What's Changed

- Add 5-model A/B evaluation harness for editing changes by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/160
- Reuse EDIT_DIAGNOSTIC_WORK in patch similarity by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/161

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.3...v1.1.4

## 1.1.3 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Improve edit recovery diagnostics and enable strict tool schemas (#159) ([71d4ff1](https://github.com/fitchmultz/pi-apply-edits/commit/71d4ff15381c268f7439421e0484d1f746a7fe37))

### What's Changed

- Improve edit recovery diagnostics and enable strict tool schemas by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/159

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.2...v1.1.3

## 1.1.2 - 2026-12-04

<!-- npm-release:unreleased:start -->

- Expand leading `~` and `~/` paths to the home directory across `apply_patch`, `replace_text`, and `write_files`, matching `read` and `change_dir`.

<!-- npm-release:unreleased:end -->

- Expand leading ~ and ~/ paths across editing tools (PAE-205) (#158) ([56b29ac](https://github.com/fitchmultz/pi-apply-edits/commit/56b29ac30dd7040662ea975f84aa09b33a9b80f1))

### What's Changed

- Expand leading ~ and ~/ paths across editing tools (PAE-205) by @fitchmultz in https://github.com/fitchmultz/pi-apply-edits/pull/158

**Full Changelog**: https://github.com/fitchmultz/pi-apply-edits/compare/v1.1.1...v1.1.2

## 1.1.1 - 2026-12-04

- Recover numeric `apply_patch` headers using unique original-file context or a trailing literal anchor. Numeric coordinates never select a line or turn an additions-only hunk into an append.
- Accept bare blank context lines in Update File and let adjacent chunks share untouched trailing context. Actual edits still apply in original-file order.
- Keep normalized `apply_patch` matching available when only the similarity scan is over budget. Failed matches no longer report 100% similarity, and later patch misses name the last consumed original line.
- Raise the tested Pi floor to 1.8.0.
- Show Pi's expand hint, with your configured key, under a collapsed result when the expanded result has more: the rest of the message, file outcomes, or diffs. A result with nothing more to show has no hint. Expanded results are unchanged.
- Show the tool's own header and failure line for a call that never reaches the tool: arguments the tool refuses (such as `files` sent as a JSON string), a call another extension blocks, or an aborted call. Pi builds these results without a receipt, and they fell back to Pi's generic card.
- Skip a `replace_text` edit whose `oldText` and `newText` are identical when its text is in the file and another edit in the call changes a file. The other edits apply; the summary and the file's `warnings` name the skipped edit, its `matches` entry reports zero replacements, and `editsApplied` excludes it. The call still fails without writing when every edit is such a pair, or when the pair's text is not in the file.
- Make `apply_patch` ambiguous-context errors enough to retry from: list the first four matching lines, count the rest, and print for each listed match the fewest lines above it that make it unique. Adding those lines as context selects that match without re-reading the file. The tool description states the rule: each chunk's context must match exactly one place in the rest of the file, not just the first. The check refuses the same patches as before.
- After a filesystem refusal, restore suppressed writer names only while they still belong to Pi's built-ins or the working-directory owner. Keep unrelated custom writers inactive, and support the directory owner's wrappers in either load order.
- Honour cancellation before case-only and Unicode respelling renames. Recheck replacement identity and content after hooks and after rename, retaining already published content in failure receipts.
- Remove `preview_patch`. Add top-level `preview: true` to an `apply_patch` call instead; models that send patches through native grammar sampling pass only the patch text, so their patches always apply.
- Report a replacement conflict truthfully: when the earlier content changes during commit, the error now says the edit was published to the target, instead of saying the target was left untouched.
- Refuse edits, creates, and moves before staging on filesystems that cannot support verified publication, such as FAT and exFAT on macOS and Docker Desktop's VirtioFS. No private copies are left behind, and Pi's built-in `edit` and `write` tools become active again for the session.
- Rename a file with `apply_patch` when only its letter case or Unicode normalization changes on a case-insensitive volume, such as default macOS APFS. The entry is renamed in place, with any content changes published first.
- Give `apply_patch` its own advice when a patch names one file twice, such as Delete File followed by Add File: use one Update File section, or `write_files` with `mode: "replace"`. The reference lists this as a Codex difference.
- Make `replace_text` `all: true` select every non-overlapping match from left to right, as its description states and as `String.prototype.replaceAll` does. Self-overlapping patterns, such as collapsing blank-line runs or converting two-space indentation, no longer fail with an overlap error.
- Show literal working-directory `~` paths as `./~/...` in receipts and errors, and state in the `path` schema that `~` is not expanded. Editing a missing `~/...` file now names the absolute home path before suggesting `write_files` create for the literal path.
- Accept `apply_patch` chunks whose final empty context line stands for the file's terminating newline. As in Codex, an unmatched chunk is retried once without that line.
- Search `replace_text` `endText` only after `oldText`, as its description states. Earlier occurrences of a closing token no longer make a range end ambiguous.
- Apple Silicon macOS edits copy ACLs and hard-link symlinks in process using a bundled Node-API addon. Cancellation waits for native work before cleaning up private files.
- Accept readonly editing and patch inputs while preserving mutable public request, parsed-patch, and result types from v1.1.0. Signature-derived input types are readonly; implementations that accept only the former mutable inputs no longer satisfy those function types.
- Find Termux's atomic-edit tools independently of mise or other Node installations, including when `PREFIX` is unset.
- Preserve per-file outcomes in expanded previews: distinguish planned changes, unchanged files, failed previews, and unreached operations without changing publication receipts.
- Return compact model-facing summaries and bounded previews while preserving generated diffs and match details for direct and nested callers. Scripts can output selected receipt fields or the full receipt.
- Make matching recovery explicit: mark clipped candidate excerpts, explain skipped correction budgets and unpublished ordered-edit state, and show bounded patch search context with numeric-header guidance.
- Enforce strict type-aware Oxlint, Oxfmt, compiler, suppression, language-scope, and declaration-isolation checks in local development, editors, and CI.
- Separate patch interpretation, editing phases, and filesystem publication into focused owners while retaining mutable result receipts, ordering, cancellation, metadata, and guarded cleanup.
- Adopt the Strict Oxlint and Oxfmt Engineering Standard v5.1.2 with published tools, checked macOS JavaScript and bridge declarations, independent acceptance gates, and operation-bound exception records. Keep Node registration timing and supported public optional-field contracts intact.
- Reject foreign-owned delete and content-move staging directories before adopting cleanup state, leaving those directories untouched. Preserve original publication failures through `Error.cause`.
- Accept readonly filesystem publication inputs while restoring the mutable fields of v1.1.0's named snapshot, plan, prepared-create, move-plan, and hook types, except for readonly hook payload properties. Prepared creates and move plans keep referencing the caller's own entries, hooks, and entry snapshot, so readonly inputs stay readonly there. Signature-derived inputs and some `ReturnType` results remain readonly; literal arguments can narrow the returned alias's type, and implementations accepting only the former mutable inputs may no longer satisfy those function types. Hooks declared with v1.1.0's mutable payload types remain assignable. Publishing or discarding a prepared nested create requires the original prepared object; unlike v1.1.0, a shallow copy is rejected.
- Remove private replacement and content-move copies when an edit is cancelled during the native copy or the copy fails, including Termux nested moves. Each copy is created exclusively by its editing call and cleaned up only after the copy process exits. If the post-copy identity check detects a substituted path, cleanup leaves that entry untouched and reports it.

## 1.1.0 — 2026-10-01

- Qualify Pi 1.0.0 and TypeBox 1.3.27; require Pi 1.0.0 on official and maintained fork hosts.
- Return native error flags and structured publication receipts for nested callers without a result hook. Keep all transaction, alias, metadata, preview, and partial-failure safeguards.
- Remove the dropped fork mutation-key dependency; verify native journal reload/restore rather than the retired checkpoint API.

## 1.0.2 — 2026-09-22

- Reject batches that remove a symbolic link while another requested path traverses it, before publishing any changes.
- Keep distinct Unicode identifiers separate during corrected text matching.
- Count replacement growth using the matched file's line endings, avoiding false size-limit failures.

## 1.0.1 — 2026-09-22

- Preserve native POSIX symlink/`..` traversal through patch argument binding, edits, creates, previews, deletes, and moves. Retain Windows native path normalization and Pi 0.87 compatibility, with qualification against official Pi 0.87.1 and the Fitch fork.
- Resolve existing and prospective alias targets consistently for mutation queues, preserving batch ordering and deduplication without changing final-symlink entry semantics.
- Publish directories traversed by creates even when later canceled by `..`, without preflight writes. Batches whose traversal directories overlap another staged root or requested file fail before writing; split those operations into separate calls.
- Check traversal-directory write permissions during mutation planning and keep later traversal failures out of the hard-link publication fallback. Read-only previews still require no write permission.

## 1.0.0 — 2026-09-22

- Replace the executable `apply_edits` interface with `apply_patch`, `replace_text`, `write_files`, and `preview_patch`. Remove compact retries and argument repairs; retain efficient bulk replacements, inclusive ranges, inserts, and full-file formatting controls.
- Add native Codex-format grammar with JSON fallback, strict unique-context matching, stacked anchors, and BOM/local-line-ending preservation. Attribute the focused parser port to OpenAI Codex under Apache-2.0.
- Support planned file creation, deletion, and no-clobber moves, including metadata-preserving content moves and separate link-entry semantics. Keep shared-root staging and existing publication protections.
- Return verified committed paths and per-file outcomes, including partial failures and uncertain publication. Preserve receipts in error results and compaction; previews remain read-only without publication probes.
- Bind all new tool paths to the active execution directory before policy approval. Preserve explicit tool selections, custom writers, the stable extension entry, and keep-builtins controls. Require Pi 0.87.0 and directory owner 0.5.0 when installed.

## 0.7.2 — 2026-09-22

- Bind edit, batch, and preview targets to the active `pi-change-working-dir` directory before policy approval or queued I/O. Preserve compact retries' original targets and standalone SDK usage; require an update and restart for active older directory extensions without the public query protocol.
- Keep unrelated custom `edit` and `write` tools active while suppressing native defaults and their `pi-change-working-dir` adapters in either extension load order.

## 0.7.1 — 2026-09-18

- Preserve invocation order across overlapping single-file and batch calls, including later batch keys, while unrelated files remain parallel and mutations still use Pi's native queues.
- Preserve local CRLF for supplied newlines and insertion anchors without expanding literal CR/LF deletions into adjacent bytes.
- Preserve native macOS ACL inheritance for direct and nested creates, and retain complete source ACLs on replacement. Use the system ACL API through private staging, retaining principal UUIDs and direct-child inheritance limits; refuse inherited permissions that prevent content verification.

## 0.7.0 — 2026-09-06

- Add `preview: true` for read-only single-file, batch, and compact-retry previews using the same ordered editing and formatting rules. Return bounded model-visible diffs and complete generated patches in the TUI/SDK/RPC, without staging files, probing publication capabilities, or consuming retries.
- Add rewrite-only `preserveFormatting: false` for exact UTF-8 content, including intentional BOM and line-ending changes. Default formatting preservation and exact creation remain unchanged.
- Bind compact retries to the original absolute paths so working-directory changes cannot redirect edits or creates. Keep full policy preflight, single-use write execution, and settlement/session expiry.
- Preserve tabs and blank-line indentation during correction. Keep explicit caller tabs at adjusted depths and reject corrections that cannot represent them instead of breaking Makefiles.
- Require Linux native ACL/xattr-copy errors to fail before publication; retain Android's separate metadata checks and macOS copying behavior.
- Retain useful sparse diffs in large files with jsdiff's time and edit-distance budgets. Remove the stored-patch and expanded-renderer caps so every generated file diff can be inspected.
- Report native per-file batch progress and completed, failed-or-uncertain, and unattempted paths on publication failure, including out-of-order nested groups. Do not call merely claimed create paths verified successes.
- Remove ordinary insert warnings, shorten repeated tool guidance, report corrective matching strategies and lines, describe `requireMissing` as a public create-only guard, and allow `all: false` with ranges.
- Correct the stale create-failure fault from `EACCES` to `EIO` and cover successful exclusive-create fallback cleanup warnings. Add focused regressions, native Pi runtime checks, and a macOS/Linux × Node/Pi compatibility matrix.

## 0.6.0 — 2026-08-25

- Support existing-file replacement and atomic no-clobber creates on Android/Termux by capability-probing GNU `mv --exchange` and `--no-clobber`.
- Preserve ordinary ownership, permissions, and SELinux context on Android; fail closed on extended ACLs and non-SELinux extended attributes that Termux `cp` cannot preserve.
- Apply the Linux 4096-byte path budget to Android and keep Pi's built-in mutation tools active when the required Termux commands or atomic operations are unavailable.

## 0.5.0 — 2026-08-13

- Add inclusive `endText` range replacements and deletions. Both anchors use the existing exact-then-corrected matching, must be unique and ordered, and ranges fail closed when combined with `all` or `insert`.
- Expose range edits in the tool schema, argument repair, prompt guidance, documentation, and focused regression coverage.

## 0.4.2 — 2026-08-09

- Fix the batch dedupe key produced by the key-discovery root terminator. When `realpath` failed for every ancestor, the missing components were appended to a path that already contained them, so a batch targeting a path and its ancestor bypassed the nested-entry rejection and could complete a partial write. The root branch now rebuilds the key from the filesystem root, and a regression drives both batch walks to the root terminator.
- State that a moved staged-create container may not be empty when cleanup finds it missing, instead of describing it as an empty container.
- Disclose failed cleanup honestly in both directions. When temporary or recovery cleanup itself fails — on success paths and failure paths — the message now says cleanup failed and the final state is unknown: the entry may remain at its recorded path or elsewhere, possibly hard-linked, or may already be removed with only leftover temporary directories behind. The previous wording asserted the entry still existed even when only a quarantine directory removal had failed after a successful unlink.
- Cover the key-discovery root terminator with a live test: when `realpath` reports every ancestor missing, creates still serialize on the exact resolved path and publish correctly.
- Cover the Windows path budget with a simulated-platform test: a 34000-code-unit astral target rejects during planning, counted in UTF-16 units rather than bytes, naming the 32702-unit boundary, without the overlong path ever reaching the real filesystem.
- Re-verified against Node 24 LTS: no dirfd-relative (`unlinkat`/`rmdirat`) or handle-returning `mkdir` primitives exist, so the documented check-then-act and `mkdir`-to-`lstat` windows remain; verification reads already use `O_NOFOLLOW` handles with stat sandwiches. Rechecked lock bookkeeping: Pi's per-key queue map drains when idle and this package holds two self-replacing promise chains, so no per-key growth exists.
- Remove a redundant platform guard in lock-key normalization (behavior unchanged).

## 0.4.1 — 2026-08-08

- Serialize mixed-case creates with later edits of the same path by keeping the exact-case target as Pi's single mutation-queue key.
- Serialize every operation that discovers a missing target through one package-local create mutex, outside Pi's exact-target queue. A keyless mutex stays stable as ancestors appear and uses bounded memory for maximum-depth paths; existing-file operations remain parallel.
- Reject cross-user directory substitutions before adopting a newly claimed directory for publication or cleanup; document the remaining same-user `mkdir`-to-`lstat` window that needs a native primitive to close.
- Reject dangling symbolic-link batch entries during key discovery so a static alias and its target cannot collapse onto one Pi queue; document the remaining external race that needs an atomic upstream multi-key API.
- State zero-separator insert semantics in the tool description, parameter docs, prompt guidance, and successful result text, including a complete newline-bearing example. Insert behavior itself is unchanged.
- Refuse a mutation during planning, before staging or any batch write, when its longest computed temporary, staging, or cleanup path exceeds the documented platform budget: 991 UTF-8 bytes on macOS, 4063 on Linux, or 32702 UTF-16 code units on Windows. These boundaries keep a 32-unit POSIX or 64-unit Windows safety margin below the platform path limit.
- Quarantine files inside owner-checked private directories. Staged create trees use a reserved short slot inside their private container; empty temporary and staging containers are removed in place so a concurrent entry cannot be relocated with its parent.
- Owner-check every newly claimed private staging/quarantine directory before adoption. Rename-window `ENOENT` failures now warn that staging or an empty container may have moved instead of claiming cleanup succeeded or naming a stale location.
- Disclose escaped cleanup targets everywhere. Success- and failure-path temporary and recovery unlinks, post-quarantine escapes, and staging that cannot be inspected now name the uncertain location and possible remaining hard links instead of staying silent or claiming a stale path.
- Carry warnings from completed files into multi-file batch failure text, and deduplicate repeated warnings so unique disclosures stay visible in result summaries.

## 0.4.0 — 2026-08-08

- Canonicalize and revalidate replacement entries, preserve post-link metadata changes, verify staged create trees, and quarantine cleanup so swapped-in files or directories are preserved.
- Verify published creates and their new directories through the claimed entry instead of following it, so a swapped-in symbolic link can never redirect publication or cleanup onto an unrelated path.
- Report an uncertain commit, naming every retained path, when a create cannot be verified or rolled back because its parent moved, rather than claiming nothing was written.
- Recheck replacement input paths after the target checks as well as before.
- Keep one mutation-queue key per file. Pi resolves each key when it is acquired, so an operation holding two keys can have them collapse onto a single queue and wait on a lock it already owns.
- Reserve create roots and file names with exclusive no-clobber operations, revalidate create parents immediately before publication and no-change snapshots before return, sync every staged directory, and make all file writes cancellation-aware.
- Keep uncertain partial creates for inspection instead of deleting a possibly replaced path, and use basename-independent temporary names so maximum-length filenames remain editable.
- Remove ambiguous insert-idempotence guessing, fix indentation-delta correction, and let ordered LF anchors match prior output in uniform CRLF files.
- Treat `~` and `file://` as literal paths, preserve distinct Linux Unicode spellings, bound diagnostics, and report unavailable diff counts honestly.
- Tighten argument schemas and batch limits, consume compact retries only when execution begins, guard every originally missing target on create retry, surface batch warnings, and fix warning/diff rendering.
- Keep built-in mutation tools when replacement prerequisites are unavailable or another extension owns `apply_edits`; validate against Pi 0.84.1.

## 0.3.0 — 2026-08-06

- Require Pi 0.84.0 or later; Pi 0.83 and earlier are no longer supported.
- Validate the extension, package metadata, tool registration, active-tool behavior, renderers, and mutation queue integration against Pi 0.84.0's released implementation and emitted types.
- Add single-use compact retries for rewrite-only missing-create failures and edit-only missing or ambiguous `oldText` failures.
- Expand compact retries before validation and `tool_call` policy hooks, then rerun the normal planning and publication path.
- Refuse compact create retries when any target appeared after the original no-write failure.

## 0.2.12 — 2026-07-24

- Align tracked package-lock root version and license metadata with the published package.

## 0.2.11 — 2026-07-24

- Prebuild every nested-create staging tree before any batch target publication, so deterministic staging failures leave all targets unchanged.
- Reject targeted edits that would move or add U+FEFF at the content start instead of silently deleting unrelated text.
- Stage beside the verified ancestor when possible so cleanup survives ancestor rename/replacement.

## 0.2.10 — 2026-07-24

- Coalesce sibling creates sharing a missing root into one staged subtree publication, preventing the first create from invalidating later precomputed plans.

## 0.2.9 — 2026-07-24

- Stage complete missing directory trees under the verified ancestor and publish them with one rename, preventing parent-symlink swaps from redirecting nested creates or leaking temporary links.

## 0.2.8 — 2026-07-24

- Preserve leading U+FEFF in targeted-edit anchors so internal U+FEFF content is matched and replaced at the requested boundary.

## 0.2.7 — 2026-07-24

- Symmetric missing-path case folding covers APFS `ẞ`/`ß` aliases before batch publication.
- Targeted edits preserve pre-existing leading U+FEFF content while still blocking added BOMs.
- Bound cumulative ordered-edit expansion to prevent replace-all amplification from exhausting memory.
- Cache per-EOL replacement conversions across repeated matches.
- Preserve invocation order while resolving canonical single-file lock keys.

## 0.2.6 — 2026-07-24

- Pairwise ancestor-path checks avoid locale-sort interlopers (`a`, `a-`, `a/x`).
- Dangling parent symlinks fail create planning before any batch write.
- Create plans bind to the canonical parent and reject parent identity/symlink changes before publish.
- Single-file calls use the same missing-path canonical lock key as batches.

## 0.2.5 — 2026-07-24

- Strengthen missing-path case folding for APFS aliases (`ſ`/`s`, `ς`/`σ`, `ß`/`ss`, `ﬀ`/`ff`).
- Preserve exact `oldText` line endings before tolerance matching, preventing mixed-EOL wrong-block edits.
- Convert replacement line endings per matched anchor rather than file-wide dominant EOL.

## 0.2.4 — 2026-07-24

- Treat `ENOTDIR` as an invalid path (not a missing creatable file) during snapshot/plan.
- Reject multi-file batches where one target is a path-ancestor of another before any write.
- Plan-time checks that publication directories are writable (`W_OK|X_OK`) for replace and create.

## 0.2.3 — 2026-07-24

- Batch lock/dedupe keys canonicalize missing paths via deepest existing ancestor (symlink parents + case-fold on macOS/Windows) so alias creates cannot partial-write.
- Exact match discovery includes overlapping occurrences (`ana` in `banana`); uniqueness/overlap checks reject them.
- Remove heuristic `\n` unescaping of canonical strings; JSON already decodes real newlines.

## 0.2.2 — 2026-07-24

- Narrow `\n` unescape so Windows paths (`C:\new`, `C:\tmp`) and prose escapes are not corrupted.
- Insert `all` skips anchors that already have long/block insert text instead of doubling them.
- Short inserts no longer false-positive as already-applied against shared prefixes (`tes`/`t` in `test`).

## 0.2.1 — 2026-07-24

- Unescape model payloads like `line1\nline2` in rewrite/oldText/newText when no real newlines are present.
- Missing-edit diagnostics show the file head when no close match exists.

## 0.2.0 — 2026-07-24

- `insert: "before" | "after"` on edits: add text at an anchor without replacing it.
- Multi-file batches via `files: [{ path, edits|rewrite }, ...]` (plan all, then write; path aliases deduped via realpath).
- Insert already-applied detection and overlap checks use the matched anchor span.
- Plan-time safety preflight (setuid/setgid/hardlink/capabilities/platform) so multi-file batches fail closed before any write.
- Reject stray top-level edit fields when `files` is set.

## 0.1.2 — 2026-07-24

- Soften prompts: sell `rewrite` as easy whole-file path; do not ban shell.

## 0.1.1 — 2026-07-24

- Prompt/docs ladder: make `rewrite` the easy whole-file path (no `oldText`); keep `edits` for small unique patches.

## 0.1.0 — 2026-07-24

- Initial public release of `apply_edits` for Pi.
- Ordered multi-edit batches with atomic commit, rewrite/create modes, and fuzzy line matching.
- Hides built-in `edit`/`write` by default; keep them with `--apply-edits-with-builtins` or `PI_APPLY_EDITS_KEEP_BUILTINS`.
- Validated against Pi 0.82.0.

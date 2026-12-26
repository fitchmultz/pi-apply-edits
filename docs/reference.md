# Editing reference

Detailed tool formats, receipt contracts, and filesystem guarantees for `pi-apply-edits`. See [README](../README.md) for installation and quick start.

## Requirements

Pi 1.9.0 or later (official Pi or Fitch Pi) and Node 24.22.3 (24.x) or 26.13.1 and later.

Apple Silicon macOS and Linux are actively tested. Windows (`win32`) support is best-effort and is not tested in CI; file an issue or PR if you hit a Windows issue. Native existing-file replacement is unavailable on Windows.

Existing-file replacement requires these native tools:

- Apple Silicon macOS: the bundled Node-API addon uses `clonefile(2)` with a `copyfile(3)` fallback.
- Linux: GNU `/bin/cp`. Install `getcap` if the optional Linux x64 addon cannot load.
- Android/Termux: `pkg install coreutils`. If the optional Android arm64 addon cannot load, also install `attr` and `libacl`. The move fallback needs GNU `mv` with `--exchange` and `--no-clobber`.

Both addons ship prebuilt. No compiler or install script is needed. Other Linux and Android architectures use the same command-line fallbacks.

Android/Termux rejects extended ACLs and non-SELinux extended attributes.

## Loading and tool selection

All three tools (`apply_patch`, `replace_text`, `write_files`) register by default, subject to Pi's tool selections and exclusions. When an owned write tool is active and atomic replacement is supported, Pi's built-in `edit` and `write` tools are hidden while custom/remote writers stay active. Keep the built-ins alongside them with `--apply-edits-with-builtins` or `PI_APPLY_EDITS_KEEP_BUILTINS=1`.

On macOS and Linux, the first write on each filesystem probes a private file in the target directory (write, hard-link, rename). Filesystems with unstable inode identity or inconsistent link counts (such as macOS FAT/exFAT or Docker Desktop VirtioFS) refuse edits, creates, and moves before staging; filesystems without hard links (such as Linux `vfat`) refuse edits and moves while allowing exclusive-write creates; deletes work on all of them. After a filesystem refusal, hidden built-in writers are reactivated because they write in place.

Fitch Pi includes `change_dir`; official Pi can use the [archived standalone companion](https://github.com/fitchmultz/pi-change-working-dir). With `pi-change-working-dir` `>=0.5.0`, paths bind to the selected directory before approval hooks run so concurrent directory changes cannot redirect an admitted call. Older identifiable versions return upgrade guidance rather than falling back silently.

On Fitch Pi hosts that support scoped instructions, all three tools report their local targets before execution, including both ends of a move and calls made from codemode. When a directory has new instructions, Pi can stop the whole edit before any file changes. Read the instructions and retry the edit if it still fits. Previews report the same paths as read-only. Official Pi and earlier hosts continue to run the tools without this check.

In Pi's default system prompt, editing guidance applies only to visible tools owned by this extension. When `replace_text` is visible on Gemini 4 or Gemini Helium (matching both `gemini-4-helium` and `gemini-helium`, with or without a provider prefix), guidance steers targeted edits to `replace_text`, keeps `apply_patch` for moves/deletes and `write_files` for whole files when visible, and advises locating edits with `grep` context before full reads when `grep` is available. It asks Gemini to leave related code alone when sites are specified and include distinctive text for repeats. On other models (or without `replace_text`), guidance covers whichever owned tools are visible (`apply_patch` for focused edits and moves, keeping a move and its edits in one section, `replace_text` for repeats or ranges, `write_files` for whole files). `replace_text` and `write_files` request `strict: "prefer"` JSON-schema sampling.

## Tool formats

Each file in a call (up to 64 files per call) is planned completely before writing that file (no partial edits inside a file). Pre-flight structural errors (invalid arguments or edit option combinations), duplicate/alias targets, move-destination conflicts, permission, path-budget, and filesystem-safety errors reject the whole call before any write. In multi-file calls, when some files fail content matching, missing-target checks, or `create`-on-existing-file checks while others plan cleanly, the valid files commit and the error reports committed files, up to four detailed failures, and any omitted failing file indices so retries stay targeted (previews write nothing). A mid-batch publication error can still leave earlier files committed; when any path is verified committed or uncertain, the error strips "No changes were written." text and lists verified, uncertain, completed, failed/uncertain, and unattempted paths—inspect the receipt before retrying.

If a batch fails after writing some files, the error reports corrected matches in those files, including the path, matching strategy, and starting line. It excludes matches that were only planned.

### `apply_patch`

Canonical JSON arguments are `{ input, preview? }`. Callers (including codemode) may also pass a raw patch string or `{ patch, preview? }`, normalized to `{ input, preview? }`; sending both `input` and `patch` is rejected. Models using OpenAI grammar sampling send only patch text; that form does not support previews.

```text
*** Begin Patch
*** Update File: src/example.ts
@@
-const state = 'old';
+const state = 'new';
*** Add File: src/new.ts
+export const ready = true;
*** Delete File: obsolete.txt
*** End Patch
```

- **Envelope and single mention:** Wrap every patch—including pure moves and deletes—in one `*** Begin Patch` … `*** End Patch` envelope. Each path (including Move destinations) may appear once per patch; rewrite an existing file with one `Update File` section or `write_files` (`mode: "replace"`), not `Delete File` + `Add File`.
- **Moves:** Place `*** Move to: new/path` immediately after `*** Update File:` (with or without hunks). Add and Move never overwrite existing destinations; directory operations are rejected. Moves stay on one filesystem, publish the destination before removing the source, and support in-place case/normalization respelling on insensitive volumes when the parent directory is readable.
- **Anchors and matching:** Preserves BOM, mixed line endings, final-newline state, and untouched bytes; added indentation is literal. Exact matching runs before bounded whitespace/typography correction. Give each `@@` chunk unique remaining source context (never bare `}` or `});` alone): use bare `@@` or `@@ <unique literal line>` (stacked anchors supported; unified-diff headers like `@@ -1 +1 @@` fall back by ignoring line numbers when old lines exist). Insert `+` lines before the next unique context line, or append with bare `@@` and `+` lines only (or after a named anchor); `*** End of File` pins the final chunk to the tail. Chunks advance in original-file order, and whole-file sequence feasibility resolves repeated context whenever only one strictly-ordered assignment fits; in `Add File`, every line starts with `+` (including blanks) and `@@` is omitted. A trailing empty context/deletion line retries once as the file's terminating newline.
- **Diagnostics:** Planning checks all files in a batch and all chunks/edits within a file, reporting up to four failures per level in one pass (and listing omitted failing file indices) without modifying failed files. Missing-match errors report consumed line bounds, ordering hints, and bounded `Closest match in scope (lines X-Y, N% similar):` excerpts. Ambiguous-context errors narrow candidates to sequence-feasible matches and list up to four matches with up to eight distinguishing lines above (or below the matched block when lines above do not distinguish them). They suggest a unique `@@` anchor, alone or stacked after existing anchors, only if replaying the chunk selects the indicated source span and no other. Suggestions skip punctuation-only/closing lines and numeric headers.
- **Ambiguous chunks:** Literal anchors and chunk context share one retry hint per batch. Unified-diff headers have separate guidance about line numbers. If no lines above a match distinguish it within the search scope and excerpt limit, add unique context below the match or use a unique `@@` anchor.

### `replace_text`

Accepts `files: [{ path, edits }]` (up to 100 ordered edits per file; group all edits per path) and optional `preview`:

- **Ordered in-memory planning:** Each edit sees the result of preceding edits in that file; diagnostic line numbers and retry anchors reflect that unpublished state.
- **Replacements:** Use short unique literals; `oldText` must be unique unless `all: true` selects non-overlapping left-to-right matches. Identical `oldText`/`newText` pairs emit a warning with `0` replacements when other edits change a file, mark the file `unchanged` when all its edits are no-ops, and fail the call when the text is missing or no file changes.
- **Inclusive ranges (`endText`):** Replaces from unique `oldText` through a unique `endText` after it. Choose a distinctive end rather than a repeated closing brace. This avoids copying block interiors and cannot be combined with `all: true` or `insert`.
- **Inserts (`insert: "before" | "after"`):** Preserves the anchor with no implicit separator (avoids copying surrounding blocks); `newText` must be non-empty.
- **Corrections and ambiguity:** Complete-line matching can adjust Unicode typography, trailing whitespace, or uniform indentation shifts (reporting warnings and shifting replacement indentation while keeping inserts literal). Ambiguity errors offer verified unique retry strings for `oldText`/`endText`/`insert: "after"` and distinguishing context for `insert: "before"`.

### `write_files`

Accepts `files: [{ path, content, mode: "create" | "replace", preserveFormatting? }]` and optional `preview`:

- `create` refuses existing entries and writes exact UTF-8 bytes.
- `replace` requires an existing regular file and preserves an existing UTF-8 BOM and dominant line ending unless `preserveFormatting: false`. Invalid Unicode and NUL bytes are rejected.

## Previews and receipts

`preview: true` plans diffs against live files without writes, staging, write permissions, or filesystem probes. Model-facing preview text and `previewDiff` cap at 50 KB or 2,000 lines (`previewDiffTruncated: true`), while per-file receipts retain complete generated diffs (within the 1 MiB / 20,000-line diff budget, else `diffTruncated: true`).

Every executed call returns top-level `isError: true` when failed and shares these fields across `details` (direct calls / expanded TUI) and `structuredContent` (`outputSchema` receipt for nested callers):

- `modifiedFiles`: verified committed absolute paths (including both paths of a completed move; excludes `uncertain`, `unchanged`, and `preview` entries). Direct calls feed `modifiedFiles` into Pi compaction tracking.
- `files`: per-file `path`, `operation`, optional `moveTo`, `warnings`, `status` (`applied`, `unchanged`, `failed`, `unattempted`, `uncertain`), `editsRequested`, `editsApplied`, `matches`, `bytesBefore`, `bytesAfter`, `addedLines`/`deletedLines`, `diff`, and `diffTruncated`.
- Optional `preview: true` (read-only calls) and optional `error` (failed calls).

`editsRequested` counts the submitted replacements or patch chunks, even for failed and unattempted files. A whole-file write, delete, or move without chunks counts as one. `editsApplied` is zero unless the file was applied.

Completed plans include both byte counts, even for previews and unpublished plans. `bytesBefore` is the source size (zero for an empty file or a planned create). `bytesAfter` is the planned size. If planning failed or never ran, `bytesAfter` is absent and `bytesBefore` appears only if the source was measured. Use `status` and `modifiedFiles` to determine what was written.

`structuredContent` adds `summary` (plus `previewDiff` and `previewDiffTruncated` on text-diff previews); `details` omits `summary`, and neither receipt contains `isError`. On failure, `structuredContent.summary` distinguishes full from partial failures and lists verified commit counts plus the indices and statuses of files other than `applied` or `unchanged` alongside `error`. In nested callers like codemode, tool errors resolve to `structuredContent` instead of throwing—check `receipt.error`, not just `.catch()` (pre-execution schema or policy rejections throw with no receipt). Emit `summary` and needed fields rather than `files[].diff`, and include `error`, `modifiedFiles`, and each file's `path` and `status` on error. Consumers and extensions listening for file writes must inspect `modifiedFiles` on `apply_patch`, `replace_text`, and `write_files` rather than assuming `edit`/`write` or inferring writes from input arguments.

## Filesystem guarantees

- **Path resolution:** Relative paths resolve against the admitted execution directory; only leading `~` or `~/` expands to home (`./~` is formatted with `./` in receipts to avoid ambiguity). `..`, `~/...`, and absolute paths are permitted (not a sandbox), and POSIX symlink traversal is native.
- **Concurrency and atomic replacement:** Overlapping paths share Pi's mutation queue in invocation order while unrelated files run in parallel. Existing files publish via same-directory atomic rename over a metadata-preserving native clone (`renameat2` exchange or GNU `mv --exchange` on Android/Termux). A best-effort directory-entry, metadata, and content recheck runs immediately before publication, but portable Node has no compare-and-swap rename: on macOS and Linux an external atomic replacement in the final pre-rename syscall window can still win or be overwritten without detection or a recovery copy, whereas Android's exchange atomically retains whichever inode occupied the target at that instant. Post-publication verification reports success only for the prepared target and never attempts rollback on mismatch, reporting whether the published edit remains at the target and retaining any displaced version at a named recovery path.
- **Symlinks and metadata:** Text edits follow symlinks to replace target content without replacing the symlink; Delete and pure Move act on the symlink entry itself (combining content edits with a symlink move is rejected; dangling symlink batch entries fail before locking). macOS (via the bundled `native/darwin-arm64.node` addon) and Linux (GNU `cp` with native capability checks or `getcap`) preserve ownership, mode, ACLs (including macOS direct-child inheritance on create), and xattrs while rejecting setuid/setgid, capability-bearing, non-regular, and hard-linked targets. Android/Termux preserves mode, ownership, and SELinux context and fails closed on extended ACLs or non-SELinux xattrs.
- **Missing directories, path budgets, and cleanup:** Missing parent directories are created only for explicit creates and moves under a package-local create mutex with exclusive no-clobber claims (rejecting batches whose `missing/../file` traversal overlaps another target). Computed temporary/staging/cleanup paths exceeding 991 UTF-8 bytes on macOS or 4,063 bytes on Linux/Android fail before staging. Newly claimed directories are owner-checked, and cleanup quarantines staged roots and recovery files in private containers without relocating concurrent entries.

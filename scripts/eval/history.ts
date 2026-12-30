import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { promisify } from "node:util";
import { isMissingPathError } from "../../src/fs/errors.ts";
import { withoutGitRepositoryOverrides } from "./environment.ts";
import type { EvalTask, TaskVerification, TaskWorkspace } from "./types.ts";

interface Revision {
  readonly id: string;
  readonly commit: string;
  /** A projection of the same paths on both sides, including unchanged neighbors. */
  readonly paths: readonly string[];
  /** New files only. Moves retain the original permissions. */
  readonly creates?: readonly string[];
  readonly prompt: string;
}

interface Entry {
  readonly mode: number;
  readonly bytes?: Buffer;
  readonly created?: boolean;
}

type Tree = ReadonlyMap<string, Entry>;

const exec = promisify(execFile);
async function git(args: readonly string[], signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  const { stdout } = await exec("git", ["--no-replace-objects", ...args], {
    cwd: resolve(import.meta.dirname, "../.."),
    env: withoutGitRepositoryOverrides({
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: devNull,
    }),
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
    ...(signal === undefined ? {} : { signal }),
  });
  return stdout;
}

// Use raw blobs, never checkout filters, the index, or the working copy.
async function treeAt(
  ref: string,
  paths: readonly string[],
  signal?: AbortSignal,
  creates: readonly string[] = [],
): Promise<Tree> {
  const tree = new Map<string, Entry>([[".", { mode: 0o700 }]]);
  const listing = await git(["ls-tree", "-z", ref, "--", ...paths], signal);
  for (const line of listing.toString().split("\0")) {
    if (line === "") {
      continue;
    }
    const [, mode, path] = /^100(644|755) blob \S+\t(.+)$/u.exec(line) ?? [];
    if (mode === undefined || path === undefined || !paths.includes(path)) {
      throw new Error(`Expected a regular source file at ${ref}: ${line}`);
    }
    for (let dir = posix.dirname(path); dir !== "."; dir = posix.dirname(dir)) {
      tree.set(dir, { mode: 0o755 });
    }
    tree.set(path, {
      mode: Number.parseInt(mode, 8),
      bytes: await git(["show", `${ref}:${path}`], signal),
      created: creates.includes(path),
    });
  }
  return tree;
}

async function workspace(tree: Tree, signal?: AbortSignal): Promise<TaskWorkspace> {
  signal?.throwIfAborted();
  const workdir = await mkdtemp(join(tmpdir(), "pi-apply-edits-history-"));
  const clean = async (): Promise<void> => rm(workdir, { recursive: true, force: true });
  try {
    for (const [path, { mode, bytes }] of tree) {
      signal?.throwIfAborted();
      const file = join(workdir, path);
      if (bytes === undefined) {
        await mkdir(file, { recursive: true });
      } else {
        await writeFile(file, bytes, signal === undefined ? {} : { signal });
      }
      await chmod(file, mode);
    }
    signal?.throwIfAborted();
    return { workdir, clean };
  } catch (error) {
    await clean();
    throw error;
  }
}

async function difference(
  file: string,
  entry: Entry,
  stat: Stats,
  createdDirectory: boolean,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (entry.bytes === undefined ? !stat.isDirectory() : !stat.isFile()) {
    return entry.bytes === undefined ? "expected directory" : "expected regular file";
  }
  const mode = stat.mode & 0o7777;
  // Git's ce_permissions records owner execute, not the permissions selected by the creator's umask.
  if (entry.bytes === undefined) {
    if (entry.created === true || createdDirectory) {
      if ((mode & 0o700) !== (entry.mode & 0o700)) {
        return `mode ${mode.toString(8)}, expected owner rwx`;
      }
    } else if (mode !== entry.mode) {
      return `mode ${mode.toString(8)}, expected ${entry.mode.toString(8)}`;
    }
    return undefined;
  }
  if (entry.created === true) {
    if ((mode & 0o100) !== (entry.mode & 0o100)) {
      return "executable bit differs";
    }
  } else if (mode !== entry.mode) {
    return `mode ${mode.toString(8)}, expected ${entry.mode.toString(8)}`;
  }
  if (stat.size !== entry.bytes.length) {
    return `${stat.size} bytes, expected ${entry.bytes.length}`;
  }
  const actual = await readFile(file, signal === undefined ? {} : { signal });
  const expected = entry.bytes;
  if (!actual.equals(expected)) {
    return `content differs at byte ${expected.findIndex((byte, index) => byte !== actual[index])}`;
  }
  return undefined;
}

export async function verifyHistoryTree(
  workdir: string,
  before: Tree,
  after: Tree,
  signal?: AbortSignal,
): Promise<TaskVerification> {
  const unexpectedFiles: string[] = [];
  const missingEdits: string[] = [];
  const deviations: string[] = [];
  const unseen = new Set(after.keys());
  function mismatch(path: string, reason: string): void {
    const original = before.get(path);
    const expected = after.get(path);
    const intended =
      expected === undefined
        ? original !== undefined
        : original?.mode !== expected.mode ||
          (expected.bytes !== undefined && original.bytes?.equals(expected.bytes) !== true);
    if (intended) {
      missingEdits.push(path);
    } else {
      unexpectedFiles.push(path);
    }
    deviations.push(`${path}: ${reason}`);
  }
  async function visitRemovedDirectory(path: string, file: string): Promise<void> {
    try {
      const stat = await lstat(file);
      if (!stat.isDirectory()) {
        mismatch(path, "not removed");
        return;
      }
      for (const name of (await readdir(file)).sort()) {
        await visit(posix.join(path, name));
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (!isMissingPathError(error)) {
        mismatch(path, "unreadable");
      }
    }
  }
  async function visit(path: string): Promise<void> {
    signal?.throwIfAborted();
    const entry = after.get(path);
    const file = join(workdir, path);
    if (entry === undefined) {
      const original = before.get(path);
      if (original !== undefined && original.bytes === undefined) {
        await visitRemovedDirectory(path, file);
        return;
      }
      mismatch(path, original !== undefined ? "not removed" : "unexpected entry");
      return;
    }
    unseen.delete(path);
    try {
      const stat = await lstat(file);
      const prior = before.get(path);
      const createdDirectory =
        entry.bytes === undefined && (prior === undefined || prior.bytes !== undefined);
      const reason = await difference(file, entry, stat, createdDirectory, signal);
      if (reason !== undefined) {
        mismatch(path, reason);
      }
      if (entry.bytes === undefined && stat.isDirectory()) {
        for (const name of (await readdir(file)).sort()) {
          await visit(posix.join(path, name));
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      mismatch(path, isMissingPathError(error) ? "missing" : "unreadable");
    }
  }
  await visit(".");
  signal?.throwIfAborted();
  for (const path of unseen) {
    mismatch(path, "missing");
  }
  const passed = deviations.length === 0;
  return {
    passed,
    behaviorPassed: passed,
    unexpectedFiles,
    missingEdits,
    ...(passed ? {} : { behaviorError: deviations.join("; ") }),
  };
}

function cacheTree(load: (signal?: AbortSignal) => Promise<Tree>) {
  let tree: Tree | undefined;
  // A cancelled load must not cancel callers with a different signal or poison retries.
  const pending = new Map<AbortSignal | undefined, Promise<Tree>>();
  return async (signal?: AbortSignal): Promise<Tree> => {
    signal?.throwIfAborted();
    if (tree !== undefined) {
      return tree;
    }
    let loading = pending.get(signal);
    if (loading === undefined) {
      loading = load(signal)
        .then((loaded) => {
          tree = loaded;
          return loaded;
        })
        .finally(() => pending.delete(signal));
      pending.set(signal, loading);
    }
    return loading;
  };
}

function historyTask({ id, commit, paths, creates, prompt }: Revision): EvalTask {
  const before = cacheTree((signal) => treeAt(`${commit}^`, paths, signal));
  const after = cacheTree((signal) => treeAt(commit, paths, signal, creates));
  return {
    id,
    prompt: `${prompt}\nThis is a partial source snapshot. Edit only the specified files. Preserve all unrelated bytes, file modes and existing spacing. Use LF, a final newline, two-space indentation and the surrounding style. Do not install, run tests, or generate artifacts.`,
    createWorkspace: async (signal) => workspace(await before(signal), signal),
    async verify(workdir, _timeoutMs, signal) {
      const original = await before(signal);
      return verifyHistoryTree(workdir, original, await after(signal), signal);
    },
  };
}

export const historyTasks: readonly EvalTask[] = [
  {
    id: "history-failed-receipt",
    commit: "7ff2044568c1f20ae0666735e4762058009c34f8",
    paths: ["src/tool-results.ts", "test/runtime.test.ts", "test/transport.test.ts"],
    prompt:
      "Represent unknown file sizes in src/tool-results.ts by making both byte counts in fileReceiptSchema optional like the line counts. In test/runtime.test.ts, adjust only the failed other.txt edit in the nested receipt expectation: it requested one edit, had six bytes before and has no bytesAfter field. Keep the sibling, previews and all zero counts unrelated to those changes intact.",
  },
  {
    id: "history-native-path",
    commit: "a30346ec31e094d0174afd77c07884ddf022de57",
    paths: [
      "src/native-path.ts",
      "src/apply-edits.ts",
      "src/editing/queue.ts",
      "src/editing/planning.ts",
      "src/editing/receipts.ts",
      "src/editing/contracts.ts",
    ],
    prompt:
      "Move the complete exported resolveInputPath function from src/editing/queue.ts to src/native-path.ts immediately before operationPath with a blank line on each side. In its exact old position leave a one-line named re-export from the new module. Redirect the re-export in src/apply-edits.ts and imports in src/editing/planning.ts and src/editing/receipts.ts directly to native-path.ts, retaining relative paths and import order. In receipts.ts also make mutableDetails local by dropping its export keyword.",
  },
  {
    id: "history-lazy-errors",
    commit: "ade5178d638e1840bd27bff439a6fd6e81c2c6ae",
    paths: ["src/patch/update.ts", "src/patch/source.ts"],
    prompt:
      "In src/patch/update.ts defer missing-match messages. Change all three readonly message fields typed string and the recordError message parameter to zero-argument functions returning string. In all five calls to this.#matcher.missing keep the call itself as the value, removing the trailing message property access. Evaluate the function only inside recordError's existing capped errors.push object: replace its message shorthand with an explicit property calling message. Don't change wrapping or other message references.",
  },
  {
    id: "history-diff-window",
    commit: "821d913998631534e909b57fd09e0499bef6f1df",
    paths: ["src/editing/receipts.ts", "src/editing/text.ts"],
    prompt:
      "Simplify src/editing/receipts.ts to diff complete texts. Inline the MAX_DIFF_EDIT_LENGTH literal into PATCH_OPTIONS and delete the constant. Remove the whole helper region between OMITTED_DIFF and type BoundedPatch (including comments), leaving one blank line. In boundedPatch keep the equality return; combine the bytes and summed line count cutoffs in that order in a single one-line if using ||, inline the sum, and return OMITTED_DIFF as before. Drop all other prechecks and window setup; pass oldText and newText directly in the single-line structuredPatch call. Remove skipped from the formatBoundedPatch call and signature and remove both hunk start adjustments. Keep the remaining logic unchanged.",
  },
  {
    id: "history-preflight",
    commit: "48342c52c902cfec1fc5967866aef42a50369d06",
    paths: ["src/apply-edits.ts", "src/tools.ts", "src/patch.ts"],
    prompt:
      "Remove the PreflightPatch cache. In src/apply-edits.ts delete that exported class and the blank line following it; accept only a string input in applyPatchToFiles. Drop the patch local, parsing input inline where operations are mapped. In src/tools.ts remove the class import, WeakMap and its two comment lines. In createPatchTool's getLocalEditTargets return a multiline object directly with one trailing-comma property per line: paths obtained by parsing params.input and mapping paths exactly as the old constructor did, then the existing preview expression. In execute remove the patch and input locals and pass params.input directly to applyPatchToFiles. Retain existing line breaks elsewhere.",
  },
  {
    id: "history-publish-warnings",
    commit: "857469957ca24b36b3643123883c8681136d6dad",
    paths: ["src/fs/entry-move.ts", "src/fs/nested-publication.ts", "src/fs/contracts.ts"],
    prompt:
      "In the ReplacementMove and NestedPublication classes in src/fs/entry-move.ts and src/fs/nested-publication.ts, stop spreading awaited publishMoveDestination results into warnings.push. At each site assign the expression being spread to const publishWarnings, removing the spread's outer parentheses. Start the direct await on the assignment line and unindent its argument block one level. For the Android ternary put the condition on the next indented line and keep both branches on their own lines. Immediately follow each assignment with a braced for-of loop using const warning to push individual warnings to the same receiver, one statement per line, no intervening blank lines.",
  },
  {
    id: "history-model-block",
    commit: "6ceb217083b5f702c452813d781bdbc850526471",
    paths: ["test/runtime.test.ts", "test/extension.test.ts"],
    prompt: String.raw`In test/runtime.test.ts, normalize model metadata only in the four Gemini prompt equality assertions after the prompts destructuring. Right after the openaiPrompt defined assertion add matching assertions for the next four prompt variables in order. Then define a local const stripModelBlock, an expression-bodied arrow with a prompt parameter and return both typed string. Put the body one indent deeper on the next line: call prompt.replace with a Unicode regex literal matching an optional \n, literal <model>, lazy zero-or-more [\s\S], closing model tag, optional \n, replacing with a double-quoted newline escape. Wrap each prompt on both sides of the four comparisons, stripping before the guideline replacement. Only the assert.equal with .replace should span lines (one argument per line with trailing commas). No extra blank lines.`,
  },
  {
    id: "history-path-rules",
    commit: "057881fd14dc5725c0768e20da8005f3bf890bc7",
    paths: ["scripts/language-policy.ts", "scripts/exception-shapes.ts", "scripts/eval/types.ts"],
    prompt: String.raw`Delete the obsolete scripts/exception-shapes.ts file. In scripts/language-policy.ts change just the expression inside testOnly's parenthesized return to three Unicode regex literal .test(path) checks, one per line joined by trailing ||. First match directories: start or separator, then __tests__, tests? (optional s), test-support or test-fixtures in that order, then a separator. Use a character class containing forward slash then escaped backslash for each separator, and noncapturing groups for alternatives. Second use the existing dot-prefixed test/spec filename pattern through end of string, adding test-fixtures then test-support after spec. Third match a literal dot, test or spec, -d, literal dot, optional c or m in a character class, then ts at end of string.`,
  },
  {
    id: "history-split-support",
    commit: "a30346ec31e094d0174afd77c07884ddf022de57",
    creates: ["src/fs/support.ts"],
    paths: [
      "src/fs/platform.ts",
      "src/fs/volume-support.ts",
      "src/fs/support.ts",
      "src/fs/errors.ts",
      "src/file-system.ts",
      "extensions/apply-edits.ts",
    ],
    prompt:
      "Create src/fs/support.ts by moving two blocks verbatim, separated by a blank line: the JSDoc and maySupportExistingFileReplacement function from src/fs/platform.ts, then the listeners declaration through notifyUnsupportedFilesystem inclusive from src/fs/volume-support.ts. Remove each original block including its following blank line. Import notifyUnsupportedFilesystem directly from the new module in both original files, replacing the old import in place in platform and appending a named import last in volume-support. In src/file-system.ts replace the platform and volume-support re-exports with two one-line re-exports in place: supportsExistingFileReplacement from platform, then maySupportExistingFileReplacement and onUnsupportedFilesystem in that order from support. In extensions/apply-edits.ts redirect the corresponding import from file-system to support. Use relative .ts paths.",
  },
  {
    id: "history-heap-probe",
    commit: "9f10f8ee8c1802ffc8d1afe759fbd4ebbdef420b",
    paths: ["test/apply-edits.test.ts", "src/editing/targeted.ts"],
    prompt:
      "In test/apply-edits.test.ts isolate just the bounded-heap replace-all amplification test from SDK startup. Point its moduleUrl at editing/targeted.ts under src instead of apply-edits.ts. Immediately above that declaration add a // comment reading “Measure replacement memory without loading Pi's SDK through the file mutation queue.” Remove only the outdated 32 MB comment from that test's spawnSync argument list. Do not touch the embedded program or heap limit.",
  },
  {
    id: "history-prebuild",
    commit: "835a8e4cec433b03d575f2a7eae7241db9d50717",
    paths: [".gitignore", "package.json", "scripts/check.ts", "test/transport.test.ts", ".npmrc"],
    prompt:
      "Wire up prebuilt package consumption. In package.json replace the extensions and src files entries with one dist entry. Put build then prepare scripts first, each using node to run the same-named .mjs file under scripts/. Prefix test with npm run build && and a space. Pin esbuild to 0.28.2 just after @types/node in devDependencies. Point pi.extensions at the JS version of the same entry under ./dist/, retaining its extensions/ subdirectory. In .gitignore add dist/ immediately after node_modules/. In scripts/check.ts prepend build to the runtime gates.push arguments. In test/transport.test.ts have additionalExtensionPaths load the package root via the same fileURLToPath and URL expression with ../, collapsing the property to one line with a trailing comma. No new files.",
  },
  {
    id: "history-suite-order",
    commit: "1ee57865b0435f3a084643ffed7c01c377c1a795",
    paths: ["scripts/check.ts", "scripts/quality-config.ts"],
    prompt:
      "In scripts/check.ts schedule runtime tests by descending file size. Add statSync after readdirSync in its import. Replace the comment above runtimeTests with “Start larger suites first so fewer workers sit idle waiting for the last suite to finish.” Remove the priority declaration chain and priority sort. Retain the directory read, filter and path map. Continue that chain by mapping file to a parenthesized object with file shorthand then size from statSync(file).size, sorting with a and b using a parenthesized ternary (strict size equality first, a.file.localeCompare against b.file on ties, otherwise subtract sizes), then mapping back to file via parameter destructuring. One chain method per line, expression-bodied arrows with parenthesized parameters.",
  },
  {
    id: "history-respelling",
    commit: "39d81622ab372309e5d2f87570bb5dc43919d551",
    paths: ["src/fs/contracts.ts", "src/editing/queue.ts", "src/fs/planning.ts"],
    prompt:
      "In src/fs/contracts.ts append an optional respelling property typed boolean | undefined as the last member before the closing brace of both EntryMovePlan and ReadonlyEntryMovePlan. Make it readonly only in the latter. Above just the mutable property put a single-line JSDoc reading “The destination names the source entry itself under another case or normalization.” In src/editing/queue.ts, in assertDistinctTargets extend the existing prior-defined condition with && requiring prior to be strictly unequal to target.index. Immediately above that if add a // comment reading “A move whose destination folds to its own source is planned as a respelling or rejected.” No new blank lines.",
  },
  {
    id: "history-acl-lifetime",
    commit: "a3a8465541d79ae7fe7f9d967db3af954b72c408",
    paths: ["extensions/apply-edits.ts", "src/file-system.ts", "src/tool-rendering.ts"],
    prompt:
      "In src/file-system.ts add a one-line re-export of releaseMacosAclHelper then retainMacosAclHelper from ./fs/macos-acl.ts immediately after the platform re-export. In extensions/apply-edits.ts prepend those names in that order to the file-system import, one name per line with trailing commas. Inside editingExtension call reuseAclHelperPerRun with pi between the before_agent_start and session_before_compact registrations, no blank lines. Insert a non-exported function of that name between editingExtension and resolveExecutionCwd with one blank line on either side, parameter pi: ExtensionAPI, return type void, and single-line JSDoc “Edit calls in one agent run reuse a macOS ACL helper, which exits once the run settles.” Start with a const owner initialized to an empty object. Register three pi.on handlers in order: agent_start calls retainMacosAclHelper with owner; agent_settled and session_shutdown each await releaseMacosAclHelper with owner. Use separate zero-argument block arrows, async only for the last two, one call on its own line per body, no internal blank lines.",
  },
  {
    id: "history-retry-boundaries",
    commit: "9b4ba6c9df01074fd2ed15f3e8e39f5e323b0c47",
    paths: ["extensions/apply-edits.ts", "test/extension.test.ts", "tsconfig.json"],
    prompt:
      "Remove only the session_shutdown registration of clearRetries from extensions/apply-edits.ts. In test/extension.test.ts mirror agentSettled with sessionTree as the last member of ExtensionHarness and mirror the agent_settled handler assignment for session_tree at the end of createHarness's on callback. At the end of the try block in the factory test for clearing unused compact retries, add the // comment “These are the live-instance reset boundaries, independent of teardown.” then a braced for-of loop with const reset over an inline array of state.sessionStart then state.sessionTree. Use four single-line statements in the loop: repeat the test's awaited assert.rejects with call ID unused (same arguments, cast and regex, no trailing commas); assert the result of prepare with the same retry shape and ID unused; await an optional call to reset; repeat the test's assert.throws for that same prepare call with regex /unavailable/. Use double quotes, no new blank lines and no wrapping even on long lines.",
  },
  {
    id: "heldout-home-path",
    commit: "56b29ac30dd7040662ea975f84aa09b33a9b80f1",
    paths: ["test/patch.test.ts", "test/editor.test.ts"],
    prompt:
      "Update only test/patch.test.ts for home expansion. Add homedir before tmpdir in the OS import. In the original UTF-16 header spans test replace the title suffix after the comma with “expanding leading ~/”. Replace the ~/literal example by ~/expanded then ./~/literal on separate lines, preserving the emoji and escape examples. Right after parsing rebound add const home from homedir() and const homePrefix using a one-line ternary that returns home if it ends in / or a template literal appending / otherwise. Change the expected parsed.paths.map arrow to a block: first a braced if for span.path starting with ~/ returning a template literal concatenating homePrefix and span.path.slice(2); then return the original absolute-path ternary. One statement per line, double quotes, no extra blank lines.",
  },
  {
    id: "heldout-partial",
    commit: "4842b6c46bb059ec30309918878f30a77d1eeab3",
    paths: ["test/runtime.test.ts", "test/transport.test.ts"],
    prompt:
      "In test/runtime.test.ts update only the nested codemode receipt flow for partial success. Change UNPUBLISHED to PARTIAL in the embedded failed batch and matching diff expectation. Replace errorHasConclusion throughout by errorMentionsFailedFile, computed in place using error.includes with the exact old expected files[1] error text (keep the embedded line intact otherwise). In that failed batch expectation change the summary count from 0 to 1 without correcting the plural. Set error to “Applied 1/2 files (new.txt); 1 file failed and was not modified. Retry only the failed file:” with the double-quoted string on the next indented line like summary. List file as the only modified file. Mark its receipt applied with one edit applied and 15_008 bytes after. Expect PARTIAL rather than EDITED in the final disk assertion. Keep the other receipts untouched.",
  },
  {
    id: "heldout-manifest",
    commit: "3456cd26fd2cb3e1b11e45634eeb685e923625a8",
    paths: [".github/workflows/pi-compatibility.yml", ".github/workflows/npm-version.yml"],
    prompt:
      "In .github/workflows/pi-compatibility.yml split manifest extraction from static. Insert manifest immediately before static using its runner, moving outputs there. Copy static's checkout step into manifest with sparse-checkout: package.json then sparse-checkout-cone-mode: false before persist-credentials. Move the package step id, run block header and only its first node command to manifest after checkout. Leave the rest in static as a run block named like the other npm version steps. Have official depend on manifest instead of static, including all declared output references. Add manifest just before static in compatibility's needs. Replace all three disabled package manager cache settings with cache: npm. Immediately below that in official add cache-dependency-path for extension/package-lock.json on the same line as its key. In fork use a literal block (|) with extension/package-lock.json then fork/package-lock.json on separate lines. No other changes; one blank line between jobs.",
  },
  {
    id: "heldout-workflow-move",
    commit: "8e2ce92411aa735befaf4df1558aa459c6bde10b",
    paths: [".github/workflows/check.yml", ".github/workflows/pi-compatibility.yml", ".gitignore"],
    prompt: `Move .github/workflows/check.yml to .github/workflows/pi-compatibility.yml, name it Pi compatibility, put pull_request before push, change the concurrency prefix to pi-compatibility- and remove the top-level env block. Keep one blank line between top-level sections.
After workflow_dispatch add workflow_call with inputs, each with description, type and default in that order: official-version (Official stable version resolved for this run; blank resolves latest), fork-ref (Maintained fork commit resolved for this run; blank resolves main), release-qualification (True when called from npm-release.yml to qualify a release commit). Use plain descriptions, string types defaulting to two single quotes except the last, boolean default false.
Rename the resolve job to hosts and update all needs, output references and uppercase RESOLVE variables consistently. Use resolve-hosts.yml@main without a comment; replace the automation-ref argument by official-version then fork-ref from matching inputs using normal spaced GitHub expressions. Replace references to env.PI_AUTOMATION_REF with needs.hosts.outputs.automation-ref. Before hosts' uses add a folded if (>-): first line inputs.release-qualification == true OR github.event_name != 'push' followed by OR, second line negated startsWith on github.event.head_commit.message with prefix 'chore(release): ' (use || and !). In compatibility make if folded likewise with always() && on its own line then the same two-line condition enclosed in parentheses.
Change both global npm install run steps to literal blocks. First line assigns PM to the existing double-quoted command substitution. Next line runs npm exec --yes with --package="$PM", then -- and the original npm install command using "$PM" for its package. Preserve all other arguments and indentation.`,
  },
].map(historyTask);

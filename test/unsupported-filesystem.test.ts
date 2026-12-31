import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { constants, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock, test as nodeTest, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import editingExtension from "../extensions/apply-edits.ts";
import { applyPatchToFiles, replaceTextInFiles, writeFiles } from "../src/apply-edits.ts";
import {
  runWithUnsupportedFilesystemHandler,
  supportsExistingFileReplacement,
} from "../src/file-system.ts";
import {
  execText,
  readPreservableAndroidMetadata,
  type assertAndroidPublicationSupport,
  type movePreparedFileNoReplace,
  type replacementSupportInfo,
} from "../src/fs/platform.ts";
import { androidMetadata, type LinuxAddon } from "../src/fs/linux-fs.ts";
import type { assertPublicationFilesystem } from "../src/fs/volume-support.ts";
import { EDITING_TOOL_NAMES } from "../src/tools.ts";

type LinkArgs = Parameters<typeof link>;
type RenameArgs = Parameters<typeof rename>;
type StatArgs = Parameters<typeof lstat>;

// This process models a filesystem without hard links, such as FAT or exFAT. Filesystems are
// probed once per process, so every probe here observes the refusal.
const nativeLink = link;
mock.method(nodeFs.promises, "link", async () => {
  throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });
});
syncBuiltinESMExports();

const skip =
  process.platform !== "darwin" && process.platform !== "linux"
    ? "only hard-link publication probes its filesystem"
    : !(await supportsExistingFileReplacement()) && "existing-file replacement is unavailable";

async function fixture(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(await realpath(tmpdir()), "pi-edit-no-links-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  await writeFile(join(path, "code.py"), "print('hello')\n");
  return path;
}

const refusal = (path: string) =>
  new RegExp(
    `^files\\[0\\]: Cannot publish .*${path}: the filesystem at .* does not support hard links, which verified publication requires\\. No changes were written\\.`,
  );

function isVolumeProbe(value: unknown): value is {
  readonly assertPublicationFilesystem: typeof assertPublicationFilesystem;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "assertPublicationFilesystem" in value &&
    typeof value.assertPublicationFilesystem === "function"
  );
}

async function freshVolumeProbe(id: string) {
  const url = new URL("../src/fs/volume-support.ts", import.meta.url);
  url.search = id;
  const loaded: unknown = await import(url.href);
  assert(isVolumeProbe(loaded));
  return loaded.assertPublicationFilesystem;
}

function isAndroidProbe(value: unknown): value is {
  readonly assertAndroidPublicationSupport: typeof assertAndroidPublicationSupport;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "assertAndroidPublicationSupport" in value &&
    typeof value.assertAndroidPublicationSupport === "function"
  );
}

async function withFsMocks(t: TestContext, run: () => Promise<void>): Promise<void> {
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

nodeTest(
  "a filesystem without hard links refuses edits and moves before staging and keeps creates",
  { skip },
  async (t) => {
    const cwd = await fixture(t);
    const stale = t.mock.fn(() => {
      throw new Error("disposed session");
    });
    const edit = await runWithUnsupportedFilesystemHandler(stale, () =>
      replaceTextInFiles(
        { files: [{ path: "code.py", edits: [{ oldText: "hello", newText: "world" }] }] },
        cwd,
      ),
    );
    assert.match(edit.details.error ?? "", refusal("code\\.py"));
    const move = await applyPatchToFiles(
      "*** Begin Patch\n*** Update File: code.py\n*** Move to: moved.py\n*** End Patch",
      cwd,
    );
    assert.match(move.details.error ?? "", refusal("moved\\.py"));
    assert.equal(stale.mock.callCount(), 1);
    const created = await writeFiles(
      {
        files: [
          { path: "one.py", content: "one\n", mode: "create" },
          { path: "lib/two.py", content: "two\n", mode: "create" },
        ],
      },
      cwd,
    );
    assert.equal(created.details.error, undefined, created.summary);
    assert.deepEqual((await readdir(cwd)).sort(), ["code.py", "lib", "one.py"]);
    assert.equal(await readFile(join(cwd, "code.py"), "utf8"), "print('hello')\n");
  },
);

for (const writer of [
  "builtin",
  "custom",
  "shared-schema",
  "shutdown",
  "owner-first",
  "owner-last",
] as const) {
  const owner = writer === "owner-first" || writer === "owner-last";
  const custom = writer === "custom" || writer === "shared-schema";
  const editor = fileURLToPath(new URL("../extensions/apply-edits.ts", import.meta.url));
  const companion = fileURLToPath(import.meta.resolve("pi-change-working-dir/index.ts"));
  const extensionPaths = owner ? [companion, editor] : [];
  if (writer === "owner-last") {
    extensionPaths.reverse();
  }
  nodeTest(
    `refused publication restores only suppressed registrations: ${writer}`,
    { skip },
    async (t) => {
      const cwd = await fixture(t);

      const settings = SettingsManager.inMemory({});
      const runtime = await ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsStore: new InMemoryModelsStore(),
        modelsPath: null,
        allowModelNetwork: false,
        refreshOnCreate: false,
      });

      let api: ExtensionAPI | undefined;
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir: join(cwd, "agent"),
        settingsManager: settings,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        additionalExtensionPaths: extensionPaths,
        extensionFactories: [
          ...(owner ? [] : [editingExtension]),
          (pi) => {
            api = pi;
          },
        ],
      });
      await loader.reload({ resolveProjectTrust: async () => false });
      assert.deepEqual(loader.getExtensions().errors, []);
      assert.deepEqual(
        loader
          .getExtensions()
          .extensions.filter((extension) => !extension.path.startsWith("<"))
          .map((extension) => extension.resolvedPath),
        extensionPaths,
      );
      const { session } = await createAgentSession({
        cwd,
        agentDir: join(cwd, "agent"),
        resourceLoader: loader,
        modelRuntime: runtime,
        settingsManager: settings,
        sessionManager: SessionManager.inMemory(cwd),
      });
      t.after(async () => {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        session.dispose();
      });
      assert(api);
      const original = session.getToolDefinition("write");
      assert(original);
      assert.equal(
        api.getAllTools().find((tool) => tool.name === "write")?.sourceInfo.source,
        "builtin",
      );
      const initiallyActive = api.getActiveTools();
      await session.bindExtensions({ mode: "print" });
      assert.deepEqual(
        api.getActiveTools(),
        initiallyActive.filter((name) => name !== "edit" && name !== "write"),
      );
      assert.equal(
        api.getAllTools().find((tool) => tool.name === "write")?.sourceInfo.source,
        owner ? "cli" : "builtin",
      );
      assert.equal(
        api
          .getAllTools()
          .find((tool) => tool.name === "write")
          ?.sourceInfo.path.endsWith("/pi-change-working-dir/index.ts"),
        owner,
      );
      if (custom) {
        api.registerTool({
          name: "write",
          label: "Unrelated writer",
          description: "Must not be activated by publication fallback",
          defaultActive: false,
          parameters:
            writer === "shared-schema" ? original.parameters : { type: "object", properties: {} },
          execute: () => assert.fail("The unrelated writer must not execute"),
        });
      }
      api.registerTool({
        name: "unrelated",
        label: "Unrelated tool",
        description: "An unrelated addition must survive fallback",
        parameters: { type: "object", properties: {} },
        execute: () => assert.fail("The unrelated tool must not execute"),
      });
      assert(!api.getActiveTools().includes("write"));
      assert(api.getActiveTools().includes("unrelated"));
      // A manual selection is kept in place, not re-ordered by restoration.
      api.setActiveTools([
        ...api.getActiveTools().filter((name) => name !== "read"),
        ...(custom ? ["edit"] : []),
      ]);
      const beforeRefusal = api.getActiveTools();
      const runner = session.extensionRunner;
      const replace = session.getToolDefinition("replace_text");
      assert(replace);
      const refuse = () =>
        replace.execute(
          "refused",
          { files: [{ path: "code.py", edits: [{ oldText: "hello", newText: "world" }] }] },
          undefined,
          undefined,
          runner.createToolContext("refused", runner.createContext().signal),
        );
      if (writer === "shutdown") {
        await runner.emit({ type: "session_shutdown", reason: "quit" });
      }
      const result = await refuse();
      assert.equal(result.isError, true);
      const details: unknown = result.details;
      assert(typeof details === "object" && details !== null && "error" in details);
      assert.equal(typeof details.error, "string");
      assert.match(String(details.error), refusal("code\\.py"));
      assert.partialDeepStrictEqual(result.details, {
        modifiedFiles: [],
        files: [{ path: join(cwd, "code.py"), status: "failed" }],
      });
      const expectedAfterRefusal =
        writer === "builtin" || owner ? [...beforeRefusal, "edit", "write"] : beforeRefusal;
      assert.deepEqual(api.getActiveTools(), expectedAfterRefusal);
      const nextTurn = await runner.emitBeforeAgentStart(
        { messageType: "user", prompt: "next turn after filesystem fallback" },
        { cwd, selectedTools: api.getActiveTools() },
      );
      assert.deepEqual(api.getActiveTools(), expectedAfterRefusal);
      assert.deepEqual(nextTurn.systemPromptOptions.selectedTools, expectedAfterRefusal);
      api.setActiveTools([...EDITING_TOOL_NAMES, "unrelated"]);
      const manuallySelected = api.getActiveTools();
      assert.equal((await refuse()).isError, true);
      assert.deepEqual(api.getActiveTools(), manuallySelected);
      assert.equal(await readFile(join(cwd, "code.py"), "utf8"), "print('hello')\n");
    },
  );
}

nodeTest(
  "a stale prompt never restores built-in writers that were not active at startup",
  { skip },
  async (t) => {
    const cwd = await fixture(t);
    const settings = SettingsManager.inMemory({});
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    let capturedApi: ExtensionAPI | undefined;
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: join(cwd, "agent"),
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        (pi) => {
          capturedApi = pi;
          editingExtension(pi);
        },
      ],
    });
    await loader.reload({ resolveProjectTrust: async () => false });
    const { session } = await createAgentSession({
      cwd,
      agentDir: join(cwd, "agent"),
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager: settings,
      modelRuntime: runtime,
    });
    t.after(async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    });
    const api = capturedApi;
    assert(api);
    api.setActiveTools(["read", ...EDITING_TOOL_NAMES]);
    const runner = session.extensionRunner;
    const prompt = await runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "prompt snapshot includes inactive built-ins" },
      { cwd, selectedTools: ["read", "edit", "write", ...EDITING_TOOL_NAMES] },
    );
    assert.deepEqual(api.getActiveTools(), ["read", ...EDITING_TOOL_NAMES]);
    assert.deepEqual(prompt.systemPromptOptions.selectedTools, [
      "read",
      "edit",
      "write",
      ...EDITING_TOOL_NAMES,
    ]);
    const replace = session.getToolDefinition("replace_text");
    assert(replace);
    const result = await replace.execute(
      "refused",
      { files: [{ path: "code.py", edits: [{ oldText: "hello", newText: "world" }] }] },
      undefined,
      undefined,
      runner.createToolContext("refused", runner.createContext().signal),
    );
    assert.equal(result.isError, true);
    assert.deepEqual(api.getActiveTools(), ["read", ...EDITING_TOOL_NAMES]);
    // After the refusal, manually enabling a built-in writer must stay active on later turns.
    api.setActiveTools(["read", ...EDITING_TOOL_NAMES, "write"]);
    const nextTurn = await runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "turn after refusal with manually enabled write" },
      { cwd, selectedTools: api.getActiveTools() },
    );
    assert.deepEqual(api.getActiveTools(), ["read", ...EDITING_TOOL_NAMES, "write"]);
    assert.deepEqual(nextTurn.systemPromptOptions.selectedTools, [
      "read",
      ...EDITING_TOOL_NAMES,
      "write",
    ]);
  },
);
nodeTest(
  "Android mv probe reports capability failures but not interruption or cleanup errors",
  { skip: process.platform !== "darwin" && process.platform !== "linux" },
  async (t) => {
    const cwd = await fixture(t);
    const bin = join(cwd, "bin");
    const probeDirectory = join(cwd, "probe");
    await mkdir(bin);
    await mkdir(probeDirectory);
    for (const tool of ["cp", "getfacl", "getfattr"]) {
      await writeFile(join(bin, tool), '#!/bin/sh\nprintf "%s\\n" "GNU coreutils 9.5"\n', {
        mode: 0o755,
      });
    }
    await writeFile(
      join(bin, "mv"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' 'GNU coreutils 9.5'
  exit 0
fi
if [ "$LC_MESSAGES:$LC_CTYPE:$LC_ALL" != "C:C.UTF-8:" ]; then
  printf '%s\\n' "Unexpected mv locale: $LC_MESSAGES:$LC_CTYPE:$LC_ALL" >&2
  exit 2
fi
if [ -n "$PI_TEST_MV_DIAGNOSTIC" ]; then
  printf 'mv: cannot exchange files: %s\\n' "$PI_TEST_MV_DIAGNOSTIC" >&2
  exit 1
fi
case "$PI_TEST_MV_SCENARIO" in
  killed)
    kill -KILL "$$"
    ;;
  working)
    case "$1" in
      --exchange)
        /bin/mv -- "$3" "$3.swap" && /bin/mv -- "$4" "$3" && /bin/mv -- "$3.swap" "$4"
        ;;
      --no-clobber)
        if [ ! -e "$4" ]; then /bin/mv -- "$3" "$4"; fi
        ;;
    esac
    ;;
  *)
    /bin/rm -- "$3"
    ;;
esac
`,
      { mode: 0o755 },
    );
    t.mock.property(process, "platform", "android");
    t.mock.property(process, "env", {
      ...process.env,
      PREFIX: cwd,
      LC_ALL: "C.UTF-8",
      LC_MESSAGES: "fr_FR.UTF-8",
      PI_TEST_MV_DIAGNOSTIC: "",
      PI_TEST_MV_SCENARIO: "",
    });
    const url = new URL("../src/fs/platform.ts?android-failures", import.meta.url);
    const loaded: unknown = await import(url.href);
    assert(isAndroidProbe(loaded));
    const listener = t.mock.fn();
    const verify = () =>
      runWithUnsupportedFilesystemHandler(listener, () =>
        loaded.assertAndroidPublicationSupport(probeDirectory, "publication"),
      );
    for (const diagnostic of [
      "Permission denied",
      "Operation not permitted",
      "No space left on device",
      "Input/output error",
      "Disk quota exceeded",
      "Cannot allocate memory",
      "I/O error",
      "Quota exceeded",
      "Out of memory",
      "Try again",
      "Resource temporarily unavailable",
      "Device or resource busy",
      "Too many open files",
      "Too many open files in system",
      "File table overflow",
      "Read-only file system",
      "Stale file handle",
      "Stale NFS file handle",
    ]) {
      process.env["PI_TEST_MV_DIAGNOSTIC"] = diagnostic;
      await assert.rejects(verify, (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /Atomic replacement.*unavailable.*No changes were written/s);
        assert(error.message.includes(diagnostic));
        return true;
      });
      assert.equal(listener.mock.callCount(), 0);
      assert.deepEqual(await readdir(probeDirectory), []);
    }
    delete process.env["PI_TEST_MV_DIAGNOSTIC"];
    process.env["PI_TEST_MV_SCENARIO"] = "killed";
    await assert.rejects(verify, (error: unknown) => {
      assert(error instanceof Error);
      const cause = error.cause;
      assert(cause instanceof Error && "signal" in cause);
      assert.equal(cause.signal, "SIGKILL");
      return true;
    });
    assert.equal(listener.mock.callCount(), 0);
    assert.deepEqual(await readdir(probeDirectory), []);

    process.env["PI_TEST_MV_SCENARIO"] = "working";
    const originalRm = rm;
    const busy = Object.assign(new Error("probe directory is busy"), { code: "EBUSY" });
    let busyDirectory = "";
    const cleanup = t.mock.method(
      nodeFs.promises,
      "rm",
      async (...[path, options]: Parameters<typeof rm>) => {
        if (typeof path === "string" && dirname(path) === probeDirectory) {
          busyDirectory = path;
          throw busy;
        }
        await originalRm(path, options);
      },
    );
    syncBuiltinESMExports();
    try {
      await assert.rejects(verify, {
        message: /Atomic replacement.*unavailable.*probe directory is busy/u,
        cause: busy,
      });
    } finally {
      cleanup.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(listener.mock.callCount(), 0);
    assert.deepEqual((await readdir(busyDirectory)).sort(), ["left", "right", "target"]);
    await originalRm(busyDirectory, { recursive: true, force: true });

    delete process.env["PI_TEST_MV_SCENARIO"];
    await assert.rejects(
      verify,
      /Atomic replacement.*unavailable.*ENOENT.*left.*No changes were written/s,
    );
    assert.equal(listener.mock.callCount(), 1);
    assert.deepEqual(await readdir(probeDirectory), []);
  },
);

nodeTest(
  "volume probe cleans recovery links and replacements when their first verification lstat fails",
  { skip },
  async (t) => {
    for (const step of ["link", "rename"] as const) {
      await t.test(step, async (subtest) => {
        const cwd = await fixture(subtest);
        const nativeLstat = lstat;
        const nativeRename = rename;
        const probe = await freshVolumeProbe(`cleanup-${step}`);
        let interrupted = false;
        let unreadable: StatArgs[0] | undefined;
        const failure = Object.assign(new Error("probe verification interrupted"), { code: "EIO" });
        subtest.mock.method(nodeFs.promises, "link", async (...[source, target]: LinkArgs) => {
          await nativeLink(source, target);
          if (step === "link") {
            unreadable = target;
          }
        });
        subtest.mock.method(nodeFs.promises, "rename", async (...[source, target]: RenameArgs) => {
          await nativeRename(source, target);
          if (step === "rename" && typeof target === "string" && dirname(target) === cwd) {
            unreadable = target;
          }
        });
        subtest.mock.method(nodeFs.promises, "lstat", async (...[path, options]: StatArgs) => {
          if (!interrupted && path === unreadable) {
            interrupted = true;
            throw failure;
          }
          return nativeLstat(path, options);
        });
        await withFsMocks(subtest, async () => {
          await assert.rejects(
            probe(cwd, "publication", false),
            /Could not check the filesystem.*probe verification interrupted/u,
          );
          assert.deepEqual(await readdir(cwd), ["code.py"]);
          await probe(cwd, "publication", true);
          assert.deepEqual(await readdir(cwd), ["code.py"]);
        });
      });
    }
  },
);

nodeTest(
  "create preflight rejects incoherent rename identity and link counts on no-link filesystems",
  { skip },
  async (t) => {
    for (const mutation of [
      "identity",
      "link count",
      "original nlink",
      "replacement nlink",
    ] as const) {
      await t.test(mutation, async (subtest) => {
        const cwd = await fixture(subtest);
        const nativeLstat = lstat;
        const nativeRename = rename;
        const probe = await freshVolumeProbe(`bad-rename-${mutation}`);
        let published: string | undefined;
        let creationChecks = 0;
        subtest.mock.method(nodeFs.promises, "rename", async (...[source, target]: RenameArgs) => {
          if (typeof target === "string" && dirname(target) === cwd) {
            published = target;
            if (mutation === "identity") {
              await copyFile(source, target);
              await unlink(source);
              return;
            }
          }
          await nativeRename(source, target);
        });
        subtest.mock.method(nodeFs.promises, "lstat", async (...[path, options]: StatArgs) => {
          const info = await nativeLstat(path, options);
          if (
            typeof path === "string" &&
            dirname(path) === cwd &&
            path.includes(".tmp") &&
            published === undefined
          ) {
            creationChecks++;
            if (
              (mutation === "original nlink" && creationChecks === 1) ||
              (mutation === "replacement nlink" && creationChecks === 2)
            ) {
              Object.assign(info, { nlink: 2n });
            }
          }
          if (mutation === "link count" && path === published) {
            published = undefined;
            Object.assign(info, { nlink: 2n });
          }
          return info;
        });
        const listener = subtest.mock.fn();
        await withFsMocks(subtest, async () => {
          await assert.rejects(
            runWithUnsupportedFilesystemHandler(listener, () => probe(cwd, "create target", false)),
            /does not keep file identity and link counts consistent across a rename/,
          );
        });
        assert.equal(listener.mock.callCount(), 1);
        assert.deepEqual(await readdir(cwd), ["code.py"]);
        assert.equal(await readFile(join(cwd, "code.py"), "utf8"), "print('hello')\n");
      });
    }
  },
);

nodeTest(
  "volume cache key failures keep context and notify on capability errors",
  { skip },
  async (t) => {
    const cwd = await fixture(t);
    const nativeStat = stat;
    const probe = await freshVolumeProbe("cache-key");
    const listener = t.mock.fn();
    const failure = Object.assign(new Error("mount stat unsupported"), { code: "ENOSYS" });
    t.mock.method(nodeFs.promises, "stat", async (...[path, options]: StatArgs) => {
      if (path === cwd) {
        throw failure;
      }
      return nativeStat(path, options);
    });
    await withFsMocks(t, async () => {
      await assert.rejects(
        runWithUnsupportedFilesystemHandler(listener, () => probe(cwd, "publication", false)),
        {
          message:
            `Could not check the filesystem at ${cwd} before publishing publication: ` +
            "mount stat unsupported. No changes were written.",
          cause: failure,
        },
      );
    });
    assert.equal(listener.mock.callCount(), 1);
    assert.deepEqual(await readdir(cwd), ["code.py"]);
  },
);

nodeTest(
  "a shared failed volume probe reports and notifies each caller in its own context",
  { skip },
  async (t) => {
    const first = await fixture(t);
    const second = await fixture(t);
    const probe = await freshVolumeProbe("coalesced-failure");
    const secondKeyRead = Promise.withResolvers<undefined>();
    const continueProbe = Promise.withResolvers<undefined>();
    const nativeOpen = nodeFs.promises.open;
    const nativeStat = nodeFs.promises.stat;
    const failure = Object.assign(new Error("mount refused private entry"), { code: "ENOSYS" });
    let opens = 0;
    t.mock.method(nodeFs.promises, "open", async (...args: Parameters<typeof nativeOpen>) => {
      if (args[1] === "wx") {
        opens++;
        await continueProbe.promise;
        throw failure;
      }
      return nativeOpen(...args);
    });
    t.mock.method(nodeFs.promises, "stat", async (...args: Parameters<typeof nativeStat>) => {
      const stats = await nativeStat(...args);
      if (args[0] === second) {
        secondKeyRead.resolve(undefined);
      }
      return stats;
    });
    const listeners = [t.mock.fn(), t.mock.fn()];
    await withFsMocks(t, async () => {
      const checks = [first, second].map((path, index) => {
        const listener = listeners[index];
        assert(listener);
        return assert.rejects(
          runWithUnsupportedFilesystemHandler(listener, () =>
            probe(path, `target ${index}`, false),
          ),
          {
            message: `Could not check the filesystem at ${path} before publishing target ${index}: ${failure.message}. No changes were written.`,
          },
        );
      });
      await secondKeyRead.promise;
      await setImmediate();
      continueProbe.resolve(undefined);
      const results = await Promise.allSettled(checks);
      assert.deepEqual(results, [
        { status: "fulfilled", value: undefined },
        { status: "fulfilled", value: undefined },
      ]);
    });
    assert.equal(opens, 1);
    assert.deepEqual(
      listeners.map((listener) => listener.mock.callCount()),
      [1, 1],
    );
    assert.deepEqual(await readdir(first), ["code.py"]);
    assert.deepEqual(await readdir(second), ["code.py"]);
  },
);

nodeTest("pre-aborted command execution never starts a child", async (t) => {
  const cwd = await fixture(t);
  const marker = join(cwd, "marker");
  const cause = new Error("already stopped");
  await assert.rejects(
    execText(
      process.execPath,
      ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`],
      AbortSignal.abort(cause),
    ),
    {
      name: "AbortError",
      code: "ABORT_ERR",
      cause,
    },
  );
  await assert.rejects(lstat(marker), /ENOENT/);
  await assert.rejects(execText("", [], AbortSignal.abort(cause)), {
    name: "AbortError",
    code: "ABORT_ERR",
    cause,
  });
});

nodeTest(
  "Android native metadata rejects cancellation and xattr errors before pathname I/O",
  async () => {
    for (const cancel of [true, false]) {
      const controller = new AbortController();
      const addon: LinuxAddon = {
        sourceDigest: "",
        listXattrs: () => Promise.resolve(Buffer.alloc(0)),
        getXattr: (_path, name) => {
          if (name === "security.selinux") {
            if (cancel) {
              controller.abort();
            }
            return Promise.resolve(constants.errno.EIO);
          }
          return Promise.resolve(constants.errno.EOPNOTSUPP);
        },
        exchange: () => Promise.resolve(0),
        noReplace: () => Promise.resolve(0),
      };
      await assert.rejects(
        androidMetadata(addon, "/not-a-real-metadata-file", controller.signal),
        cancel ? /Operation aborted before file content was committed/ : { code: "EIO" },
      );
    }
  },
);

nodeTest(
  "Termux utility metadata preserves sticky flags and parses empty xattr names intact",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const cwd = await fixture(t);
    const getfacl = join(cwd, "getfacl");
    const getfattr = join(cwd, "getfattr");
    const path = join(cwd, "code.py");
    await writeFile(
      getfacl,
      `#!/bin/sh
case "$*" in *--omit-header*) ;; *) printf '%s\\n' '# file: path' '# owner: someone' '# group: group' '# flags: --t' ;; esac
printf '%s\\n' user::rw- group::r-- other::r--
`,
      { mode: 0o755 },
    );
    await writeFile(getfattr, "#!/bin/sh\nprintf '%s\\n' security.selinux\n", { mode: 0o755 });
    const support = {
      supported: true,
      strategy: "exchange",
      copy: "cp",
      cp: "/unused",
      mv: "/unused",
      metadata: { getfacl, getfattr },
    } as const;
    assert.equal(
      await readPreservableAndroidMetadata(path, support),
      "security.selinux\n# flags: --t\ngroup::r--\nother::r--\nuser::rw-",
    );
    await writeFile(getfattr, "#!/bin/sh\nprintf '%s\\n' user.foreign\n");
    await assert.rejects(
      readPreservableAndroidMetadata(path, support),
      /extended attribute user\.foreign$/,
    );
  },
);

function isAndroidPlatform(value: unknown): value is {
  readonly replacementSupportInfo: typeof replacementSupportInfo;
  readonly movePreparedFileNoReplace: typeof movePreparedFileNoReplace;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "replacementSupportInfo" in value &&
    typeof value.replacementSupportInfo === "function" &&
    "movePreparedFileNoReplace" in value &&
    typeof value.movePreparedFileNoReplace === "function"
  );
}

nodeTest(
  "Android tool discovery does not probe the current directory through empty PATH entries",
  async (t) => {
    const accessed: string[] = [];
    t.mock.property(process, "platform", "android");
    t.mock.property(process, "env", { ...process.env, PATH: ":", PREFIX: undefined });
    const originalAccess = nodeFs.promises.access;
    t.mock.method(nodeFs.promises, "access", (path: Parameters<typeof originalAccess>[0]) => {
      accessed.push(String(path));
      return originalAccess("/nonexistent-pi-command");
    });
    await withFsMocks(t, async () => {
      const loaded: unknown = await import(
        new URL("../src/fs/platform.ts?empty-path", import.meta.url).href
      );
      assert(isAndroidPlatform(loaded));
      assert.equal((await loaded.replacementSupportInfo()).supported, false);
      assert.deepEqual(
        accessed.sort(),
        [join(dirname(process.execPath), "cp"), join(dirname(process.execPath), "mv")].sort(),
      );
    });
  },
);

nodeTest(
  "Android no-clobber move retains a non-collision command failure even with a destination",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const cwd = await fixture(t);
    const bin = join(cwd, "bin");
    await mkdir(bin);
    for (const tool of ["cp", "mv", "getfacl", "getfattr"]) {
      await writeFile(
        join(bin, tool),
        `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'GNU coreutils 9.5'; exit 0; fi
echo "mv: Permission denied" >&2
exit 1
`,
        { mode: 0o755 },
      );
    }
    t.mock.property(process, "platform", "android");
    t.mock.property(process, "env", { ...process.env, PREFIX: cwd });
    const loaded: unknown = await import(
      new URL("../src/fs/platform.ts?move-command-error", import.meta.url).href
    );
    assert(isAndroidPlatform(loaded));
    const source = join(cwd, "code.py");
    const target = join(cwd, "occupied");
    await writeFile(target, "neighbor");
    const outcome = await loaded.movePreparedFileNoReplace(
      source,
      target,
      await lstat(source, { bigint: true }),
    );
    assert(outcome.kind === "not-published");
    assert.match(outcome.cause?.message ?? "", /Permission denied/);
    assert.equal(await readFile(source, "utf8"), "print('hello')\n");
    assert.equal(await readFile(target, "utf8"), "neighbor");
  },
);
nodeTest(
  "volume probe rejects distinct created files that report one inode",
  { skip },
  async (t) => {
    const cwd = await fixture(t);
    const probe = await freshVolumeProbe("aliased-created-inodes");
    const nativeOpen = nodeFs.promises.open;
    const nativeLstat = lstat;
    let sharedInode: bigint | undefined;
    const alias = <Stats extends { ino: number | bigint }>(stats: Stats): Stats => {
      if (typeof stats.ino === "bigint") {
        sharedInode ??= stats.ino;
        Object.assign(stats, { ino: sharedInode });
      }
      return stats;
    };
    t.mock.method(nodeFs.promises, "open", async (...args: Parameters<typeof nativeOpen>) => {
      const handle = await nativeOpen(...args);
      if (args[1] === "wx") {
        const handleStat = handle.stat.bind(handle);
        t.mock.method(handle, "stat", async (...statArgs: Parameters<typeof handleStat>) => {
          const stats = await handleStat(...statArgs);
          return stats === undefined ? stats : alias(stats);
        });
      }
      return handle;
    });
    t.mock.method(nodeFs.promises, "lstat", async (...args: StatArgs) => {
      const stats = await nativeLstat(...args);
      const [path] = args;
      return typeof path === "string" &&
        path.startsWith(`${cwd}/`) &&
        path !== join(cwd, "code.py") &&
        stats.isFile()
        ? alias(stats)
        : stats;
    });
    const listener = t.mock.fn();
    await withFsMocks(t, async () => {
      await assert.rejects(
        runWithUnsupportedFilesystemHandler(listener, () => probe(cwd, "create target", false)),
        /does not keep file identity and link counts consistent across a rename/,
      );
    });
    assert.equal(listener.mock.callCount(), 1);
    assert.deepEqual(await readdir(cwd), ["code.py"]);
    assert.equal(await readFile(join(cwd, "code.py"), "utf8"), "print('hello')\n");
  },
);

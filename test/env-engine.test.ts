import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { FileError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { parseSync, Visitor } from "oxc-parser";
import type { EditingExecution, FileStatus } from "../src/editing/contracts.ts";
import {
  applyPatchInEnv,
  createDefaultEnvContext,
  replaceTextInEnv,
  runEnvToolExecution,
  withEnvMutationQueue,
  writeFilesInEnv,
  type EnvExecutionEnv,
  type HostFileMutationQueues,
} from "../src/env/index.ts";
import {
  MAX_ENV_FILE_BYTES,
  bytesEqual,
  flushDirectories,
  isDefinitePreWriteError,
  readRegularFileBytes,
} from "../src/env/fs-io.ts";
import {
  MAX_CHILD_CASE_PROBES,
  assertEnvFileAddress,
  decodeRawFileUrlPath,
  envBaseName,
  envDisplayPath,
  envParentDir,
  extractEnvTraversalPrefixes,
  normalizeEnvComparisonKey,
  resolveCanonicalEnvPath,
} from "../src/env/paths.ts";
import {
  encodeBoundedOutput,
  formatIndexedNoWriteError,
  toReceiptPlan,
  type EnvPlannedMutation,
} from "../src/env/planning.ts";
import { withEnvRefreshedLocks } from "../src/env/queue.ts";
import { displayRelativePath, resolvePatchPath } from "../src/patch/parser.ts";

const before = "header\nold\nfooter\n";
const after = "header\nnew\nfooter\n";
const edit = (path: string, oldText = "old") => ({ path, edits: [{ oldText, newText: "new" }] });
const patch = (body: string) => `*** Begin Patch\n${body}\n*** End Patch`;
const move = patch("*** Update File: src\n*** Move to: dst\n@@\n-old\n+new");

async function setup(t: nodeTest.TestContext) {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "apply-edits-env-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const local = new NodeExecutionEnv({ cwd });
  const calls: { method: string; args: unknown[] }[] = [];
  const env = new Proxy(local, {
    get(target, key): unknown {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]): unknown => {
        calls.push({ method: String(key), args });
        return Reflect.apply(value, target, args);
      };
    },
  });
  const publications = () =>
    calls
      .filter(({ method }) =>
        ["writeFile", "createDir", "remove", "renameFile", "flushFile", "flushDir"].includes(
          method,
        ),
      )
      .map(({ method, args }) => [method, args[0]]);
  return { cwd, env, local, calls, publications };
}

function receipt(
  { details, summary }: EditingExecution,
  statuses: FileStatus[],
  modified: string[],
  error?: RegExp,
) {
  assert.deepEqual(
    details.files.map((file) => file.status),
    statuses,
    summary,
  );
  assert.deepEqual(details.modifiedFiles, modified, summary);
  assert.equal(
    error === undefined ? details.error === undefined : error.test(details.error ?? ""),
    true,
    summary,
  );
}

nodeTest(
  "node:local operations use the supplied environment for reads, publication, and sync",
  async (t) => {
    const { env, cwd, calls, publications } = await setup(t);
    assert.equal(env.id, "node:local");
    const path = join(cwd, "a");
    const dst = join(cwd, "b");
    const written = [
      ["writeFile", path],
      ["flushFile", path],
      ["flushDir", cwd],
    ];
    function check(expected: string[][], reads: boolean) {
      assert(calls.some((call) => call.method === "absolutePath"));
      assert(calls.some((call) => call.method === "fileInfo" && call.args[0] === expected[0]?.[1]));
      const opens = calls.filter((call) => call.method === "openBinaryReader");
      assert.equal(opens.length > 0, reads);
      assert.deepEqual(
        opens.map(({ args }) => args.slice(0, 2)),
        opens.map(() => [path, { noFollow: true }]),
      );
      assert.deepEqual(publications(), expected);
      calls.length = 0;
    }
    receipt(
      await writeFilesInEnv(env, { files: [{ path: "a", content: before, mode: "create" }] }),
      ["applied"],
      [path],
    );
    check(written, false);
    assert.equal(await readFile(path, "utf8"), before);
    receipt(await replaceTextInEnv(env, { files: [edit("a")] }), ["applied"], [path]);
    check(written, true);
    assert.equal(await readFile(path, "utf8"), after);
    receipt(
      await applyPatchInEnv(env, patch("*** Update File: a\n@@\n-new\n+old")),
      ["applied"],
      [path],
    );
    check(written, true);
    assert.equal(await readFile(path, "utf8"), before);
    receipt(
      await applyPatchInEnv(env, patch("*** Update File: a\n*** Move to: b")),
      ["applied"],
      [path, dst],
    );
    assert.equal(calls.find((call) => call.method === "renameFile")?.args[1], dst);
    check(
      [
        ["renameFile", path],
        ["flushDir", cwd],
      ],
      false,
    );
    await assert.rejects(lstat(path), { code: "ENOENT" });
    assert.equal(await readFile(dst, "utf8"), before);
    receipt(await applyPatchInEnv(env, patch("*** Delete File: b")), ["applied"], [dst]);
    check(
      [
        ["remove", dst],
        ["flushDir", cwd],
      ],
      false,
    );
    await assert.rejects(lstat(dst), { code: "ENOENT" });
    receipt(
      await applyPatchInEnv(env, patch("*** Add File: a\n+header\n+old\n+footer")),
      ["applied"],
      [path],
    );
    check(written, false);
    assert.equal(await readFile(path, "utf8"), before);
    receipt(
      await writeFilesInEnv(env, { files: [{ path, content: after, mode: "replace" }] }),
      ["applied"],
      [path],
    );
    check(written, true);
    assert.equal(await readFile(path, "utf8"), after);
  },
);

nodeTest("targeted edits and whole-file replacements retain executable mode", async (t) => {
  const { env, cwd } = await setup(t);
  const path = join(cwd, "script");
  const script = (word: string) => `#!/bin/sh\necho ${word}\nexit 0\n`;
  await writeFile(path, script("old"));
  await chmod(path, 0o755);
  receipt(await replaceTextInEnv(env, { files: [edit(path)] }), ["applied"], [path]);
  assert.equal((await stat(path)).mode & 0o777, 0o755);
  assert.equal(await readFile(path, "utf8"), script("new"));
  receipt(
    await writeFilesInEnv(env, {
      files: [{ path, mode: "replace", content: script("rewritten") }],
    }),
    ["applied"],
    [path],
  );
  assert.equal((await stat(path)).mode & 0o777, 0o755);
  assert.equal(await readFile(path, "utf8"), script("rewritten"));
});

// Official 1.12.0 lacks mode. Supply the same remote metadata on entry and reader snapshots.
async function setupMode(t: nodeTest.TestContext, mode?: number) {
  const fixture = await setup(t);
  const { local, cwd } = fixture;
  const src = join(cwd, "src");
  await writeFile(src, before);
  const metadata = { mode };
  const info = local.fileInfo.bind(local);
  function withMode(result: Awaited<ReturnType<typeof info>>) {
    if (!result.ok || result.value.path !== src) {
      return result;
    }
    const { path, name, kind, size, mtimeMs } = result.value;
    const value = { path, name, kind, size, mtimeMs };
    return {
      ...result,
      value: metadata.mode === undefined ? value : { ...value, mode: metadata.mode },
    };
  }
  local.fileInfo = async (...args) => withMode(await info(...args));
  const open = local.openBinaryReader.bind(local);
  local.openBinaryReader = async (...args) => {
    const opened = await open(...args);
    if (opened.ok) {
      const readerInfo = opened.value.info.bind(opened.value);
      opened.value.info = async (context) => withMode(await readerInfo(context));
    }
    return opened;
  };
  return { ...fixture, src, metadata };
}

for (const mode of [0o4755, 0o2755, 0o6755]) {
  nodeTest(`mode 0o${mode.toString(8)} blocks the entire replacement batch`, async (t) => {
    const { env, cwd, src, publications } = await setupMode(t, mode);
    const peer = join(cwd, "peer");
    await writeFile(peer, before);
    function refused(result: EditingExecution) {
      receipt(result, ["unattempted", "failed"], [], /setuid or setgid/);
      assert.equal(
        result.details.error,
        "files[1]: Refusing to replace setuid or setgid file src. No changes were written.",
      );
    }
    for (const match of ["old", "missing"]) {
      refused(await replaceTextInEnv(env, { files: [edit(peer), edit(src, match)] }));
    }
    refused(
      await writeFilesInEnv(env, {
        files: [peer, src].map((path) => ({ path, mode: "replace", content: after })),
      }),
    );
    for (const change of [
      "@@\n-old\n+new",
      "@@\n-missing\n+new",
      "*** Move to: dst\n@@\n-old\n+new",
      "*** Move to: dst\n@@\n-old\n+old",
      "*** Move to: dst\n@@\n-missing\n+new",
    ]) {
      refused(
        await applyPatchInEnv(
          env,
          patch(`*** Update File: peer\n@@\n-old\n+new\n*** Update File: src\n${change}`),
        ),
      );
    }
    assert.deepEqual(publications(), []);
    assert.equal(await readFile(peer, "utf8"), before);
    assert.equal(await readFile(src, "utf8"), before);
    await assert.rejects(lstat(join(cwd, "dst")), { code: "ENOENT" });
  });
}

nodeTest(
  "set-ID files allow previews, byte-identical updates, pure moves, and deletes",
  async (t) => {
    const { env, cwd, src, publications } = await setupMode(t, 0o6755);
    const dst = join(cwd, "dst");
    receipt(
      await replaceTextInEnv(env, { preview: true, files: [edit(src)] }),
      ["unattempted"],
      [],
    );
    receipt(
      await writeFilesInEnv(env, {
        preview: true,
        files: [{ path: src, mode: "replace", content: after }],
      }),
      ["unattempted"],
      [],
    );
    receipt(await applyPatchInEnv(env, move, true), ["unattempted"], []);
    receipt(
      await applyPatchInEnv(env, patch("*** Update File: src\n@@\n-old\n+new"), true),
      ["unattempted"],
      [],
    );
    receipt(
      await writeFilesInEnv(env, { files: [{ path: src, mode: "replace", content: before }] }),
      ["unchanged"],
      [],
    );
    receipt(
      await applyPatchInEnv(env, patch("*** Update File: src\n@@\n-old\n+old")),
      ["unchanged"],
      [],
    );
    assert.deepEqual(publications(), []);
    assert.equal(await readFile(src, "utf8"), before);
    receipt(
      await applyPatchInEnv(env, patch("*** Update File: src\n*** Move to: dst")),
      ["applied"],
      [src, dst],
    );
    assert.equal(await readFile(dst, "utf8"), before);
    await assert.rejects(lstat(src), { code: "ENOENT" });
    await writeFile(src, before);
    receipt(await applyPatchInEnv(env, patch("*** Delete File: src")), ["applied"], [src]);
    await assert.rejects(lstat(src), { code: "ENOENT" });
  },
);

for (const mode of [0o1755, 0o444]) {
  nodeTest(`mode 0o${mode.toString(8)} leaves write permission to the host`, async (t) => {
    const { env, src } = await setupMode(t, mode);
    receipt(await replaceTextInEnv(env, { files: [edit(src)] }), ["applied"], [src]);
    assert.equal(await readFile(src, "utf8"), after);
  });
}

nodeTest("a remote chmod during a binary read invalidates the snapshot", async (t) => {
  const { env, local, src, metadata, publications } = await setupMode(t, 0o644);
  const open = local.openBinaryReader.bind(local);
  local.openBinaryReader = async (...args) => {
    const opened = await open(...args);
    if (opened.ok) {
      const read = opened.value.read.bind(opened.value);
      opened.value.read = (...params) => {
        metadata.mode = 0o600;
        return read(...params);
      };
    }
    return opened;
  };
  receipt(
    await replaceTextInEnv(env, { files: [edit(src)] }),
    ["failed"],
    [],
    /changed while it was being read: src\. Re-read and retry/,
  );
  assert.deepEqual(publications(), []);
  assert.equal(await readFile(src, "utf8"), before);
});

for (const [operation, body] of [
  ["edit", "*** Update File: src\n@@\n-old\n+new"],
  ["move", "*** Update File: src\n*** Move to: dst"],
  ["delete", "*** Delete File: src"],
] as const) {
  nodeTest(`a remote chmod after planning stops ${operation} before publication`, async (t) => {
    const { env, src, cwd, metadata, publications } = await setupMode(t, 0o644);
    const result = await applyPatchInEnv(env, patch(body), false, {
      onProgress(summary) {
        if (summary.startsWith("Publishing")) {
          metadata.mode = 0o600;
        }
      },
    });
    receipt(result, ["failed"], [], new RegExp(`changed on disk during ${operation}`));
    assert.deepEqual(publications(), []);
    assert.equal(await readFile(src, "utf8"), before);
    await assert.rejects(lstat(join(cwd, "dst")), { code: "ENOENT" });
  });
}

for (const phase of ["flush", "failed rename"]) {
  for (const mode of [0o644, 0o4755]) {
    nodeTest(`edited moves refuse mode 0o${mode.toString(8)} after ${phase}`, async (t) => {
      const { env, local, src, cwd, metadata, publications } = await setupMode(t, 0o600);
      const flush = local.flushFile.bind(local);
      if (phase === "flush") {
        local.flushFile = async (...args) => {
          const result = await flush(...args);
          metadata.mode = mode;
          return result;
        };
      } else {
        local.renameFile = async () => {
          metadata.mode = mode;
          return { ok: false, error: new FileError("permission_denied", "rename refused") };
        };
      }
      const result = await applyPatchInEnv(env, move);
      receipt(result, ["uncertain"], [], mode === 0o4755 ? /setuid or setgid/ : /mode changed/i);
      assert.doesNotMatch(result.summary, /No changes were written/);
      assert.deepEqual(publications(), [
        ["writeFile", src],
        ["flushFile", src],
        ...(phase === "flush" ? [] : [["renameFile", src]]),
      ]);
      assert.equal(await readFile(src, "utf8"), after);
      await assert.rejects(lstat(join(cwd, "dst")), { code: "ENOENT" });
    });
  }
}

nodeTest("official environments without mode or os can replace a file", async (t) => {
  const { env, local, src } = await setupMode(t);
  Reflect.deleteProperty(local, "os");
  const official: EnvExecutionEnv = env;
  const info = await official.fileInfo(src, createDefaultEnvContext());
  assert(info.ok);
  assert.equal(info.value.mode, undefined);
  assert.equal(official.os, undefined);
  receipt(await replaceTextInEnv(official, { files: [edit(src)] }), ["applied"], [src]);
  assert.equal(await readFile(src, "utf8"), after);
});

nodeTest("the environment OS controls lock keys and relative display paths", async (t) => {
  const { env, local } = await setup(t);
  local.fileInfo = async (path) => ({
    ok: true,
    value: { path, name: "File", kind: "file", size: 0, mtimeMs: 0 },
  });
  local.canonicalPath = async (path) => ({ ok: true, value: path });
  const context = createDefaultEnvContext();
  const drivePath = "C:\\Dir\\File";
  Reflect.deleteProperty(local, "os");
  const inferred = await resolveCanonicalEnvPath(env, drivePath, context, new Map());
  assert.equal(inferred.windows, true);
  assert.equal(inferred.targetKey, "c:\\dir\\file");
  const unc = "//server/share";
  assert.equal(resolvePatchPath("note", unc), "//server/share/note");
  assert.equal((await resolveCanonicalEnvPath(env, unc, context, new Map())).windows, false);
  Object.assign(local, { os: "linux" });
  const posix = await resolveCanonicalEnvPath(env, drivePath, context, new Map());
  assert.equal(posix.windows, false);
  assert.equal(posix.targetKey, drivePath);
  Object.assign(local, { os: "win32" });
  const share = await resolveCanonicalEnvPath(env, unc, context, new Map());
  assert.equal(share.windows, true);
  assert.equal(envBaseName(unc, share.windows), "");
  assert.equal(envParentDir(unc, share.windows), "//server/share/");
  const { windows, targetKey } = await resolveCanonicalEnvPath(
    env,
    "/Dir/File",
    context,
    new Map(),
  );
  assert.equal(windows, true);
  assert.equal(targetKey, "\\dir\\file");
  assert.equal(envDisplayPath("/Dir\\", "/Dir", windows), ".");
  assert.equal(envDisplayPath("/Dir\\File", "/Dir", windows), "File");
  assert.equal(envDisplayPath("/Dir/File", "/Dir", windows), "File");
  assert.equal(envDisplayPath("C:/Dir/File", "C:/Dir/", windows), "File");
  assert.equal(envDisplayPath("C:/Dir/Sub\\File", "C:\\Dir", windows), "Sub\\File");
  assert.equal(envDisplayPath("C:/Dir\\", "C:/Dir", posix.windows), "C:/Dir\\");
  assert.equal(envDisplayPath("C:/Dir\\File", "C:/Dir", posix.windows), "C:/Dir\\File");
  assert.equal(envDisplayPath("C:/Dir/File", "C:/Dir", posix.windows), "File");
});

nodeTest("Windows display paths preserve literal home names, case, and UNC roots", () => {
  for (const display of [displayRelativePath, envDisplayPath]) {
    assert.equal(display("C:\\Work\\File", "c:\\work"), "File");
    assert.equal(display("C:\\Work\\~\\note", "c:\\work"), ".\\~\\note");
    assert.equal(display("C:/Work/~/note", "c:\\work"), "./~/note");
    assert.equal(display("//SERVER/Share/File", "//server/share", true), "File");
  }
  assert.equal(envDisplayPath("C:\\Work", "c:/work/"), ".");
  assert.equal(envParentDir("//server/share/file", true), "//server/share/");
  assert.equal(envParentDir("//server/share/", true), "//server/share/");
  assert.equal(envBaseName("//server/share/file", true), "file");
});

nodeTest(
  "Windows move receipts match planning and error paths under a POSIX-style cwd",
  async (t) => {
    const { env, local, publications } = await setup(t);
    Object.assign(local, { os: "win32", cwd: "/Dir" });
    const input = patch("*** Update File: /Dir\\File\n*** Move to: /Dir\\Renamed");
    let occupied = false;
    local.absolutePath = async (path) => ({ ok: true, value: path });
    local.joinPath = async (parts) => ({ ok: true, value: parts.join("\\") });
    local.canonicalPath = async (path) => ({ ok: true, value: path });
    local.fileInfo = async (path) => {
      if (path === "/Dir\\Renamed" && !occupied) {
        return { ok: false, error: new FileError("not_found", "missing") };
      }
      return {
        ok: true,
        value: {
          path,
          name: path,
          kind: path === "/Dir" ? "directory" : "file",
          size: 0,
          mtimeMs: 0,
        },
      };
    };
    const progress: string[] = [];
    const preview = await applyPatchInEnv(env, input, true, {
      onProgress: (summary) => progress.push(summary),
    });
    receipt(preview, ["unattempted"], []);
    assert.match(progress.join("\n"), /1\/1: File\./);
    assert.match(preview.summary, /File → Renamed/);
    occupied = true;
    const failed = await applyPatchInEnv(env, input);
    receipt(failed, ["failed"], [], /destination already exists: Renamed\./);
    assert.deepEqual(publications(), []);
    occupied = false;
    local.renameFile = async () => {
      occupied = true;
      return { ok: true, value: undefined };
    };
    local.flushDir = async () => ({ ok: true, value: undefined });
    const applied = await applyPatchInEnv(env, input);
    receipt(applied, ["applied"], ["/Dir\\File", "/Dir\\Renamed"]);
    for (const result of [preview, failed, applied]) {
      assert.equal(result.details.files[0]?.path, "/Dir\\File");
      assert.equal(result.details.files[0].moveTo, "/Dir\\Renamed");
    }
    assert.equal(occupied, true);
    assert.match(applied.summary, /File → Renamed/);
  },
);

nodeTest("a drive target identifies Windows throughout an OS-less batch", async (t) => {
  const { env, local, publications } = await setup(t);
  Reflect.deleteProperty(local, "os");
  local.cwd = "/Dir";
  local.absolutePath = async (path) => ({ ok: true, value: path });
  local.canonicalPath = async (path) => ({ ok: true, value: path });
  local.fileInfo = async (path) => {
    if (path === "/dir\\Missing") {
      return { ok: false, error: new FileError("not_found", "missing") };
    }
    return {
      ok: true,
      value: {
        path,
        name: path,
        kind: ["/dir", "/", "C:\\"].includes(path) ? "directory" : "file",
        size: 0,
        mtimeMs: 0,
      },
    };
  };
  const progress: string[] = [];
  const deletes = "*** Delete File: /dir\\~\\note\n*** Delete File: C:\\Other";
  const preview = await applyPatchInEnv(env, patch(deletes), true, {
    onProgress: (summary) => progress.push(summary),
  });
  receipt(preview, ["unattempted", "unattempted"], []);
  assert.match(preview.summary, /: \.\\~\\note, C:\\Other/);
  assert.match(progress.join("\n"), /1\/2: \.\\~\\note\./);
  assert.equal(preview.details.files[0]?.path, "/dir\\~\\note");
  local.remove = async () => ({ ok: false, error: new FileError("permission_denied", "denied") });
  const failed = await applyPatchInEnv(env, patch(`*** Delete File: /dir\\Missing\n${deletes}`));
  receipt(failed, ["failed", "failed", "unattempted"], [], /denied/);
  assert.match(failed.summary, /Failed or uncertain: Missing, \.\\~\\note\n/);
  assert.match(
    failed.summary,
    /Earlier planning failures \(not attempted\):\n\nfiles\[0\]: File does not exist: Missing\./,
  );
  assert.deepEqual(publications(), [["remove", "/dir\\~\\note"]]);
});

nodeTest(
  "OS-less Windows partial failures display applied corrections relative to cwd",
  async (t) => {
    const { env, local, cwd } = await setup(t);
    const path = join(cwd, "src");
    await writeFile(path, before);
    Reflect.deleteProperty(local, "os");
    local.cwd = cwd.toUpperCase();
    local.absolutePath = async (target) => ({ ok: true, value: target });
    const info = local.fileInfo.bind(local);
    const canonical = local.canonicalPath.bind(local);
    local.fileInfo = async (target, context) =>
      target === "C:\\missing"
        ? { ok: false, error: new FileError("not_found", "missing") }
        : info(target === "C:\\" ? cwd : target, context);
    local.canonicalPath = async (target, context) =>
      target === "C:\\" ? { ok: true, value: target } : canonical(target, context);
    const result = await replaceTextInEnv(env, {
      files: [edit(path, "old   "), edit("C:\\missing")],
    });
    receipt(
      result,
      ["applied", "failed"],
      [path],
      /Applied corrections: src: edits\[0\] used normalized/,
    );
    assert.equal(await readFile(path, "utf8"), after);
  },
);

async function refuseNonFile(env: EnvExecutionEnv, reason: RegExp) {
  receipt(await replaceTextInEnv(env, { files: [edit("src")] }), ["failed"], [], reason);
  receipt(
    await writeFilesInEnv(env, { files: [{ path: "src", mode: "replace", content: after }] }),
    ["failed"],
    [],
    reason,
  );
  receipt(
    await writeFilesInEnv(env, { files: [{ path: "src", mode: "create", content: after }] }),
    ["failed"],
    [],
    reason,
  );
  receipt(await applyPatchInEnv(env, move), ["failed"], [], reason);
  receipt(
    await applyPatchInEnv(env, patch("*** Update File: src\n*** Move to: dst")),
    ["failed"],
    [],
    reason,
  );
  await assert.rejects(lstat(join(env.cwd, "dst")), { code: "ENOENT" });
}

nodeTest("a final symlink is never opened for editing or moved as its referent", async (t) => {
  const { env, cwd, calls, publications } = await setup(t);
  const target = join(cwd, "target");
  await writeFile(target, before);
  await symlink("target", join(cwd, "src"));
  await refuseNonFile(env, /symbolic link/i);
  assert.deepEqual(publications(), []);
  assert.equal(
    calls.some((call) => call.method === "openBinaryReader"),
    false,
  );
  assert.equal(await readlink(join(cwd, "src")), "target");
  assert.equal(await readFile(target, "utf8"), before);
});

nodeTest("a directory and its children survive every file operation", async (t) => {
  const { env, cwd, publications } = await setup(t);
  await mkdir(join(cwd, "src"));
  const child = join(cwd, "src", "child");
  await writeFile(child, before);
  await refuseNonFile(env, /directory/i);
  receipt(await applyPatchInEnv(env, patch("*** Delete File: src")), ["failed"], [], /directory/i);
  assert.deepEqual(publications(), []);
  assert.equal(await readFile(child, "utf8"), before);
});

nodeTest("a move can traverse a symbolic link to a destination directory", async (t) => {
  const { env, cwd } = await setup(t);
  const src = join(cwd, "src");
  await writeFile(src, before);
  await mkdir(join(cwd, "real"));
  await symlink("real", join(cwd, "alias"), "dir");
  const result = await applyPatchInEnv(env, patch("*** Update File: src\n*** Move to: alias/dst"));
  receipt(result, ["applied"], [src, join(cwd, "real", "dst")]);
  await assert.rejects(lstat(src), { code: "ENOENT" });
  assert.equal(await readlink(join(cwd, "alias")), "real");
  assert.equal(await readFile(join(cwd, "real", "dst"), "utf8"), before);
});

nodeTest("deleting a child of a removed directory symlink fails before publication", async (t) => {
  const { env, cwd, publications } = await setup(t);
  await mkdir(join(cwd, "real"));
  const file = join(cwd, "real", "file");
  await writeFile(file, before);
  await symlink("real", join(cwd, "link"), "dir");
  for (const removal of ["*** Delete File: link", "*** Update File: link\n*** Move to: link/dst"]) {
    const input = patch(`${removal}\n*** Delete File: link/file`);
    for (const preview of [true, false]) {
      receipt(
        await applyPatchInEnv(env, input, preview),
        ["unattempted", "unattempted"],
        [],
        /files\[1\] depends on an ancestor removed by files\[0\]/,
      );
    }
  }
  assert.deepEqual(publications(), []);
  assert.equal(await readlink(join(cwd, "link")), "real");
  assert.equal(await readFile(file, "utf8"), before);
});

nodeTest(
  "a newer on-disk version between planning and publication is not overwritten",
  async (t) => {
    const { env, local, cwd, publications } = await setup(t);
    const path = join(cwd, "a");
    await writeFile(path, before);
    const open = local.openBinaryReader.bind(local);
    const newer = "external version\n";
    let opens = 0;
    local.openBinaryReader = async (...args) => {
      opens += 1;
      if (opens === 2) {
        await writeFile(path, newer);
      }
      return open(...args);
    };
    receipt(
      await replaceTextInEnv(env, { files: [edit(path)] }),
      ["failed"],
      [],
      /changed on disk/i,
    );
    assert.deepEqual(publications(), []);
    assert.equal(await readFile(path, "utf8"), newer);
  },
);

for (const code of [
  "permission_denied",
  "aborted",
  "unknown",
  "transport",
  "is_directory",
] as const) {
  nodeTest(`the pre-write read distinguishes ${code} from other failures`, async (t) => {
    const { env, local, cwd, publications } = await setup(t);
    const path = join(cwd, "a");
    await writeFile(path, before);
    const open = local.openBinaryReader.bind(local);
    let opens = 0;
    local.openBinaryReader = async (...args) => {
      opens++;
      if (opens !== 2) {
        return open(...args);
      }
      if (code === "transport") {
        throw new Error("recheck failed");
      }
      return { ok: false, error: new FileError(code, "recheck failed") };
    };
    receipt(
      await replaceTextInEnv(env, { files: [edit(path)] }),
      ["failed"],
      [],
      code === "is_directory" ? /changed on disk during edit/ : /recheck failed/,
    );
    assert.deepEqual(publications(), []);
    assert.equal(await readFile(path, "utf8"), before);
  });
}

nodeTest("failed file sync leaves bytes on disk but no verified paths", async (t) => {
  const { env, local, cwd } = await setup(t);
  const path = join(cwd, "a");
  await writeFile(path, before);
  local.flushFile = async () => ({ ok: false, error: new FileError("unknown", "lost sync") });
  const result = await runEnvToolExecution("replace_text", { files: [edit(path)] }, { env });
  assert.equal(result.isError, true);
  assert.match(result.details.error ?? "", /lost sync/);
  assert.deepEqual(
    result.details.files.map((file) => file.status),
    ["uncertain"],
  );
  assert.deepEqual(result.details.modifiedFiles, []);
  assert.equal(await readFile(path, "utf8"), after);
});

nodeTest("a rejected write after publication leaves the target uncertain", async (t) => {
  const { env, local, cwd } = await setup(t);
  const path = join(cwd, "a");
  await writeFile(path, before);
  const write = local.writeFile.bind(local);
  local.writeFile = async (...args) => {
    await write(...args);
    throw new Error("write response lost");
  };
  receipt(
    await replaceTextInEnv(env, { files: [edit(path)] }),
    ["uncertain"],
    [],
    /write response lost/,
  );
  assert.equal(await readFile(path, "utf8"), after);
});

nodeTest("a rejected remove after publication leaves the target uncertain", async (t) => {
  const { env, local, cwd } = await setup(t);
  const path = join(cwd, "a");
  await writeFile(path, before);
  const remove = local.remove.bind(local);
  local.remove = async (...args) => {
    await remove(...args);
    throw new Error("delete response lost");
  };
  receipt(
    await applyPatchInEnv(env, patch("*** Delete File: a")),
    ["uncertain"],
    [],
    /delete response lost/,
  );
  await assert.rejects(lstat(path), { code: "ENOENT" });
});

for (const method of ["flushFile", "flushDir"] as const) {
  nodeTest(`a rejected ${method} leaves the written file uncertain`, async (t) => {
    const { env, local, cwd } = await setup(t);
    const path = join(cwd, "a");
    await writeFile(path, before);
    local[method] = async () => {
      throw new Error("transport dropped");
    };
    const result = await replaceTextInEnv(env, { files: [edit(path)] });
    receipt(result, ["uncertain"], [], /transport dropped/);
    assert.equal(await readFile(path, "utf8"), after);
  });
}

nodeTest("unsupported directory sync warns without retracting the committed edit", async (t) => {
  const { env, local, cwd } = await setup(t);
  const path = join(cwd, "a");
  local.flushDir = async () => ({
    ok: false,
    error: new FileError("not_supported", "no directory sync"),
  });
  const result = await runEnvToolExecution(
    "write_files",
    { files: [{ path, mode: "create", content: before }] },
    { env },
  );
  assert.equal(result.isError, false);
  assert.equal(result.details.error, undefined);
  assert.deepEqual(
    result.details.files.map((file) => file.status),
    ["applied"],
  );
  assert.deepEqual(result.details.modifiedFiles, [path]);
  assert.match(result.details.files[0]?.warnings.join(" ") ?? "", /flushDir.*not supported/);
  assert.equal(await readFile(path, "utf8"), before);
});

nodeTest(
  "edited moves flush complete content before publishing with the source mode",
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const src = join(cwd, "src");
    const dst = join(cwd, "dst");
    const script = "#!/bin/sh\nold\n";
    await writeFile(src, script);
    await chmod(src, 0o755);
    const original = await stat(src);
    receipt(await applyPatchInEnv(env, move), ["applied"], [src, dst]);
    assert.deepEqual(publications(), [
      ["writeFile", src],
      ["flushFile", src],
      ["renameFile", src],
      ["flushDir", cwd],
    ]);
    const moved = await stat(dst);
    assert.equal(moved.mode & 0o777, 0o755);
    assert.equal(moved.ino, original.ino);
    assert.equal(await readFile(dst, "utf8"), "#!/bin/sh\nnew\n");
    await assert.rejects(lstat(src), { code: "ENOENT" });
  },
);

nodeTest("a pure move whose rename throws reports uncertain paths", async (t) => {
  const { env, local, cwd } = await setup(t);
  const src = join(cwd, "src");
  const dst = join(cwd, "dst");
  await writeFile(src, before);
  local.renameFile = async () => {
    throw new Error("rename exploded");
  };
  const result = await applyPatchInEnv(env, patch("*** Update File: src\n*** Move to: dst"));
  receipt(result, ["uncertain"], [], /rename exploded/);
  assert.equal(await readFile(src, "utf8"), before);
  await assert.rejects(lstat(dst), { code: "ENOENT" });
});

for (const fault of ["write", "partial", "flush", "rename", "rollback"] as const) {
  nodeTest(
    `edited move restores the source or reports uncertainty after failed ${fault}`,
    async (t) => {
      const { env, local, cwd } = await setup(t);
      const src = join(cwd, "src");
      await writeFile(src, before);
      await chmod(src, 0o600);
      const failure = { ok: false, error: new FileError("unknown", "fault") } as const;
      const write = local.writeFile.bind(local);
      const flush = local.flushFile.bind(local);
      if (fault === "write" || fault === "partial") {
        local.writeFile = async () => {
          local.writeFile = write;
          if (fault === "partial") {
            await writeFile(src, "partial");
          }
          return failure;
        };
      } else if (fault === "flush") {
        local.flushFile = async () => {
          local.flushFile = flush;
          return failure;
        };
      } else {
        local.renameFile = async () => {
          if (fault === "rollback") {
            local.writeFile = async () => failure;
          }
          return failure;
        };
      }
      receipt(
        await applyPatchInEnv(env, move),
        [fault === "rollback" || fault === "partial" ? "uncertain" : "failed"],
        [],
        /fault/,
      );
      assert.deepEqual(await readdir(cwd), ["src"]);
      const expected = fault === "partial" ? "partial" : before;
      assert.equal(await readFile(src, "utf8"), fault === "rollback" ? after : expected);
      assert.equal((await stat(src)).mode & 0o777, 0o600);
    },
  );
}

for (const sync of ["failed", "successful"] as const) {
  nodeTest(
    `a ${sync} source flush never moves or rolls back an external replacement`,
    async (t) => {
      const { env, local, cwd } = await setup(t);
      const src = join(cwd, "src");
      await writeFile(src, before);
      const flush = local.flushFile.bind(local);
      local.flushFile = async (...args) => {
        local.flushFile = flush;
        const result = await flush(...args);
        await writeFile(src, "external replacement");
        return sync === "successful"
          ? result
          : { ok: false, error: new FileError("unknown", "lost sync") };
      };
      receipt(
        await applyPatchInEnv(env, move),
        ["uncertain"],
        [],
        sync === "successful" ? /changed/ : /lost sync.*changed/,
      );
      assert.deepEqual(await readdir(cwd), ["src"]);
      assert.equal(await readFile(src, "utf8"), "external replacement");
    },
  );
}

nodeTest(
  "deleted directory links cannot be used by another target in the same batch",
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    await mkdir(join(cwd, "actual"));
    await symlink("actual", join(cwd, "alias"), "dir");
    await writeFile(join(cwd, "src"), before);
    for (const operation of [
      "*** Add File: alias/new.txt\n+new",
      "*** Update File: src\n*** Move to: alias/new.txt",
    ]) {
      receipt(
        await applyPatchInEnv(env, patch("*** Delete File: alias\n" + operation)),
        ["unattempted", "unattempted"],
        [],
        /ancestor/,
      );
    }
    assert.deepEqual(publications(), []);
    assert.equal(await readlink(join(cwd, "alias")), "actual");
    assert.deepEqual(await readdir(join(cwd, "actual")), []);
    assert.equal(await readFile(join(cwd, "src"), "utf8"), before);
  },
);

nodeTest(
  "failed edited move preserves created destination directories and discloses them",
  async (t) => {
    const { env, local, cwd, publications } = await setup(t);
    const src = join(cwd, "src");
    await writeFile(src, before);
    local.renameFile = async () => ({
      ok: false,
      error: new FileError("unknown", "fault"),
    });
    const result = await applyPatchInEnv(
      env,
      patch("*** Update File: src\n*** Move to: deep/nested/dst\n@@\n-old\n+new"),
    );
    receipt(
      result,
      ["failed"],
      [],
      /fault.*Destination directories were left in place: .*deep.*nested/,
    );
    assert.equal(await readFile(src, "utf8"), before);
    assert.deepEqual(await readdir(join(cwd, "deep")), ["nested"]);
    assert.deepEqual(await readdir(join(cwd, "deep", "nested")), []);
    assert(!publications().some(([method]) => method === "remove"));
  },
);

nodeTest(
  "respelling listing failure reports the move as uncertain without claiming the modified path",
  async (t) => {
    const { env, local, cwd } = await setup(t);
    const src = join(cwd, "src");
    const dst = join(cwd, "SRC");
    await writeFile(src, before);
    const info = local.fileInfo.bind(local);
    const canonical = local.canonicalPath.bind(local);
    local.fileInfo = async (path, context) => {
      if (path === dst) {
        const result = await info(src, context);
        return result.ok
          ? { ok: true, value: { ...result.value, name: "SRC", path: dst } }
          : result;
      }
      return info(path, context);
    };
    local.canonicalPath = async (path, context) =>
      path === dst ? canonical(src, context) : canonical(path, context);
    local.listDir = async () => ({
      ok: false as const,
      error: new FileError("unknown", "listing denied"),
    });
    const result = await applyPatchInEnv(
      env,
      patch("*** Update File: src\n*** Move to: SRC\n@@\n-old\n+new"),
    );
    receipt(result, ["uncertain"], [], /could not be verified.*listing denied/);
    assert.equal(await readFile(dst, "utf8"), after);
  },
);

for (const [sourceName, destinationName] of [
  ["src", "SRC"],
  ["Straße", "STRASSE"],
] as const) {
  nodeTest(
    `respelling kept-name verification reports edited source committed under the original name (${sourceName} -> ${destinationName})`,
    async (t) => {
      const { env, local, cwd } = await setup(t);
      const src = join(cwd, sourceName);
      const dst = join(cwd, destinationName);
      await writeFile(src, before);
      const info = local.fileInfo.bind(local);
      const canonical = local.canonicalPath.bind(local);
      const rename = local.renameFile.bind(local);
      const sourceInfo = await env.fileInfo(src, createDefaultEnvContext());
      assert(sourceInfo.ok);
      const canonicalSource = await env.canonicalPath(src, createDefaultEnvContext());
      assert(canonicalSource.ok);
      local.fileInfo = async (path, context) => {
        if (path === dst) {
          return { ok: true, value: { ...sourceInfo.value, name: destinationName, path: dst } };
        }
        return info(path, context);
      };
      local.canonicalPath = async (path, context) =>
        path === dst ? canonical(src, context) : canonical(path, context);
      local.renameFile = async (source, destination, context) => {
        if (source === src && destination === dst) {
          return { ok: true, value: undefined };
        }
        return rename(source, destination, context);
      };
      local.listDir = async () => ({
        ok: true,
        value: [{ ...sourceInfo.value, name: sourceName, path: src }],
      });
      const result = await applyPatchInEnv(
        env,
        patch(`*** Update File: ${sourceName}\n*** Move to: ${destinationName}\n@@\n-old\n+new`),
      );
      receipt(
        result,
        ["failed"],
        [canonicalSource.value],
        /kept the name.*published under the original name/,
      );
      assert.equal(result.details.files[0]?.path, canonicalSource.value);
      assert.deepEqual(await readdir(cwd), [sourceName]);
      assert.equal(await readFile(src, "utf8"), after);
    },
  );
}

nodeTest("case-only moves work with and without content changes", async (t) => {
  const { env, cwd } = await setup(t);
  const from = join(cwd, "a.txt");
  const to = join(cwd, "A.txt");
  await writeFile(from, before);
  receipt(
    await applyPatchInEnv(env, patch("*** Update File: a.txt\n*** Move to: A.txt")),
    ["applied"],
    [from, to],
  );
  assert.deepEqual(await readdir(cwd), ["A.txt"]);
  assert.equal(await readFile(to, "utf8"), before);
  receipt(
    await applyPatchInEnv(env, patch("*** Update File: A.txt\n*** Move to: a.txt\n@@\n-old\n+new")),
    ["applied"],
    [to, from],
  );
  assert.deepEqual(await readdir(cwd), ["a.txt"]);
  assert.equal(await readFile(from, "utf8"), after);
});

for (const [mount, insensitive] of [
  ["/mnt/Disk", true],
  ["/Volumes/Disk", false],
] as const) {
  nodeTest(`missing names use the case rules inside ${mount}, not its parent`, async (t) => {
    const { env, local } = await setup(t);
    const directory = {
      name: "Disk",
      path: mount,
      kind: "directory",
      size: 0,
      mtimeMs: 0,
    } as const;
    const child = { ...directory, name: "Probe", path: `${mount}/Probe`, kind: "file" } as const;
    const entries = new Map<string, typeof directory | typeof child>([
      [mount, directory],
      [child.path, child],
      insensitive ? [`${mount}/probe`, child] : [`${dirname(mount)}/disk`, directory],
    ]);
    local.fileInfo = async (path) => {
      const value = entries.get(path);
      return value === undefined
        ? { ok: false, error: new FileError("not_found", "missing") }
        : { ok: true, value };
    };
    local.canonicalPath = async (path) => ({ ok: true, value: entries.get(path)?.path ?? path });
    local.listDir = async (path) => ({ ok: true, value: path === mount ? [child] : [] });
    const context = createDefaultEnvContext();
    const cache = new Map<string, boolean>();
    const key = async (name: string) =>
      (await resolveCanonicalEnvPath(env, `${mount}/${name}`, context, cache)).targetKey;
    for (const [left, right] of [
      ["New", "new"],
      ["straße", "strasse"],
      ["Σ", "ς"],
      ["ẞ", "ss"],
    ] as const) {
      assert.equal((await key(left)) === (await key(right)), insensitive, left);
    }
    assert.notEqual(await key("ı"), await key("i"));
  });
}

nodeTest(
  "prospective sibling aliases follow the volume's case and normalization rules",
  async (t) => {
    const { env, cwd, calls, publications } = await setup(t);
    for (const [first, second] of [
      ["new.txt", "NEW.txt"],
      ["café.txt", "cafe\u0301.txt"],
    ] as const) {
      await writeFile(join(cwd, first), before);
      const aliases = await stat(join(cwd, second)).then(
        () => true,
        () => false,
      );
      await rm(join(cwd, first));
      const result = await writeFilesInEnv(env, {
        files: [first, second].map((path) => ({ path, content: path, mode: "create" })),
      });
      const expected = aliases ? [] : [join(cwd, first), join(cwd, second)];
      receipt(
        result,
        aliases ? ["unattempted", "unattempted"] : ["applied", "applied"],
        expected,
        aliases ? /same file/ : undefined,
      );
      assert.deepEqual(
        publications()
          .filter(([name]) => name === "writeFile")
          .map(([, path]) => path),
        expected,
      );
      for (const path of expected) {
        assert.equal(await readFile(path, "utf8"), path.slice(cwd.length + 1));
        await rm(path);
      }
      assert.deepEqual(await readdir(cwd), []);
      calls.length = 0;
    }
  },
);

nodeTest(
  "invalid move ancestors and directory creates fail the whole batch even in preview",
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    await writeFile(join(cwd, "src"), before);
    await mkdir(join(cwd, "dir"));
    await symlink("missing", join(cwd, "dangling"));
    for (const preview of [false, true]) {
      for (const [operation, reason] of [
        ["*** Update File: src\n*** Move to: dangling/dst", /dangling symbolic link/i],
        ["*** Update File: src\n*** Move to: src/dst", /not a directory/i],
        ["*** Add File: dir\n+wrong", /directory/i],
      ] as const) {
        const result = await applyPatchInEnv(
          env,
          patch("*** Add File: first\n+new\n" + operation),
          preview,
        );
        receipt(result, ["unattempted", "failed"], [], reason);
      }
    }
    assert.deepEqual(publications(), []);
    assert.deepEqual((await readdir(cwd)).sort(), ["dangling", "dir", "src"]);
    assert.equal(await readFile(join(cwd, "src"), "utf8"), before);
  },
);

nodeTest("nested creates and moves sync every new directory and the existing parent", async (t) => {
  const { env, cwd, publications, calls, local } = await setup(t);
  const path = join(cwd, "a", "b", "c.txt");
  receipt(
    await applyPatchInEnv(env, patch("*** Add File: a/b/c.txt\n+hello")),
    ["applied"],
    [path],
  );
  assert.deepEqual(publications().slice(-3), [
    ["flushDir", dirname(path)],
    ["flushDir", join(cwd, "a")],
    ["flushDir", cwd],
  ]);
  calls.length = 0;
  local.flushDir = async () => ({
    ok: false,
    error: new FileError("not_supported", "unsupported"),
  });
  const dst = join(cwd, "x", "y", "dst");
  const result = await applyPatchInEnv(
    env,
    patch("*** Update File: a/b/c.txt\n*** Move to: x/y/dst"),
  );
  receipt(result, ["applied"], [path, dst]);
  assert.deepEqual(publications().slice(-4), [
    ["flushDir", dirname(dst)],
    ["flushDir", join(cwd, "x")],
    ["flushDir", cwd],
    ["flushDir", dirname(path)],
  ]);
  assert.equal(result.details.files[0]?.warnings.length, 1);
  assert.equal(await readFile(dst, "utf8"), "hello\n");
});

nodeTest("failed and unreached targets retain the environment's resolved paths", async (t) => {
  const { env, cwd, publications } = await setup(t);
  const paths = ["~/missing.txt", pathToFileURL(join(cwd, "missing file")).href];
  const resolved = await Promise.all(
    paths.map(async (path) => {
      const result = await env.absolutePath(path, createDefaultEnvContext());
      assert(result.ok);
      return result.value;
    }),
  );
  const result = await replaceTextInEnv(env, { files: paths.map((path) => edit(path)) });
  receipt(result, ["failed", "failed"], [], /missing/);
  assert.deepEqual(
    result.details.files.map((file) => file.path),
    resolved,
  );
  const malformed = await runEnvToolExecution(
    "replace_text",
    { files: paths.map((path) => ({ path, edits: null })) },
    { env },
  );
  assert.deepEqual(
    malformed.details.files.map((file) => file.path),
    resolved,
  );
  assert.deepEqual(publications(), []);
});

nodeTest("a stale pure move creates no destination directories", async (t) => {
  const { env, cwd, publications, local } = await setup(t);
  const src = join(cwd, "src");
  await writeFile(src, before);
  const info = local.fileInfo.bind(local);
  const result = await applyPatchInEnv(
    env,
    patch("*** Update File: src\n*** Move to: x/y/dst"),
    false,
    {
      onProgress(summary) {
        if (summary.startsWith("Publishing")) {
          local.fileInfo = async (...args) => {
            local.fileInfo = info;
            await writeFile(src, "newer");
            return info(...args);
          };
        }
      },
    },
  );
  receipt(result, ["failed"], [], /changed on disk/);
  assert.deepEqual(publications(), []);
  assert.deepEqual(await readdir(cwd), ["src"]);
  assert.equal(await readFile(src, "utf8"), "newer");
});

nodeTest(
  "all preview paths read through env and leave no files, directories, or syncs behind",
  async (t) => {
    const { env, cwd, calls, publications } = await setup(t);
    const path = join(cwd, "src");
    await writeFile(path, before);
    function preview(result: EditingExecution, operations: string[]) {
      receipt(
        result,
        operations.map((op) => (op === "no_change" ? "unchanged" : "unattempted")),
        [],
      );
      assert.deepEqual(
        result.details.files.map((file) => file.operation),
        operations,
      );
      assert.equal(result.details.preview, true);
      assert(calls.some((call) => call.method === "fileInfo" && call.args[0] === path));
      assert.equal(
        calls.some((call) => call.method === "openBinaryReader"),
        operations[0] !== "delete",
      );
      assert.deepEqual(publications(), []);
      calls.length = 0;
      for (const file of result.details.files) {
        assert.equal(file.preview, true);
        assert.equal(file.editsApplied, 0);
      }
    }
    preview(
      await writeFilesInEnv(env, {
        preview: true,
        files: [
          { path, content: before, mode: "replace" },
          { path: "new/file", content: after, mode: "create" },
        ],
      }),
      ["no_change", "create"],
    );
    preview(await replaceTextInEnv(env, { preview: true, files: [edit(path)] }), ["edit"]);
    preview(await applyPatchInEnv(env, move, true), ["move"]);
    preview(await applyPatchInEnv(env, patch("*** Delete File: src"), true), ["delete"]);
    assert.deepEqual(await readdir(cwd), ["src"]);
    assert.equal(await readFile(path, "utf8"), before);
  },
);

nodeTest(
  "one missing literal fails only its file, including earlier edits to that file",
  async (t) => {
    const { env, cwd } = await setup(t);
    const good = join(cwd, "good");
    const bad = join(cwd, "bad");
    await writeFile(good, before);
    await writeFile(bad, before);
    const result = await runEnvToolExecution(
      "replace_text",
      {
        files: [
          edit(good),
          { path: bad, edits: [...edit(bad).edits, ...edit(bad, "absent").edits] },
        ],
      },
      { env },
    );
    assert.equal(result.isError, true);
    assert.match(result.details.error ?? "", /oldText/);
    assert.deepEqual(result.details.modifiedFiles, [good]);
    assert.deepEqual(
      result.details.files.map((f) => [f.path, f.status]),
      [
        [good, "applied"],
        [bad, "failed"],
      ],
    );
    assert.equal(await readFile(good, "utf8"), after);
    assert.equal(await readFile(bad, "utf8"), before);
  },
);

// Observe the queue's abort subscription instead of relying on a particular resolution syscall.
async function enqueue<T>(run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const resolved: PromiseWithResolvers<void> = Promise.withResolvers();
  const { signal } = controller;
  const add = signal.addEventListener.bind(signal);
  signal.addEventListener = (...args) => {
    add(...args);
    if (args[0] === "abort") {
      resolved.resolve();
    }
  };
  const result = run(signal);
  await resolved.promise;
  assert.equal(
    getEventListeners(controller.signal, "abort").length,
    1,
    "waiter has not reached a held queue slot",
  );
  return { result, controller };
}

// An independent queue namespace and a fresh context model a non-reentrant host.
function simulatedHost(env: EnvExecutionEnv) {
  const host = new Proxy(env, {
    get(target, key): unknown {
      return key === "id" ? `host:${target.id}` : Reflect.get(target, key);
    },
  });
  const reservations: string[][] = [];
  const requested: PromiseWithResolvers<void> = Promise.withResolvers();
  const hostFileMutationQueues: HostFileMutationQueues = (target, paths, fn, context) => {
    assert.equal(target, env);
    reservations.push([...paths]);
    requested.resolve();
    return withEnvMutationQueue(host, paths, fn, createDefaultEnvContext(context.abortSignal));
  };
  async function waitForHost<T>(result: Promise<T>) {
    await Promise.race([requested.promise, result]);
    assert(reservations.length > 0, "operation finished without reserving the host queue");
    // Give the independent queue time to resolve its own aliases behind the held writer.
    await delay(25);
    return { result };
  }
  return { host, hostFileMutationQueues, reservations, waitForHost };
}

nodeTest(
  "the host reserves raw move paths and previews before reading through directory aliases",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, calls } = await setup(t);
    const { host, hostFileMutationQueues, reservations, waitForHost } = simulatedHost(env);
    await mkdir(join(cwd, "real"));
    await symlink("real", join(cwd, "Alias"), "dir");
    const src = join(cwd, "real", "Source");
    const dst = join(cwd, "real", "Dest");
    const source = join(cwd, "Alias", "Source");
    const destination = join(cwd, "Alias", "Dest");
    await writeFile(src, "initial\n");
    const pending = await withEnvMutationQueue(host, [src], async () => {
      const waiter = await waitForHost(
        runEnvToolExecution(
          "replace_text",
          { files: [edit("Alias/Source")], preview: true },
          { env, hostFileMutationQueues },
        ),
      );
      assert(!calls.some(({ method }) => method === "openBinaryReader"));
      await writeFile(src, before);
      return waiter;
    });
    const preview = await pending.result;
    assert.equal(preview.details.error, undefined);
    assert.equal(preview.details.preview, true);
    assert.equal(await readFile(src, "utf8"), before);
    const moved = await applyPatchInEnv(
      env,
      patch("*** Update File: Alias/Source\n*** Move to: Alias/Dest\n@@\n-old\n+new"),
      false,
      { hostFileMutationQueues },
    );
    receipt(moved, ["applied"], [src, dst]);
    assert.deepEqual(reservations, [[source], [source, destination]]);
    await assert.rejects(lstat(src), { code: "ENOENT" });
    assert.equal(await readFile(dst, "utf8"), after);
  },
);

nodeTest(
  "retargeting a directory while the host queue waits reacquires both locks",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const alias = join(cwd, "alias");
    const a = join(cwd, "a", "src");
    const b = join(cwd, "b", "src");
    for (const path of [a, b]) {
      await mkdir(dirname(path));
      await writeFile(path, before);
    }
    await symlink("a", alias, "dir");
    const { host, hostFileMutationQueues, reservations, waitForHost } = simulatedHost(env);
    const path = join(alias, "src");
    const pending = await withEnvMutationQueue(host, [a], async () => {
      const waiter = await waitForHost(
        replaceTextInEnv(env, { files: [edit(path)] }, { hostFileMutationQueues }),
      );
      await rm(alias);
      await symlink("b", alias, "dir");
      assert.deepEqual(publications(), []);
      return waiter;
    });
    receipt(await pending.result, ["applied"], [b]);
    assert.deepEqual(reservations, [[path], [path]]);
    assert.equal(await readFile(a, "utf8"), before);
    assert.equal(await readFile(b, "utf8"), after);
  },
);

nodeTest(
  "symlink deletes reserve every host path while holding the local loop entry lock",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const loop = join(cwd, "loop");
    const dangling = join(cwd, "dangling");
    const normal = join(cwd, "normal");
    const target = join(cwd, "target");
    await writeFile(target, before);
    await symlink("loop", loop);
    await symlink("absent", dangling);
    await symlink("target", normal);
    const reservations: string[][] = [];
    let competingPreview: Promise<EditingExecution> | undefined;
    const hostFileMutationQueues: HostFileMutationQueues = async (host, paths, fn, context) => {
      reservations.push([...paths]);
      const keys: string[] = [];
      for (const path of paths) {
        const resolved = await host.canonicalPath(path, context);
        if (resolved.ok) {
          keys.push(resolved.value);
        } else {
          // The host keys dangling and looping links by canonical parent plus entry name.
          assert(resolved.error.code === "not_found" || /ELOOP/u.test(resolved.error.message));
          const parent = await host.canonicalPath(dirname(path), context);
          assert(parent.ok);
          keys.push(join(parent.value, envBaseName(path)));
        }
      }
      assert.deepEqual(keys, [loop, dangling, target]);
      return fn();
    };
    const input = patch(
      "*** Delete File: loop\n*** Delete File: dangling\n*** Delete File: normal",
    );
    const preview = await applyPatchInEnv(env, input, true, { hostFileMutationQueues });
    receipt(preview, ["unattempted", "unattempted", "unattempted"], []);
    assert.deepEqual(publications(), []);
    assert.equal(await readlink(loop), "loop");
    const applied = await applyPatchInEnv(env, input, false, {
      hostFileMutationQueues: async (...args) => {
        // A local-only preview of just the loop must wait for the delete to finish.
        const waiter = await enqueue((signal) =>
          applyPatchInEnv(env, patch("*** Delete File: loop"), true, {
            context: createDefaultEnvContext(signal),
          }),
        );
        competingPreview = waiter.result;
        return hostFileMutationQueues(...args);
      },
    });
    receipt(applied, ["applied", "applied", "applied"], [loop, dangling, normal]);
    assert(competingPreview);
    receipt(await competingPreview, ["failed"], [], /does not exist/);
    assert.deepEqual(reservations, [
      [loop, dangling, normal],
      [loop, dangling, normal],
    ]);
    assert.deepEqual(await readdir(cwd), ["target"]);
    assert.equal(await readFile(target, "utf8"), before);
  },
);

nodeTest(
  "opposite-order batches wait locally before reserving the host queue and plan on fresh bytes",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const { host, hostFileMutationQueues, reservations, waitForHost } = simulatedHost(env);
    const a = join(cwd, "A");
    const b = join(cwd, "B");
    const pending = await withEnvMutationQueue(host, [a, b], async () => {
      const write = await waitForHost(
        writeFilesInEnv(
          env,
          { files: [b, a].map((path) => ({ path, content: before, mode: "replace" })) },
          { hostFileMutationQueues },
        ),
      );
      const replace = await enqueue((signal) =>
        replaceTextInEnv(
          env,
          { files: [edit(a), edit(b)] },
          { context: createDefaultEnvContext(signal), hostFileMutationQueues },
        ),
      );
      assert.deepEqual(reservations, [[b, a]]);
      assert.deepEqual(publications(), []);
      await writeFile(a, "initial\n");
      await writeFile(b, "initial\n");
      return { write, replace };
    });
    receipt(await pending.write.result, ["applied", "applied"], [b, a]);
    receipt(await pending.replace.result, ["applied", "applied"], [a, b]);
    assert.deepEqual(reservations, [
      [b, a],
      [a, b],
    ]);
    assert.equal(await readFile(a, "utf8"), after);
    assert.equal(await readFile(b, "utf8"), after);
  },
);

nodeTest(
  "the host can coalesce a symlink delete and target edit into one reservation",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const { host, hostFileMutationQueues, reservations, waitForHost } = simulatedHost(env);
    const link = join(cwd, "Link");
    const target = join(cwd, "Target");
    await writeFile(target, "initial\n");
    await symlink("Target", link);
    const pending = await withEnvMutationQueue(host, [target], async () => {
      const waiter = await waitForHost(
        applyPatchInEnv(
          env,
          patch("*** Delete File: Link\n*** Update File: Target\n@@\n-old\n+new"),
          false,
          { hostFileMutationQueues },
        ),
      );
      assert.equal(await readlink(link), "Target");
      await writeFile(target, before);
      return waiter;
    });
    receipt(await pending.result, ["applied", "applied"], [link, target]);
    assert.deepEqual(reservations, [[link, target]]);
    await assert.rejects(lstat(link), { code: "ENOENT" });
    assert.equal(await readFile(target, "utf8"), after);
  },
);

nodeTest(
  "aborting a host wait frees the local queue for a reentrant built-in write wrapper",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const { host, hostFileMutationQueues, reservations, waitForHost } = simulatedHost(env);
    const path = join(cwd, "File");
    await writeFile(path, before);
    await withEnvMutationQueue(host, [path], async () => {
      const controller = new AbortController();
      const waiter = await waitForHost(
        replaceTextInEnv(
          env,
          { files: [edit(path)] },
          { context: createDefaultEnvContext(controller.signal), hostFileMutationQueues },
        ),
      );
      controller.abort(new Error("cancel host wait"));
      receipt(await waiter.result, ["unattempted"], [], /cancel host wait/);
      assert.deepEqual(publications(), []);
      assert.equal(await withEnvMutationQueue(env, [path], () => readFile(path, "utf8")), before);
    });
    const context = createDefaultEnvContext(t.signal);
    const write = () => hostFileMutationQueues(env, [path], () => writeFile(path, after), context);
    await withEnvMutationQueue(
      env,
      [path],
      (scopedContext) => withEnvMutationQueue(env, [path], write, scopedContext),
      context,
    );
    assert.deepEqual(reservations, [[path], [path]]);
    assert.equal(await readFile(path, "utf8"), after);
  },
);

nodeTest(
  "independent calls sharing one reusable context serialize and nested scoped work reenters",
  async (t) => {
    const { env, cwd } = await setup(t);
    const path = join(cwd, "shared");
    await writeFile(path, before);
    const context = createDefaultEnvContext(t.signal);
    const entered: PromiseWithResolvers<void> = Promise.withResolvers();
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const order: string[] = [];
    const first = withEnvMutationQueue(
      env,
      [path],
      async (scopedContext) => {
        order.push("first-enter");
        entered.resolve();
        await release.promise;
        await withEnvMutationQueue(
          env,
          [path],
          async () => {
            order.push("nested");
          },
          scopedContext,
        );
        order.push("first-exit");
      },
      context,
    );
    await entered.promise;
    const second = withEnvMutationQueue(
      env,
      [path],
      async () => {
        order.push("second-enter");
      },
      context,
    );
    await delay(25);
    assert.deepEqual(order, ["first-enter"]);
    release.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first-enter", "nested", "first-exit", "second-enter"]);
    assert.equal(await readFile(path, "utf8"), before);
  },
);

nodeTest(
  "concurrent edits using one callback scoped context serialize on locked and unrelated files",
  async (t) => {
    const { env, local, cwd } = await setup(t);
    const locked = join(cwd, "locked");
    const other = join(cwd, "other");
    await writeFile(locked, before);
    await writeFile(other, before);
    const write = local.writeFile.bind(local);
    const lockedWriteEntered: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseLockedWrite: PromiseWithResolvers<void> = Promise.withResolvers();
    let lockedWrites = 0;
    local.writeFile = async (path, content, context) => {
      if (path === locked) {
        lockedWrites += 1;
        if (lockedWrites === 1) {
          lockedWriteEntered.resolve();
          await releaseLockedWrite.promise;
        }
      }
      return write(path, content, context);
    };
    await withEnvMutationQueue(
      env,
      [locked],
      async (scopedContext) => {
        const first = replaceTextInEnv(
          env,
          { files: [{ path: "locked", edits: [{ oldText: "old", newText: "first" }] }] },
          { context: scopedContext },
        );
        await lockedWriteEntered.promise;
        const second = replaceTextInEnv(
          env,
          { files: [{ path: "locked", edits: [{ oldText: "first", newText: "second" }] }] },
          { context: scopedContext },
        );
        const otherEdit = replaceTextInEnv(
          env,
          { files: [{ path: "other", edits: [{ oldText: "old", newText: "other-new" }] }] },
          { context: scopedContext },
        );
        receipt(await otherEdit, ["applied"], [other]);
        await delay(25);
        assert.equal(lockedWrites, 1);
        releaseLockedWrite.resolve();
        receipt(await first, ["applied"], [locked]);
        receipt(await second, ["applied"], [locked]);
      },
      createDefaultEnvContext(t.signal),
    );
    assert.equal(lockedWrites, 2);
    assert.equal(await readFile(locked, "utf8"), "header\nsecond\nfooter\n");
    assert.equal(await readFile(other, "utf8"), "header\nother-new\nfooter\n");
  },
);

nodeTest("reusing an expired scoped context does not bypass file locks", async (t) => {
  const { env, local, cwd } = await setup(t);
  const path = join(cwd, "expired");
  await writeFile(path, before);
  let expiredContext = createDefaultEnvContext(t.signal);
  await withEnvMutationQueue(
    env,
    [path],
    async (scopedContext) => {
      expiredContext = scopedContext;
    },
    createDefaultEnvContext(t.signal),
  );
  const write = local.writeFile.bind(local);
  const entered: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  let writes = 0;
  local.writeFile = async (target, content, context) => {
    if (target === path) {
      writes += 1;
      if (writes === 1) {
        entered.resolve();
        await release.promise;
      }
    }
    return write(target, content, context);
  };
  const first = replaceTextInEnv(
    env,
    { files: [{ path: "expired", edits: [{ oldText: "old", newText: "first" }] }] },
    { context: expiredContext },
  );
  await entered.promise;
  const second = replaceTextInEnv(
    env,
    { files: [{ path: "expired", edits: [{ oldText: "first", newText: "second" }] }] },
    { context: expiredContext },
  );
  await delay(25);
  assert.equal(writes, 1);
  release.resolve();
  receipt(await first, ["applied"], [path]);
  receipt(await second, ["applied"], [path]);
  assert.equal(writes, 2);
  assert.equal(await readFile(path, "utf8"), "header\nsecond\nfooter\n");
});

nodeTest(
  "parallel branches cannot deadlock by expanding opposite inherited claims",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const a = join(cwd, "a");
    const b = join(cwd, "b");
    await writeFile(a, before);
    await writeFile(b, before);
    const outcomes = await withEnvMutationQueue(env, [a, b], async (outer) => {
      const bothEntered: PromiseWithResolvers<void> = Promise.withResolvers();
      let entered = 0;
      const branch = (first: string, second: string) =>
        withEnvMutationQueue(
          env,
          [first],
          async (context) => {
            entered++;
            if (entered === 2) {
              bothEntered.resolve();
            }
            await bothEntered.promise;
            return withEnvMutationQueue(env, [second], () => readFile(second, "utf8"), context);
          },
          outer,
        );
      return Promise.allSettled([branch(a, b), branch(b, a)]);
    });
    const failures = outcomes.filter((outcome) => outcome.status === "rejected");
    assert(failures.length > 0);
    for (const failure of failures) {
      assert.match(String(failure.reason), /contended file lock/);
    }
    assert.equal(await withEnvMutationQueue(env, [a, b], () => readFile(a, "utf8")), before);
  },
);

nodeTest(
  "a branch owning a fresh lock cannot wait for a contended inherited claim",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const x = join(cwd, "x");
    const y = join(cwd, "y");
    await writeFile(x, before);
    await writeFile(y, before);
    const aEntered: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseA: PromiseWithResolvers<void> = Promise.withResolvers();
    await withEnvMutationQueue(
      env,
      [x],
      async (outerScoped) => {
        const a = withEnvMutationQueue(
          env,
          [x],
          async () => {
            aEntered.resolve();
            await releaseA.promise;
          },
          outerScoped,
        );
        await aEntered.promise;
        try {
          await assert.rejects(
            withEnvMutationQueue(
              env,
              [y],
              (yScoped) => withEnvMutationQueue(env, [x], () => writeFile(x, after), yScoped),
              outerScoped,
            ),
            /contended file lock/,
          );
        } finally {
          releaseA.resolve();
          await a;
        }
      },
      createDefaultEnvContext(t.signal),
    );
    assert.equal(await readFile(x, "utf8"), before);
  },
);

for (const mode of ["create", "replace"] as const) {
  nodeTest(
    `different environment IDs never contend for the same ${mode} path`,
    { timeout: 5000 },
    async (t) => {
      const { env, cwd } = await setup(t);
      const path = join(cwd, "a");
      if (mode === "replace") {
        await writeFile(path, before);
      }
      const other = new Proxy(env, {
        get(target, key): unknown {
          return key === "id" ? "remote:other" : Reflect.get(target, key);
        },
      });
      const result = await withEnvMutationQueue(env, [path], () =>
        writeFilesInEnv(other, { files: [{ path, content: after, mode }] }),
      );
      receipt(result, ["applied"], [path]);
      assert.equal(await readFile(path, "utf8"), after);
    },
  );
}

nodeTest(
  "nested locks allow reentry and free paths but reject expansion behind a queued batch",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const x = join(cwd, "x");
    const y = join(cwd, "y");
    await writeFile(x, before);
    await writeFile(y, before);
    const context = createDefaultEnvContext(t.signal);
    const pending = await withEnvMutationQueue(
      env,
      [x],
      async (scopedContext) => {
        await withEnvMutationQueue(env, [y], () => writeFile(y, after), scopedContext);
        const batch = await enqueue((signal) =>
          withEnvMutationQueue(
            env,
            [x, y],
            () => readFile(x, "utf8"),
            createDefaultEnvContext(signal),
          ),
        );
        await withEnvMutationQueue(env, [x], () => writeFile(x, after), scopedContext);
        await assert.rejects(
          withEnvMutationQueue(env, [y], () => writeFile(y, before), scopedContext),
          /contended file lock/,
        );
        return batch;
      },
      context,
    );
    assert.equal(await pending.result, after);
    assert.equal(await readFile(y, "utf8"), after);
  },
);

nodeTest(
  "canonical aliases in separate local environments serialize queue, rewrite, and targeted edit",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const other = new NodeExecutionEnv({ cwd });
    await mkdir(join(cwd, "real"));
    await symlink("real", join(cwd, "alias"), "dir");
    const path = join(cwd, "real", "file");
    const alias = join(cwd, "alias", "file");
    await writeFile(path, "initial\n");
    const pending = await withEnvMutationQueue(env, [alias], async () => {
      const write = await enqueue((signal) =>
        writeFilesInEnv(
          other,
          { files: [{ path, mode: "replace", content: before }] },
          { context: createDefaultEnvContext(signal) },
        ),
      );
      const replace = await enqueue((signal) =>
        replaceTextInEnv(
          env,
          { files: [edit(alias)] },
          { context: createDefaultEnvContext(signal) },
        ),
      );
      assert.equal(await readFile(path, "utf8"), "initial\n");
      return { write, replace };
    });
    receipt(await pending.write.result, ["applied"], [path]);
    receipt(await pending.replace.result, ["applied"], [path]);
    assert.equal(await readFile(path, "utf8"), after);
  },
);

nodeTest(
  "distinct missing paths within one environment share the create lock",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const path = join(cwd, "new");
    const pending = await withEnvMutationQueue(env, ["another"], async () => {
      const waiter = await enqueue((signal) =>
        writeFilesInEnv(
          env,
          { files: [{ path, mode: "create", content: before }] },
          { context: createDefaultEnvContext(signal) },
        ),
      );
      await assert.rejects(lstat(path), { code: "ENOENT" });
      return waiter;
    });
    receipt(await pending.result, ["applied"], [path]);
    assert.equal(await readFile(path, "utf8"), before);
  },
);

nodeTest(
  "aborting a queued waiter rejects before release but never lets a follower bypass the writer",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const path = join(cwd, "file");
    await writeFile(path, before);
    const order: string[] = [];
    const follower = await withEnvMutationQueue(env, [path], async () => {
      const queued = () =>
        enqueue((signal) =>
          withEnvMutationQueue(
            env,
            [path],
            async () => {
              order.push("entered");
              return readFile(path, "utf8");
            },
            createDefaultEnvContext(signal),
          ),
        );
      const waiter = await queued();
      waiter.controller.abort(new Error("cancel queued edit"));
      await assert.rejects(waiter.result, /cancel queued edit/);
      const next = await queued();
      assert.equal(order.length, 0);
      await writeFile(path, after);
      order.push("published");
      return next;
    });
    assert.equal(await follower.result, after);
    assert.deepEqual(order, ["published", "entered"]);
    assert.equal(await readFile(path, "utf8"), after);
  },
);

const hostImports = /^(?:@earendil-works\/pi-(?:coding-agent|tui|ai|roam)|typebox|react)(?:\/|$)/u;
const sourceImports =
  /^(?:@earendil-works\/pi-(?:durable|schema|coding-agent|ai)|typebox)(?:\/|$)/u;

async function violations(entries: string[], kind: "native" | "durable" | "source") {
  const pending = new Set(entries.map((path) => resolve(path)));
  const failures: string[] = [];
  for (const path of pending) {
    const parsed = parseSync(path, await readFile(path, "utf8"));
    assert.deepEqual(parsed.errors, [], path);
    const dependency = (name: string) => {
      if (name.startsWith(".") && !name.endsWith(".css")) {
        pending.add(resolve(dirname(path), name));
      }
      const forbidden = kind === "source" ? sourceImports : hostImports;
      if (
        forbidden.test(name) ||
        (kind !== "native" && (name.startsWith("node:") || isBuiltin(name)))
      ) {
        failures.push(`${path}: ${name}`);
      }
    };
    new Visitor({
      ImportDeclaration: (node) => {
        if (kind === "source" && node.importKind === "type") {
          return;
        }
        dependency(node.source.value);
      },
      TSImportType: (node) => dependency(node.source.value),
      TSExternalModuleReference: (node) => dependency(node.expression.value),
      ExportAllDeclaration: (node) => dependency(node.source.value),
      ExportNamedDeclaration(node) {
        if (node.source !== null) {
          dependency(node.source.value);
        }
      },
      ImportExpression(node) {
        if (
          kind === "source" ||
          node.source.type !== "Literal" ||
          typeof node.source.value !== "string"
        ) {
          failures.push(`${path}: import()`);
        } else {
          dependency(node.source.value);
        }
      },
      CallExpression(node) {
        const arg = node.arguments[0];
        if (
          node.callee.type === "Identifier" &&
          node.callee.name === "require" &&
          arg?.type === "Literal" &&
          typeof arg.value === "string"
        ) {
          dependency(arg.value);
        }
      },
      MetaProperty(node) {
        if (kind === "source" && node.meta.name === "import") {
          failures.push(`${path}: import.meta`);
        }
      },
      Identifier(node) {
        if (kind === "source" && ["Buffer", "__dirname", "__filename"].includes(node.name)) {
          failures.push(`${path}: ${node.name}`);
        }
      },
    }).visit(parsed.program);
  }
  return failures;
}

nodeTest(
  "built entry points and their chunks isolate host packages and keep Durable free of Node imports",
  async () => {
    assert.deepEqual(await violations(["dist/index.js"], "native"), []);
    assert.deepEqual(await violations(["dist/durable/index.js"], "durable"), []);
  },
);

nodeTest(
  "ExecutionEnv rejects files over the 16 MiB read budget before allocating or streaming bytes",
  async (t) => {
    const { cwd, local } = await setup(t);
    await writeFile(join(cwd, "huge.txt"), before, "utf8");
    let readCalls = 0;
    const wrapped = new Proxy(local, {
      get(target, prop): unknown {
        if (prop === "openBinaryReader") {
          return async (
            path: string,
            options: { noFollow?: boolean } | undefined,
            context: Parameters<EnvExecutionEnv["openBinaryReader"]>[2],
          ) => {
            const opened = await target.openBinaryReader(path, options, context);
            if (!opened.ok) {
              return opened;
            }
            return {
              ok: true as const,
              value: {
                info: () =>
                  Promise.resolve({
                    ok: true as const,
                    value: {
                      name: "huge.txt",
                      path,
                      kind: "file" as const,
                      size: 16 * 1024 * 1024 + 1,
                      mtimeMs: 1,
                    },
                  }),
                read: (
                  offset: number,
                  length: number,
                  ctx: Parameters<EnvExecutionEnv["openBinaryReader"]>[2],
                ) => {
                  readCalls += 1;
                  return opened.value.read(offset, length, ctx);
                },
                close: (ctx: Parameters<EnvExecutionEnv["openBinaryReader"]>[2]) =>
                  opened.value.close(ctx),
              },
            };
          };
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const result = await replaceTextInEnv(
      wrapped,
      { files: [edit("huge.txt")], preview: true },
      { context: createDefaultEnvContext() },
    );
    assert.equal(readCalls, 0);
    receipt(result, ["failed"], [], /16777216-byte limit/u);
  },
);

nodeTest(
  "ExecutionEnv rejects an edited move that grows past the 16 MiB budget before mutating the source",
  async (t) => {
    const { cwd, env } = await setup(t);
    const tail = "\nend\n";
    const prefix = "a".repeat(16 * 1024 * 1024 - tail.length);
    const original = `${prefix}${tail}`;
    const src = join(cwd, "big.txt");
    const dst = join(cwd, "big-moved.txt");
    await writeFile(src, original, "utf8");
    const growingMove = patch(
      "*** Update File: big.txt\n*** Move to: big-moved.txt\n@@\n-end\n+end-overflow",
    );
    const preview = await applyPatchInEnv(env, growingMove, true, {
      context: createDefaultEnvContext(),
    });
    receipt(preview, ["failed"], [], /16777216-byte limit/u);
    const live = await applyPatchInEnv(env, growingMove, false, {
      context: createDefaultEnvContext(),
    });
    receipt(live, ["failed"], [], /16777216-byte limit/u);
    assert.equal(await readFile(src, "utf8"), original);
    await assert.rejects(lstat(dst), { code: "ENOENT" });
  },
);

nodeTest(
  "Roam and the portable source graph contain no Node globals, host dependencies, or dynamic loading",
  async () => {
    const roots = ["roam/plugin.ts", "roam/server.ts", "roam/worker.ts", "roam/web.tsx"];
    const nativeOnly = new Set([
      "batch.ts",
      "planning.ts",
      "queue.ts",
      "diff-runner.ts",
      "diff-worker.ts",
    ]);
    for (const dir of ["src/env", "src/editing", "src/patch"]) {
      for (const name of await readdir(dir)) {
        if (name.endsWith(".ts") && !(dir === "src/editing" && nativeOnly.has(name))) {
          roots.push(join(dir, name));
        }
      }
    }
    assert.deepEqual(await violations(roots, "source"), []);
  },
);

nodeTest(
  "rejects trailing-separator and dot-segment raw file addresses before resolving paths",
  async (t) => {
    const { env, cwd, calls, publications, local } = await setup(t);
    await writeFile(join(cwd, "foo.txt"), before);
    await writeFile(join(cwd, "dot.txt"), before);
    await writeFile(join(cwd, "del.txt"), before);
    await writeFile(join(cwd, "src.txt"), before);
    const badCases: readonly [string, () => Promise<EditingExecution>][] = [
      ["foo.txt/", () => replaceTextInEnv(env, { files: [edit("foo.txt/")] })],
      ["dot.txt/.", () => replaceTextInEnv(env, { files: [edit("dot.txt/.")] })],
      ["dot.txt/..", () => replaceTextInEnv(env, { files: [edit("dot.txt/..")] })],
      ["del.txt/", () => applyPatchInEnv(env, patch("*** Delete File: del.txt/"))],
      ["newslash/", () => applyPatchInEnv(env, patch("*** Add File: newslash/\n+hi"))],
      [
        "dst.txt/",
        () => applyPatchInEnv(env, patch("*** Update File: src.txt\n*** Move to: dst.txt/")),
      ],
    ];
    for (const [badPath, run] of badCases) {
      calls.length = 0;
      const result = await run();
      receipt(result, ["failed"], [], /Target is a directory path, not a regular file/);
      assert.equal(
        calls.some((call) => call.method === "absolutePath" && call.args[0] === badPath),
        false,
        badPath,
      );
      assert.deepEqual(publications(), []);
    }
    const multi = await replaceTextInEnv(env, { files: [edit("foo.txt"), edit("foo.txt/")] });
    receipt(multi, ["unattempted", "failed"], [], /files\[1\]: Target is a directory path/);
    assert.equal(await readFile(join(cwd, "foo.txt"), "utf8"), before);
    assert.equal(await readFile(join(cwd, "del.txt"), "utf8"), before);
    await assert.rejects(lstat(join(cwd, "newslash")), { code: "ENOENT" });
    await assert.rejects(lstat(join(cwd, "dst.txt")), { code: "ENOENT" });
    Object.assign(local, { os: "win32" });
    const winSlash = await writeFilesInEnv(env, {
      files: [{ path: "win.txt\\", content: "hi", mode: "create" }],
    });
    receipt(winSlash, ["failed"], [], /Target is a directory path, not a regular file/);
    const winDot = await writeFilesInEnv(env, {
      files: [{ path: "win\\.", content: "hi", mode: "create" }],
    });
    receipt(winDot, ["failed"], [], /Target is a directory path, not a regular file/);
    const winBareDrive = await writeFilesInEnv(env, {
      files: [{ path: "C:", content: "hi", mode: "create" }],
    });
    receipt(winBareDrive, ["failed"], [], /Target is a directory path, not a regular file/);
  },
);

nodeTest(
  "rejects non-directory traversal prefixes and batch conflicts through .. segments in preview and commit",
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    await writeFile(join(cwd, "notdir"), "file\n");
    await writeFile(join(cwd, "escape.txt"), before);
    await mkdir(join(cwd, "sub"));
    await writeFile(join(cwd, "sub", "ok.txt"), before);
    for (const preview of [false, true]) {
      const nonDir = await replaceTextInEnv(env, {
        files: [edit("notdir/../escape.txt")],
        preview,
      });
      receipt(nonDir, ["failed"], [], /Parent path is not a directory/);
      const fileUrlNonDir = await replaceTextInEnv(env, {
        files: [edit(`${pathToFileURL(join(cwd, "notdir")).href}/../escape.txt`)],
        preview,
      });
      receipt(fileUrlNonDir, ["failed"], [], /Parent path is not a directory/);
      const missConflict = await writeFilesInEnv(env, {
        files: [
          { path: "miss/../b.txt", content: "b\n", mode: "create" },
          { path: "miss", content: "m\n", mode: "create" },
        ],
        preview,
      });
      receipt(missConflict, ["failed", "failed"], [], /conflict through path traversal prefix/);
      const ancestorConflict = await writeFilesInEnv(env, {
        files: [
          { path: "miss/deep/../b.txt", content: "b\n", mode: "create" },
          { path: "miss", content: "m\n", mode: "create" },
        ],
        preview,
      });
      receipt(ancestorConflict, ["failed", "failed"], [], /conflict through path traversal prefix/);
    }
    assert.deepEqual(publications(), []);
    assert.equal(await readFile(join(cwd, "escape.txt"), "utf8"), before);
    await assert.rejects(lstat(join(cwd, "b.txt")), { code: "ENOENT" });
    await assert.rejects(lstat(join(cwd, "miss")), { code: "ENOENT" });
    const validSibling = await replaceTextInEnv(env, {
      files: [edit("sub/../escape.txt"), edit("sub/ok.txt")],
    });
    receipt(
      validSibling,
      ["applied", "applied"],
      [join(cwd, "escape.txt"), join(cwd, "sub", "ok.txt")],
    );
    assert.equal(await readFile(join(cwd, "escape.txt"), "utf8"), after);
    const winUrlPrefixes = await extractEnvTraversalPrefixes(
      env,
      "file:///C:/work/notdir/../escape.txt",
      "C:\\work",
      true,
      createDefaultEnvContext(),
    );
    assert.deepEqual(winUrlPrefixes, ["C:\\work\\notdir"]);
  },
);

nodeTest(
  "rejects inconsistent missing directory spellings on case-insensitive volumes while allowing distinct dirs on case-sensitive volumes",
  async (t) => {
    for (const [mount, insensitive] of [
      ["/mnt/CaseFold", true],
      ["/mnt/CaseSens", false],
    ] as const) {
      const { env, local, publications } = await setup(t);
      local.cwd = mount;
      const rootInfo = {
        name: mount.slice(mount.lastIndexOf("/") + 1),
        path: mount,
        kind: "directory" as const,
        size: 0,
        mtimeMs: 0,
      };
      const probeInfo = {
        name: "Probe",
        path: `${mount}/Probe`,
        kind: "file" as const,
        size: 0,
        mtimeMs: 0,
      };
      const entries = new Map<string, typeof rootInfo | typeof probeInfo>([
        [mount, rootInfo],
        [probeInfo.path, probeInfo],
        ...(insensitive ? [[`${mount}/probe`, probeInfo] as const] : []),
      ]);
      local.absolutePath = async (raw) => ({
        ok: true,
        value: raw.startsWith("/") ? raw : `${mount}/${raw}`,
      });
      local.joinPath = async (parts) => ({ ok: true, value: parts.join("/") });
      local.fileInfo = async (path) => {
        const entry = entries.get(path);
        return entry === undefined
          ? { ok: false, error: new FileError("not_found", "missing") }
          : { ok: true, value: entry };
      };
      local.canonicalPath = async (path) => ({
        ok: true,
        value: entries.get(path)?.path ?? path,
      });
      local.listDir = async (path) => ({ ok: true, value: path === mount ? [probeInfo] : [] });
      local.writeFile = async () => ({ ok: true, value: undefined });
      local.flushFile = async () => ({ ok: true, value: undefined });
      local.flushDir = async () => ({ ok: true, value: undefined });
      const target = await resolveCanonicalEnvPath(
        env,
        `${mount}/NewDir/a.txt`,
        createDefaultEnvContext(),
        new Map(),
      );
      assert.equal(target.existingAncestor, mount);
      assert.deepEqual(target.missingSegments, ["NewDir", "a.txt"]);
      assert.equal(target.caseInsensitive, insensitive);
      const files = [
        { path: "NewDir/a.txt", content: "a\n", mode: "create" as const },
        { path: "newdir/b.txt", content: "b\n", mode: "create" as const },
      ];
      const previewResult = await writeFilesInEnv(env, { files, preview: true });
      const liveResult = await writeFilesInEnv(env, { files, preview: false });
      const expectedError = insensitive ? /alias spellings for one missing directory/ : undefined;
      receipt(
        previewResult,
        insensitive ? ["failed", "failed"] : ["unattempted", "unattempted"],
        [],
        expectedError,
      );
      receipt(
        liveResult,
        insensitive ? ["failed", "failed"] : ["applied", "applied"],
        insensitive ? [] : [`${mount}/NewDir/a.txt`, `${mount}/newdir/b.txt`],
        expectedError,
      );
      assert.equal(publications().length > 0, !insensitive);
    }
  },
);

nodeTest(
  "enforces MAX_ENV_FILE_BYTES on create, rewrite, edit, and patch outputs in preview and commit",
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const oversized = "x".repeat(MAX_ENV_FILE_BYTES + 1);
    for (const preview of [true, false]) {
      const created = await writeFilesInEnv(env, {
        files: [{ path: "new-big.txt", content: oversized, mode: "create" }],
        preview,
      });
      receipt(created, ["failed"], [], /16777216-byte limit/);
    }
    await assert.rejects(lstat(join(cwd, "new-big.txt")), { code: "ENOENT" });
    const tail = "\nend\n";
    const nearLimit = `${"a".repeat(MAX_ENV_FILE_BYTES - tail.length)}${tail}`;
    const existing = join(cwd, "near.txt");
    await writeFile(existing, nearLimit, "utf8");
    for (const preview of [true, false]) {
      const rewritten = await writeFilesInEnv(env, {
        files: [{ path: "near.txt", content: oversized, mode: "replace" }],
        preview,
      });
      receipt(rewritten, ["failed"], [], /16777216-byte limit/);
      const edited = await replaceTextInEnv(env, {
        files: [{ path: "near.txt", edits: [{ oldText: "end", newText: "end-overflow" }] }],
        preview,
      });
      receipt(edited, ["failed"], [], /16777216-byte limit/);
      const patched = await applyPatchInEnv(
        env,
        patch("*** Update File: near.txt\n@@\n-end\n+end-overflow"),
        preview,
      );
      receipt(patched, ["failed"], [], /16777216-byte limit/);
    }
    assert.deepEqual(publications(), []);
    assert.equal(await readFile(existing, "utf8"), nearLimit);
  },
);

nodeTest(
  "bounds resolveBatch and planFiles concurrency to 4 and stops before later windows on fatal error",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const names = Array.from({ length: 10 }, (_, index) => `f${index}.txt`);
    await Promise.all(names.map((name) => writeFile(join(cwd, name), before)));
    let activeFileInfo = 0;
    let peakFileInfo = 0;
    let activeOpen = 0;
    let peakOpen = 0;
    const origFileInfo = local.fileInfo.bind(local);
    const origOpen = local.openBinaryReader.bind(local);
    local.fileInfo = async (path, ctx) => {
      activeFileInfo += 1;
      peakFileInfo = Math.max(peakFileInfo, activeFileInfo);
      await delay(10);
      try {
        return await origFileInfo(path, ctx);
      } finally {
        activeFileInfo -= 1;
      }
    };
    local.openBinaryReader = async (path, opts, ctx) => {
      activeOpen += 1;
      peakOpen = Math.max(peakOpen, activeOpen);
      await delay(10);
      try {
        return await origOpen(path, opts, ctx);
      } finally {
        activeOpen -= 1;
      }
    };
    const ok = await replaceTextInEnv(env, { files: names.map((name) => edit(name)) });
    receipt(
      ok,
      names.map(() => "applied"),
      names.map((name) => join(cwd, name)),
    );
    assert.ok(peakFileInfo <= 4, `expected fileInfo concurrency <= 4, got ${peakFileInfo}`);
    assert.ok(peakOpen <= 4, `expected openBinaryReader concurrency <= 4, got ${peakOpen}`);
    const resolvedLater: string[] = [];
    local.fileInfo = async (path, ctx) => {
      if (path.endsWith("/f0.txt")) {
        return { ok: false, error: new FileError("permission_denied", "stop resolve") };
      }
      if (/\/f[4-9]\.txt$/u.test(path)) {
        resolvedLater.push(path);
      }
      return origFileInfo(path, ctx);
    };
    const failedResolve = await replaceTextInEnv(env, {
      files: names.map((name) => edit(name, "new")),
    });
    receipt(
      failedResolve,
      ["failed", ...names.slice(1).map(() => "unattempted" as const)],
      [],
      /stop resolve/,
    );
    assert.deepEqual(resolvedLater, []);
    local.fileInfo = origFileInfo;
    const openedLater: string[] = [];
    local.openBinaryReader = async (path, opts, ctx) => {
      if (path.endsWith("/f0.txt")) {
        return { ok: false, error: new FileError("permission_denied", "stop plan") };
      }
      if (/\/f[4-9]\.txt$/u.test(path)) {
        openedLater.push(path);
      }
      return origOpen(path, opts, ctx);
    };
    const failedPlan = await replaceTextInEnv(env, {
      files: names.map((name) => edit(name, "new")),
    });
    receipt(
      failedPlan,
      ["failed", ...names.slice(1).map(() => "unattempted" as const)],
      [],
      /stop plan/,
    );
    assert.deepEqual(openedLater, []);
  },
);

nodeTest(
  "strips originalText and nextText from EnvPlannedMutation while preserving diffs",
  async (t) => {
    const source = await readFile("src/env/planning.ts", "utf8");
    const parsed = parseSync("src/env/planning.ts", source);
    const contentFields: string[] = [];
    new Visitor({
      TSInterfaceDeclaration(node) {
        if (node.id.name !== "EnvPlannedContent") {
          return;
        }
        for (const member of node.body.body) {
          if (member.type === "TSPropertySignature" && member.key.type === "Identifier") {
            contentFields.push(member.key.name);
          }
        }
      },
    }).visit(parsed.program);
    assert.equal(contentFields.includes("originalText"), false);
    assert.equal(contentFields.includes("nextText"), false);
    const stripped: EnvPlannedMutation = {
      inputPath: "/tmp/a.txt",
      canonicalTarget: "/tmp/a.txt",
      displayPath: "a.txt",
      windows: false,
      operation: "create",
      nextBytes: new TextEncoder().encode("hi\n"),
      matches: [],
    };
    assert.equal(toReceiptPlan(stripped).bytesAfter, 3);
    const { env, cwd } = await setup(t);
    await writeFile(join(cwd, "diff.txt"), before);
    const applied = await replaceTextInEnv(env, { files: [edit("diff.txt")] });
    receipt(applied, ["applied"], [join(cwd, "diff.txt")]);
    assert.match(applied.details.files[0]?.diff ?? "", /-old\n\+new/u);
  },
);

nodeTest(
  "bytesEqual uses zero-copy Buffer fast path when available and DataView fallback without Buffer",
  () => {
    const backing = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const sliceA = backing.subarray(1, 10);
    const sliceB = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const sliceDiff = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 0]);
    const origBuffer = globalThis.Buffer;
    let fastCalls = 0;
    const origFrom = origBuffer.from.bind(origBuffer);
    const wrappedBuffer = new Proxy(origBuffer, {
      get(target, prop): unknown {
        if (prop === "from") {
          return (...args: Parameters<typeof origBuffer.from>) => {
            fastCalls += 1;
            return origFrom(...args);
          };
        }
        return Reflect.get(target, prop);
      },
    });
    try {
      Reflect.set(globalThis, "Buffer", wrappedBuffer);
      assert.equal(bytesEqual(sliceA, sliceB), true);
      assert.equal(bytesEqual(sliceA, sliceDiff), false);
      assert.equal(fastCalls, 2);
      Reflect.set(globalThis, "Buffer", undefined);
      assert.equal(bytesEqual(new Uint8Array(0), new Uint8Array(0)), true);
      for (const length of [1, 3, 4, 7, 9]) {
        const left = backing.subarray(1, 1 + length);
        const right = new Uint8Array(left);
        assert.equal(bytesEqual(left, right), true, `equal length ${length}`);
        right[length - 1] = (right[length - 1] ?? 0) ^ 0xff;
        assert.equal(bytesEqual(left, right), false, `unequal length ${length}`);
      }
    } finally {
      Reflect.set(globalThis, "Buffer", origBuffer);
    }
  },
);

nodeTest(
  "isDefinitePreWriteError includes not_found and readRegularFileBytes closes with cleanup context",
  async (t) => {
    assert.equal(isDefinitePreWriteError("not_found"), true);
    const { env, cwd, local } = await setup(t);
    local.writeFile = async () => ({ ok: false, error: new FileError("not_found", "missing") });
    const missingWrite = await writeFilesInEnv(env, {
      files: [{ path: "x.txt", content: "hi", mode: "create" }],
    });
    receipt(missingWrite, ["failed"], [], /missing/);
    const controller = new AbortController();
    let closeSignal: AbortSignal | undefined = controller.signal;
    const readerEnv = overrideEnv(local, {
      openBinaryReader: async (path) => ({
        ok: true,
        value: {
          info: async () => ({
            ok: true,
            value: { name: "x.txt", path, kind: "file", size: 4, mtimeMs: 1 },
          }),
          read: async () => {
            controller.abort(new Error("aborted during read"));
            return { ok: false, error: new FileError("unknown", "primary read boom") };
          },
          close: async (ctx) => {
            closeSignal = ctx.abortSignal;
            throw new Error("secondary close boom");
          },
        },
      }),
    });
    await assert.rejects(
      readRegularFileBytes(
        readerEnv,
        join(cwd, "x.txt"),
        "x.txt",
        createDefaultEnvContext(controller.signal),
      ),
      /primary read boom/,
    );
    assert.equal(closeSignal, undefined);
  },
);

nodeTest(
  "assertRegularFileCurrent treats invalid open errors as file conflicts unless aborted",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const path = join(cwd, "swap.txt");
    await writeFile(path, before);
    const origOpen = local.openBinaryReader.bind(local);
    const origInfo = local.fileInfo.bind(local);
    let opens = 0;
    local.openBinaryReader = async (target, opts, ctx) => {
      opens += 1;
      if (opens === 2) {
        return { ok: false, error: new FileError("invalid", "FIFO device") };
      }
      return origOpen(target, opts, ctx);
    };
    local.fileInfo = async (target, ctx) => {
      if (opens === 2) {
        return { ok: false, error: new FileError("not_found", "fifo") };
      }
      return origInfo(target, ctx);
    };
    const swapped = await replaceTextInEnv(env, { files: [edit("swap.txt")] });
    receipt(swapped, ["failed"], [], /File changed on disk during edit/);
    opens = 0;
    const controller = new AbortController();
    local.openBinaryReader = async (target, opts, ctx) => {
      opens += 1;
      if (opens === 2) {
        controller.abort(new Error("cancel during verify"));
        return { ok: false, error: new FileError("invalid", "FIFO aborted") };
      }
      return origOpen(target, opts, ctx);
    };
    const aborted = await replaceTextInEnv(
      env,
      { files: [edit("swap.txt")] },
      { context: createDefaultEnvContext(controller.signal) },
    );
    receipt(aborted, ["failed"], [], /FIFO aborted/);
  },
);

nodeTest(
  "reports per-index absolutePath failure, reuses resolved paths, skips aborted fallback, caps at MAX_BATCH_FILES, and snapshots cwd once",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const absCounts = new Map<string, number>();
    const origAbs = local.absolutePath.bind(local);
    local.absolutePath = async (raw, ctx) => {
      absCounts.set(raw, (absCounts.get(raw) ?? 0) + 1);
      if (raw === "bad.txt") {
        return { ok: false, error: new FileError("invalid", "bad path") };
      }
      return origAbs(raw, ctx);
    };
    const failedAbs = await replaceTextInEnv(env, {
      files: [edit("a.txt"), edit("bad.txt"), edit("c.txt")],
    });
    receipt(
      failedAbs,
      ["unattempted", "failed", "unattempted"],
      [],
      /files\[1\]: bad path\. No changes were written\./,
    );
    assert.equal(absCounts.get("a.txt"), 1);
    assert.equal(absCounts.get("bad.txt"), 1);
    assert.equal(absCounts.get("c.txt"), 1);
    assert.equal(failedAbs.details.files[0]?.path, join(cwd, "a.txt"));
    assert.equal(failedAbs.details.files[2]?.path, join(cwd, "c.txt"));

    absCounts.clear();
    const preAborted = new AbortController();
    preAborted.abort(new Error("already canceled"));
    const abortedResult = await replaceTextInEnv(
      env,
      { files: [edit("a.txt"), edit("c.txt")] },
      { context: createDefaultEnvContext(preAborted.signal) },
    );
    receipt(abortedResult, ["unattempted", "unattempted"], [], /already canceled/);
    assert.equal(absCounts.size, 0);

    absCounts.clear();
    const hugeMalformed = Array.from({ length: 70 }, (_, index) => ({
      path: `m${index}.txt`,
      edits: null,
    }));
    const capped = await runEnvToolExecution("replace_text", { files: hugeMalformed }, { env });
    assert.equal(capped.isError, true);
    assert.equal(absCounts.size, 64);

    let cwdReads = 0;
    const altDir = join(cwd, "other");
    await mkdir(altDir);
    const snapshotEnv: EnvExecutionEnv = new Proxy(local, {
      get(target, prop): unknown {
        if (prop === "cwd") {
          cwdReads += 1;
          return cwdReads === 1 ? cwd : altDir;
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const snapped = await writeFilesInEnv(snapshotEnv, {
      files: [{ path: "snap.txt", content: "ok\n", mode: "create" }],
    });
    receipt(snapped, ["applied"], [join(cwd, "snap.txt")]);
    assert.equal(cwdReads, 1);
    assert.match(snapped.summary, /\bsnap\.txt\b/);
  },
);

type EnvOverrides = { [K in keyof EnvExecutionEnv]?: EnvExecutionEnv[K] | undefined };

function overrideEnv(base: EnvExecutionEnv, overrides: EnvOverrides): EnvExecutionEnv {
  return new Proxy(base, {
    get(target, prop): unknown {
      if (typeof prop === "string" && Object.hasOwn(overrides, prop)) {
        return Reflect.get(overrides, prop);
      }
      const value: unknown = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

nodeTest(
  "resolveBatch leaves aborted files unattempted and parentChain/assertMoveDestinationAbsent rethrow non-not_found canonicalPath errors",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const controller = new AbortController();
    const origInfo = local.fileInfo.bind(local);
    local.fileInfo = async (path, ctx) => {
      controller.abort(new Error("abort in resolve"));
      return origInfo(path, ctx);
    };
    const abortedResolve = await writeFilesInEnv(
      env,
      {
        files: [
          { path: "one.txt", content: "1", mode: "create" },
          { path: "two.txt", content: "2", mode: "create" },
        ],
      },
      { context: createDefaultEnvContext(controller.signal) },
    );
    receipt(abortedResolve, ["unattempted", "unattempted"], [], /abort in resolve/);

    local.fileInfo = origInfo;
    await mkdir(join(cwd, "realdir"));
    await symlink("realdir", join(cwd, "linkdir"));
    const origCanonical = local.canonicalPath.bind(local);
    let linkCalls = 0;
    local.canonicalPath = async (path, ctx) => {
      if (path === join(cwd, "linkdir")) {
        linkCalls += 1;
        if (linkCalls > 1) {
          return {
            ok: false,
            error: new FileError("permission_denied", "parent canonical denied"),
          };
        }
      }
      return origCanonical(path, ctx);
    };
    const parentDenied = await writeFilesInEnv(env, {
      files: [{ path: "linkdir/new.txt", content: "x", mode: "create" }],
    });
    receipt(parentDenied, ["failed"], [], /parent canonical denied/);

    await writeFile(join(cwd, "case.txt"), before);
    const caseInsensitiveHost = await stat(join(cwd, "CASE.TXT")).then(
      () => true,
      () => false,
    );
    local.canonicalPath = origCanonical;
    const caseMount = "/mnt/RespellDeny";
    const srcPath = `${caseMount}/src.txt`;
    const dstPath = `${caseMount}/SRC.txt`;
    const mountDir = {
      name: "RespellDeny",
      path: caseMount,
      kind: "directory" as const,
      size: 0,
      mtimeMs: 0,
    };
    const srcInfo = { name: "src.txt", path: srcPath, kind: "file" as const, size: 0, mtimeMs: 1 };
    let dstCanonicalCalls = 0;
    const mockEnv = overrideEnv(local, {
      id: "mock:respell-deny",
      cwd: caseMount,
      absolutePath: async (raw) => ({
        ok: true,
        value: raw.startsWith("/") ? raw : `${caseMount}/${raw}`,
      }),
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === caseMount) {
          return { ok: true, value: mountDir };
        }
        if (path === srcPath || path === dstPath) {
          return { ok: true, value: srcInfo };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => {
        if (path === dstPath) {
          dstCanonicalCalls += 1;
          if (dstCanonicalCalls >= 3) {
            return { ok: false, error: new FileError("permission_denied", "dst canonical denied") };
          }
          return { ok: true, value: srcPath };
        }
        return { ok: true, value: path };
      },
      listDir: async () => ({ ok: true, value: [srcInfo] }),
    });
    const dstDenied = await applyPatchInEnv(
      mockEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt"),
    );
    receipt(dstDenied, ["failed"], [], /dst canonical denied/);
    assert.equal(typeof caseInsensitiveHost, "boolean");
  },
);

nodeTest(
  "paths: fresh caseCache on lock refresh, authoritative probe sharing, abort/transient error handling, distinct mounts, UNC roots, and unsupported symlink parent",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    // UNC root normalization in normalizeEnvComparisonKey & envDisplayPath
    assert.equal(
      normalizeEnvComparisonKey("//server/share", true),
      normalizeEnvComparisonKey("//server/share/", true),
    );
    assert.equal(
      normalizeEnvComparisonKey("//server/share", true),
      normalizeEnvComparisonKey("\\\\SERVER\\Share\\", true),
    );
    assert.equal(envDisplayPath("//server/share", "//server/share/", true), ".");
    assert.equal(envDisplayPath("\\\\SERVER\\Share", "//server/share/", true), ".");

    // Distinct case-insensitive mounts /mnt/Disk and /mnt/disk under case-sensitive /mnt
    const diskUpper = {
      name: "Disk",
      path: "/mnt/Disk",
      kind: "directory" as const,
      size: 0,
      mtimeMs: 0,
    };
    const diskLower = {
      name: "disk",
      path: "/mnt/disk",
      kind: "directory" as const,
      size: 0,
      mtimeMs: 0,
    };
    const probeUpper = {
      name: "Probe",
      path: "/mnt/Disk/Probe",
      kind: "file" as const,
      size: 0,
      mtimeMs: 0,
    };
    const probeLower = {
      name: "Probe",
      path: "/mnt/disk/Probe",
      kind: "file" as const,
      size: 0,
      mtimeMs: 0,
    };
    const mountEntries = new Map<string, typeof diskUpper | typeof probeUpper>([
      ["/mnt/Disk", diskUpper],
      ["/mnt/disk", diskLower],
      ["/mnt/Disk/Probe", probeUpper],
      ["/mnt/Disk/probe", probeUpper],
      ["/mnt/disk/Probe", probeLower],
      ["/mnt/disk/probe", probeLower],
    ]);
    const mountEnv = overrideEnv(local, {
      id: "mock:two-mounts",
      os: "linux",
      cwd: "/mnt",
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        const value = mountEntries.get(path);
        return value === undefined
          ? { ok: false, error: new FileError("not_found", "missing") }
          : { ok: true, value };
      },
      canonicalPath: async (path) => ({ ok: true, value: mountEntries.get(path)?.path ?? path }),
      listDir: async (path) => ({
        ok: true,
        value: path === "/mnt/Disk" ? [probeUpper] : [probeLower],
      }),
    });
    const mountCache = new Map<string, boolean>();
    const ctx = createDefaultEnvContext();
    const upperNew = await resolveCanonicalEnvPath(mountEnv, "/mnt/Disk/New.txt", ctx, mountCache);
    const upperLower = await resolveCanonicalEnvPath(
      mountEnv,
      "/mnt/Disk/new.txt",
      ctx,
      mountCache,
    );
    const lowerNew = await resolveCanonicalEnvPath(mountEnv, "/mnt/disk/new.txt", ctx, mountCache);
    assert.equal(upperNew.targetKey, upperLower.targetKey);
    assert.notEqual(upperNew.targetKey, lowerNew.targetKey);

    // Authoritative probe sharing: concurrent missing path awaits in-flight authoritative probe without calling listDir
    let listDirCalls = 0;
    let releaseProbe = () => {};
    const probeGate = new Promise<void>((done) => {
      releaseProbe = done;
    });
    const shareEnv = overrideEnv(mountEnv, {
      id: "mock:share-probe",
      fileInfo: async (path) => {
        if (path === "/mnt/Disk/probe") {
          await probeGate;
        }
        return mountEnv.fileInfo(path, ctx);
      },
      listDir: async (path, c) => {
        listDirCalls += 1;
        return mountEnv.listDir?.(path, c) ?? { ok: true, value: [] };
      },
    });
    const sharedCache = new Map<string, boolean>();
    const authPromise = resolveCanonicalEnvPath(shareEnv, "/mnt/Disk/Probe", ctx, sharedCache);
    await delay(5);
    const fallbackPromise = resolveCanonicalEnvPath(
      shareEnv,
      "/mnt/Disk/Missing",
      ctx,
      sharedCache,
    );
    releaseProbe();
    const [authRes, fallbackRes] = await Promise.all([authPromise, fallbackPromise]);
    assert.equal(authRes.caseInsensitive, true);
    assert.equal(fallbackRes.caseInsensitive, true);
    assert.equal(listDirCalls, 0);

    // probeCaseFold throws on aborted and does not cache authoritative false on transient errors
    let transientMode: "aborted" | "denied" | "ok" = "aborted";
    const probeErrEnv = overrideEnv(mountEnv, {
      id: "mock:probe-errors",
      fileInfo: async (path) => {
        if (path === "/mnt/Disk/probe") {
          if (transientMode === "aborted") {
            return { ok: false, error: new FileError("aborted", "probe canceled") };
          }
          if (transientMode === "denied") {
            return { ok: false, error: new FileError("permission_denied", "transient EACCES") };
          }
        }
        return mountEnv.fileInfo(path, ctx);
      },
    });
    const errCache = new Map<string, boolean>();
    await assert.rejects(
      resolveCanonicalEnvPath(probeErrEnv, "/mnt/Disk/Probe", ctx, errCache),
      /probe canceled/,
    );
    transientMode = "denied";
    const duringDenied = await resolveCanonicalEnvPath(
      probeErrEnv,
      "/mnt/Disk/Probe",
      ctx,
      errCache,
    );
    assert.equal(duringDenied.caseInsensitive, false);
    assert.equal(errCache.has("/mnt/Disk"), false);
    transientMode = "ok";
    const afterRecovery = await resolveCanonicalEnvPath(
      probeErrEnv,
      "/mnt/Disk/Probe",
      ctx,
      errCache,
    );
    assert.equal(afterRecovery.caseInsensitive, true);
    assert.equal(errCache.get("/mnt/Disk"), true);

    // Unsupported canonicalPath on symlink parent reports clear error
    await mkdir(join(cwd, "target-dir"));
    await symlink("target-dir", join(cwd, "sym-parent"));
    const origCanonical = local.canonicalPath.bind(local);
    local.canonicalPath = async () => ({
      ok: false,
      error: new FileError("not_supported", "no realpath"),
    });
    await assert.rejects(
      resolveCanonicalEnvPath(env, join(cwd, "sym-parent", "child.txt"), ctx, new Map()),
      /Cannot resolve symbolic link parent path because canonicalPath is not supported/,
    );
    local.canonicalPath = origCanonical;

    // Fresh caseCache per withEnvMutationQueue resolve pass (re-probes on contended refresh)
    let probeCount = 0;
    const retryEnv = overrideEnv(mountEnv, {
      id: "mock:fresh-cache",
      absolutePath: async (raw) => ({ ok: true, value: raw }),
      fileInfo: async (path) => {
        if (path === "/mnt/Disk/probe") {
          probeCount += 1;
        }
        return mountEnv.fileInfo(path, ctx);
      },
    });
    let queued: Promise<string> | undefined;
    await withEnvMutationQueue(retryEnv, ["/mnt/Disk/New.txt"], async () => {
      queued = withEnvMutationQueue(retryEnv, ["/mnt/Disk/New.txt"], async () => "done");
      await delay(10);
    });
    assert.equal(await queued, "done");
    assert.ok(probeCount >= 3, `expected fresh probe on retry, got ${probeCount}`);
  },
);

nodeTest(
  "move respelling verifies original basename on ambiguous rename failure, narrows pre-write uncertainty, uses cleanup context for verification, and formats Windows forward-slash keptPath",
  async (t) => {
    const { cwd, local } = await setup(t);
    const dir = "/mnt/MoveRespell";
    const srcPath = `${dir}/src.txt`;
    const dstPath = `${dir}/SRC.txt`;
    const srcBytes = new TextEncoder().encode(before);
    const makeRespellEnv = (
      overrides: EnvOverrides,
      onWrite?: (count: number) => Error | null,
    ): EnvExecutionEnv => {
      let currentBytes = srcBytes;
      let writeIndex = 0;
      const dirInfo = {
        name: "MoveRespell",
        path: dir,
        kind: "directory" as const,
        size: 0,
        mtimeMs: 0,
      };
      const fileInfoObj = () => ({
        name: "src.txt",
        path: srcPath,
        kind: "file" as const,
        size: currentBytes.byteLength,
        mtimeMs: 1,
        mode: 0o644,
      });
      return overrideEnv(local, {
        id: `mock:move-${Math.random()}`,
        os: "linux",
        cwd: dir,
        absolutePath: async (raw) => ({
          ok: true,
          value: raw.startsWith("/") ? raw : `${dir}/${raw}`,
        }),
        joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
        fileInfo: async (path) => {
          if (path === dir) {
            return { ok: true, value: dirInfo };
          }
          if (path === srcPath || path === dstPath) {
            return { ok: true, value: fileInfoObj() };
          }
          return { ok: false, error: new FileError("not_found", "missing") };
        },
        canonicalPath: async (path) => ({
          ok: true,
          value: path === dstPath ? srcPath : path,
        }),
        openBinaryReader: async () => {
          const snap = currentBytes;
          const info = fileInfoObj();
          return {
            ok: true,
            value: {
              info: async () => ({ ok: true, value: info }),
              read: async (offset, length) => ({
                ok: true,
                value: snap.subarray(offset, offset + length),
              }),
              close: async () => undefined,
            },
          };
        },
        writeFile: async (_path, content) => {
          writeIndex += 1;
          const err = onWrite?.(writeIndex) ?? null;
          if (err !== null) {
            return { ok: false, error: new FileError("unknown", err.message) };
          }
          currentBytes =
            typeof content === "string"
              ? new TextEncoder().encode(content)
              : new Uint8Array(content);
          return { ok: true, value: undefined };
        },
        flushFile: async () => ({ ok: true, value: undefined }),
        flushDir: async () => ({ ok: true, value: undefined }),
        renameFile: async () => ({ ok: true, value: undefined }),
        listDir: async () => ({ ok: true, value: [{ ...fileInfoObj(), name: "SRC.txt" }] }),
        ...overrides,
      });
    };

    // 1. Ambiguous rename failure when file is already renamed to SRC.txt must NOT revert SRC.txt
    let writes = 0;
    const ambiguousEnv = makeRespellEnv(
      {
        renameFile: async () => {
          throw new Error("transport dropped after rename");
        },
        listDir: async () => ({
          ok: true,
          value: [{ name: "SRC.txt", path: dstPath, kind: "file", size: 1, mtimeMs: 1 }],
        }),
      },
      (count) => {
        writes = count;
        return null;
      },
    );
    const ambiguous = await applyPatchInEnv(
      ambiguousEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt\n@@\n-old\n+new"),
    );
    receipt(ambiguous, ["uncertain"], [], /Original name src\.txt is no longer present/);
    assert.equal(writes, 1);

    // 1b. Ambiguous rename failure when listDir is unavailable explicitly reports unavailable listDir
    let noListWrites = 0;
    const noListAmbiguousEnv = makeRespellEnv(
      {
        listDir: undefined,
        renameFile: async () => {
          throw new Error("transport dropped without listDir");
        },
      },
      (count) => {
        noListWrites = count;
        return null;
      },
    );
    const noListAmbiguous = await applyPatchInEnv(
      noListAmbiguousEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt\n@@\n-old\n+new"),
    );
    receipt(
      noListAmbiguous,
      ["uncertain"],
      [],
      /Cannot verify whether original name src\.txt is still present because listDir is unavailable/,
    );
    assert.equal(noListWrites, 1);

    // 1c. Definite pre-write rename error with listDir unavailable still restores source cleanly
    let noListDefiniteWrites = 0;
    const noListDefiniteEnv = makeRespellEnv(
      {
        listDir: undefined,
        renameFile: async () => ({
          ok: false,
          error: new FileError("permission_denied", "rename denied without listDir"),
        }),
      },
      (count) => {
        noListDefiniteWrites = count;
        return null;
      },
    );
    const noListDefinite = await applyPatchInEnv(
      noListDefiniteEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt\n@@\n-old\n+new"),
    );
    receipt(noListDefinite, ["failed"], [], /The original content of src\.txt is intact\./);
    assert.equal(noListDefiniteWrites, 2);

    // 2. Definite pre-write rename error narrows rollback uncertainty to source only (not destination)
    const definiteEnv = makeRespellEnv(
      {
        renameFile: async () => ({
          ok: false,
          error: new FileError("permission_denied", "rename denied"),
        }),
        listDir: async () => ({
          ok: true,
          value: [{ name: "src.txt", path: srcPath, kind: "file", size: 1, mtimeMs: 1 }],
        }),
      },
      (count) => (count === 2 ? new Error("rollback write failed") : null),
    );
    const definite = await applyPatchInEnv(
      definiteEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt\n@@\n-old\n+new"),
    );
    receipt(definite, ["uncertain"], [], /Uncertain paths: \/mnt\/MoveRespell\/src\.txt$/);
    assert.doesNotMatch(definite.details.error ?? "", /Uncertain paths:.*SRC\.txt/);

    // 3. verifyMoveRespelling uses cleanup context (abortSignal === undefined) even if aborted in flushDir
    const controller = new AbortController();
    let listSignal: AbortSignal | undefined = controller.signal;
    const cleanupEnv = makeRespellEnv({
      flushDir: async () => {
        controller.abort(new Error("aborted after rename"));
        return { ok: true, value: undefined };
      },
      listDir: async (_path, ctx) => {
        listSignal = ctx.abortSignal;
        return {
          ok: true,
          value: [{ name: "SRC.txt", path: dstPath, kind: "file", size: 1, mtimeMs: 1 }],
        };
      },
    });
    const verified = await applyPatchInEnv(
      cleanupEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt"),
      false,
      { context: createDefaultEnvContext(controller.signal) },
    );
    receipt(verified, ["applied"], [srcPath, dstPath]);
    assert.equal(listSignal, undefined);

    // 4. Windows forward-slash keptPath formatting does not insert stray backslash
    const winDir = "C:/Work";
    const winSrc = `${winDir}/src.txt`;
    const winDst = `${winDir}/SRC.txt`;
    const winEnv = makeRespellEnv({
      os: "win32",
      cwd: winDir,
      absolutePath: async (raw) => ({ ok: true, value: `${winDir}/${raw}` }),
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === winDir || path === `${winDir}/`) {
          return {
            ok: true,
            value: { name: "Work", path: winDir, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path === winSrc || path === winDst) {
          return {
            ok: true,
            value: {
              name: "src.txt",
              path: winSrc,
              kind: "file",
              size: srcBytes.byteLength,
              mtimeMs: 1,
            },
          };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({ ok: true, value: path === winDst ? winSrc : path }),
      listDir: async () => ({
        ok: true,
        value: [
          { name: "src.txt", path: winSrc, kind: "file", size: srcBytes.byteLength, mtimeMs: 1 },
        ],
      }),
    });
    const keptWin = await applyPatchInEnv(
      winEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt"),
    );
    receipt(keptWin, ["failed"], [], /The filesystem kept the name C:\/Work\/src\.txt;/);
    assert.equal(cwd.length > 0, true);
  },
);

nodeTest(
  "withEnvMutationQueue drains active child claims before releasing lock and supports dangling symlinks",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd } = await setup(t);
    const target = join(cwd, "claim.txt");
    await writeFile(target, before);
    const events: string[] = [];
    let markChildEntered = () => {};
    const childEntered = new Promise<void>((done) => {
      markChildEntered = done;
    });
    let releaseChild = () => {};
    const childHold = new Promise<void>((done) => {
      releaseChild = done;
    });
    let childPromise: Promise<void> | undefined;
    let externalPromise: Promise<void> | undefined;
    let leakedScope: Parameters<Parameters<typeof withEnvMutationQueue>[2]>[0] | undefined;
    const parentPromise = withEnvMutationQueue(env, [target], async (scopedContext) => {
      leakedScope = scopedContext;
      childPromise = withEnvMutationQueue(
        env,
        [target],
        async () => {
          events.push("child-start");
          markChildEntered();
          await childHold;
          events.push("child-end");
        },
        scopedContext,
      );
      await childEntered;
      externalPromise = withEnvMutationQueue(env, [target], async () => {
        events.push("external-start");
      });
      events.push("parent-exit");
    });
    await childEntered;
    await delay(0);
    // Parent is now draining child claims with frame revoked; a late caller using the leaked
    // scoped context must queue behind scope.pending rather than attaching a new claim.
    assert.notEqual(leakedScope, undefined);
    const lateScopedPromise = withEnvMutationQueue(
      env,
      [target],
      async () => {
        events.push("late-scoped-start");
      },
      leakedScope,
    );
    await delay(0);
    assert.deepEqual(events, ["child-start", "parent-exit"]);
    releaseChild();
    await Promise.all([parentPromise, childPromise, externalPromise, lateScopedPromise]);
    assert.deepEqual(events.slice(0, 3), ["child-start", "parent-exit", "child-end"]);
    assert.deepEqual(events.slice(3).sort(), ["external-start", "late-scoped-start"]);

    const dangling = join(cwd, "dangling-link");
    await symlink("does-not-exist", dangling);
    const result = await withEnvMutationQueue(env, [dangling], async () => "queued-dangling");
    assert.equal(result, "queued-dangling");
  },
);

nodeTest(
  "runEnvToolExecution apply_patch rejects non-boolean preview without writing and catches throwing getters",
  async (t) => {
    const { env, cwd, publications } = await setup(t);
    const addPatch = patch("*** Add File: guarded.txt\n+should not write");
    const stringTrue = await runEnvToolExecution(
      "apply_patch",
      { input: addPatch, preview: "true" },
      { env },
    );
    assert.equal(stringTrue.isError, false);
    assert.equal(stringTrue.details.preview, true);
    assert.deepEqual(stringTrue.details.modifiedFiles, []);
    const stringMaybe = await runEnvToolExecution(
      "apply_patch",
      { input: addPatch, preview: "maybe" },
      { env },
    );
    assert.equal(stringMaybe.isError, true);
    assert.match(stringMaybe.details.error ?? "", /preview must be a boolean/);
    const throwingArgs = {
      input: addPatch,
      get preview(): boolean {
        throw new Error("preview getter boom");
      },
    };
    const getterResult = await runEnvToolExecution("apply_patch", throwingArgs, { env });
    assert.equal(getterResult.isError, true);
    assert.match(getterResult.details.error ?? "", /preview getter boom/);
    assert.deepEqual(publications(), []);
    await assert.rejects(lstat(join(cwd, "guarded.txt")), { code: "ENOENT" });
  },
);

nodeTest(
  "forwards scopedContext into resolveBatch and executeUnderLock and prevents reentrant hostFileMutationQueues deadlock",
  { timeout: 5000 },
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const target = join(cwd, "reenter.txt");
    await writeFile(target, before);
    let resolveReentered = false;
    let writeReentered = false;
    const origInfo = local.fileInfo.bind(local);
    const origWrite = local.writeFile.bind(local);
    local.fileInfo = async (path, ctx) => {
      if (path === target && !resolveReentered) {
        resolveReentered = true;
        await withEnvMutationQueue(env, [target], async () => undefined, ctx);
      }
      return origInfo(path, ctx);
    };
    local.writeFile = async (path, content, ctx) => {
      if (path === target && !writeReentered) {
        writeReentered = true;
        await withEnvMutationQueue(env, [target], async () => undefined, ctx);
      }
      return origWrite(path, content, ctx);
    };
    const edited = await replaceTextInEnv(env, { files: [edit("reenter.txt")] });
    receipt(edited, ["applied"], [target]);
    assert.equal(resolveReentered, true);
    assert.equal(writeReentered, true);
    assert.equal(await readFile(target, "utf8"), after);

    // Reentrant hostFileMutationQueues skips ancestor-held normalized host keys without deadlocking
    local.fileInfo = origInfo;
    local.writeFile = origWrite;
    const other = join(cwd, "other.txt");
    await writeFile(target, before);
    await writeFile(other, before);
    const { hostFileMutationQueues, reservations } = simulatedHost(env);
    let innerExecuted = false;
    local.writeFile = async (path, content, ctx) => {
      if (path === target && !innerExecuted) {
        innerExecuted = true;
        const inner = await replaceTextInEnv(
          env,
          { files: [edit("other.txt")] },
          { context: ctx, hostFileMutationQueues },
        );
        assert.equal(inner.details.error, undefined);
        const sameTarget = await writeFilesInEnv(
          env,
          { files: [{ path: "reenter.txt", content: before, mode: "replace" }], preview: true },
          { context: ctx, hostFileMutationQueues },
        );
        assert.equal(sameTarget.details.error, undefined);
      }
      return origWrite(path, content, ctx);
    };
    const outer = await replaceTextInEnv(
      env,
      { files: [edit("reenter.txt")] },
      { hostFileMutationQueues },
    );
    receipt(outer, ["applied"], [target]);
    assert.equal(innerExecuted, true);
    assert.deepEqual(reservations, [[target], [other]]);
    assert.equal(await readFile(other, "utf8"), after);
  },
);

nodeTest(
  "parentChain rejects symlinks created inside missingSegments and retargeted existing symlink directories",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const outside = join(cwd, "outside");
    await mkdir(outside);
    const origInfo = local.fileInfo.bind(local);
    let missingDeepCalls = 0;
    local.fileInfo = async (path, ctx) => {
      if (path === join(cwd, "missing", "deep")) {
        missingDeepCalls += 1;
        if (missingDeepCalls === 2) {
          await symlink(outside, join(cwd, "missing"));
        }
      }
      return origInfo(path, ctx);
    };
    const createdInMissingLink = await writeFilesInEnv(env, {
      files: [{ path: "missing/deep/new.txt", content: "escape\n", mode: "create" }],
    });
    receipt(createdInMissingLink, ["failed"], [], /Parent path changed to a symbolic link/);
    await assert.rejects(lstat(join(outside, "deep")), { code: "ENOENT" });

    local.fileInfo = origInfo;
    const realA = join(cwd, "realA");
    const realB = join(cwd, "realB");
    await mkdir(realA);
    await mkdir(realB);
    const linkDir = join(cwd, "linkdir");
    await symlink(realA, linkDir);
    let retargeted = false;
    let seenLinkDir = 0;
    local.fileInfo = async (path, ctx) => {
      if (path === linkDir) {
        seenLinkDir += 1;
        if (seenLinkDir === 2 && !retargeted) {
          retargeted = true;
          await rm(linkDir);
          await symlink(realB, linkDir);
        }
      }
      return origInfo(path, ctx);
    };
    const retargetedCreate = await writeFilesInEnv(env, {
      files: [{ path: "linkdir/new.txt", content: "escape\n", mode: "create" }],
    });
    receipt(retargetedCreate, ["failed"], [], /Parent symbolic link changed on disk/);
    await assert.rejects(lstat(join(realB, "new.txt")), { code: "ENOENT" });

    local.fileInfo = origInfo;
    await rm(linkDir);
    await symlink(realA, linkDir);
    await writeFile(join(cwd, "src.txt"), before);
    let moveRetargeted = false;
    let moveLinkCalls = 0;
    local.fileInfo = async (path, ctx) => {
      if (path === linkDir) {
        moveLinkCalls += 1;
        if (moveLinkCalls === 2 && !moveRetargeted) {
          moveRetargeted = true;
          await rm(linkDir);
          await symlink(realB, linkDir);
        }
      }
      return origInfo(path, ctx);
    };
    const retargetedMove = await applyPatchInEnv(
      env,
      patch("*** Update File: src.txt\n*** Move to: linkdir/moved.txt"),
    );
    receipt(retargetedMove, ["failed"], [], /Parent symbolic link changed on disk/);
    assert.equal(await readFile(join(cwd, "src.txt"), "utf8"), before);
    await assert.rejects(lstat(join(realB, "moved.txt")), { code: "ENOENT" });
  },
);

nodeTest(
  "validates raw/decoded file URLs, ~, C:./C:.., post-absolutePath outputs, Windows traversal prefixes, and POSIX double-slash normalization",
  async (t) => {
    const { env, local, calls } = await setup(t);
    assert.equal(decodeRawFileUrlPath("file:///tmp/a%2Fb", false), undefined);
    assert.equal(decodeRawFileUrlPath("file:///C:/a%2Fb", true), undefined);
    assert.equal(decodeRawFileUrlPath("file:///C:/a%5Cb", true), undefined);
    assert.equal(decodeRawFileUrlPath("file:///tmp/a%5Cb", false), "/tmp/a\\b");

    for (const [bad, windows] of [
      ["~", false],
      ["C:.", true],
      ["C:..", true],
      ["file:///C:", true],
      ["file:///tmp/dir/?q=1", false],
      ["file:///tmp/dir/#frag", false],
      ["file:///tmp/%2e%2e", false],
      ["file:///tmp/%2e?a=1", false],
    ] as const) {
      assert.throws(() => assertEnvFileAddress(bad, windows), /Target is a directory path/, bad);
    }

    calls.length = 0;
    const nulUrl = await writeFilesInEnv(env, {
      files: [{ path: "file:///tmp/bad%00.txt", content: "x", mode: "create" }],
    });
    receipt(nulUrl, ["failed"], [], /cannot contain NUL bytes/);
    assert.equal(
      calls.some((call) => call.method === "absolutePath"),
      false,
    );

    const badAbsEnv = overrideEnv(local, {
      absolutePath: async () => ({ ok: true, value: "/tmp/returned-dir/" }),
    });
    const badAbsDir = await writeFilesInEnv(badAbsEnv, {
      files: [{ path: "ok.txt", content: "x", mode: "create" }],
    });
    receipt(badAbsDir, ["failed"], [], /Target is a directory path/);

    const nulAbsEnv = overrideEnv(local, {
      absolutePath: async () => ({ ok: true, value: "/tmp/bad\0name.txt" }),
    });
    const badAbsNul = await writeFilesInEnv(nulAbsEnv, {
      files: [{ path: "ok.txt", content: "x", mode: "create" }],
    });
    receipt(badAbsNul, ["failed"], [], /cannot contain NUL bytes/);

    // Windows root-relative and drive-relative traversal prefixes + home failure propagation
    const ctx = createDefaultEnvContext();
    assert.deepEqual(
      await extractEnvTraversalPrefixes(env, "\\sub\\..\\file.txt", "C:\\work", true, ctx),
      ["C:\\sub"],
    );
    assert.deepEqual(
      await extractEnvTraversalPrefixes(env, "C:dir\\..\\file.txt", "D:\\work", true, ctx),
      [],
    );
    assert.deepEqual(
      await extractEnvTraversalPrefixes(env, "C:dir\\..\\file.txt", "C:\\work", true, ctx),
      ["C:\\work\\dir"],
    );
    const homeFailEnv = overrideEnv(local, {
      absolutePath: async () => ({
        ok: false,
        error: new FileError("permission_denied", "no home"),
      }),
    });
    await assert.rejects(
      extractEnvTraversalPrefixes(homeFailEnv, "~/sub/../file.txt", "/work", false, ctx),
      /no home/,
    );

    // POSIX internal // collapse while preserving exact leading //
    assert.equal(normalizeEnvComparisonKey("/a//b///c/", false), "/a/b/c");
    assert.equal(normalizeEnvComparisonKey("//host//share/", false), "//host/share");
    assert.equal(normalizeEnvComparisonKey("//", false), "//");
    assert.equal(normalizeEnvComparisonKey("///", false), "/");
    assert.equal(envDisplayPath("/a//b", "/a/b", false), ".");
    assert.equal(envDisplayPath("/a//b/file.txt", "/a/b", false), "file.txt");
    assert.equal(envDisplayPath("//", "/", false), "//");
    assert.equal(envDisplayPath("//host//share", "//host/share/", false), ".");
  },
);

nodeTest(
  "checks abortSignal right before mutating writeFile, remove, edited move write, and renameFile",
  async (t) => {
    const { env, cwd, local, publications } = await setup(t);
    const target = join(cwd, "abort-write.txt");
    await writeFile(target, before);
    const origOpen = local.openBinaryReader.bind(local);
    const origInfo = local.fileInfo.bind(local);
    const origWrite = local.writeFile.bind(local);
    const origRemove = local.remove.bind(local);
    const origRename = local.renameFile.bind(local);

    // 1. Pre-writeFile guard: abort AFTER assertRegularFileCurrent finishes its post-read fileInfo;
    //    local.writeFile ignores abortSignal so missing the guard would actually write.
    let opens = 0;
    let writeCalls = 0;
    const writeAbort = new AbortController();
    local.openBinaryReader = async (path, opts, ctx) => {
      opens += 1;
      return origOpen(path, opts, ctx);
    };
    local.fileInfo = async (path, ctx) => {
      const result = await origInfo(path, ctx);
      if (path === target && opens === 2) {
        writeAbort.abort(new Error("abort before writeFile"));
      }
      return result;
    };
    local.writeFile = async (path, content, _ctx) => {
      writeCalls += 1;
      return origWrite(path, content, createDefaultEnvContext());
    };
    const editRes = await replaceTextInEnv(
      env,
      { files: [edit("abort-write.txt")] },
      { context: createDefaultEnvContext(writeAbort.signal) },
    );
    receipt(editRes, ["failed"], [], /abort before writeFile/);
    assert.equal(writeCalls, 0);
    assert.deepEqual(publications(), []);

    // 2. Pre-remove guard: abort AFTER commitPlan's delete inspectEntryInfo;
    //    local.remove ignores abortSignal so missing the guard would delete the file.
    local.openBinaryReader = origOpen;
    local.writeFile = origWrite;
    const delAbort = new AbortController();
    let delInfos = 0;
    let removeCalls = 0;
    local.fileInfo = async (path, ctx) => {
      const result = await origInfo(path, ctx);
      if (path === target) {
        delInfos += 1;
        if (delInfos === 3) {
          delAbort.abort(new Error("abort before remove"));
        }
      }
      return result;
    };
    local.remove = async (path, opts, _ctx) => {
      removeCalls += 1;
      return origRemove(path, opts, createDefaultEnvContext());
    };
    const delRes = await applyPatchInEnv(env, patch("*** Delete File: abort-write.txt"), false, {
      context: createDefaultEnvContext(delAbort.signal),
    });
    receipt(delRes, ["failed"], [], /abort before remove/);
    assert.equal(removeCalls, 0);
    assert.deepEqual(publications(), []);

    // 3. Pre-edited-move writeFile guard: abort AFTER parentChain's canonicalPath(cwd) completes
    //    (immediately before line 360 throwIfEnvAborted -> writeAndVerifyEditedMove);
    //    local.writeFile ignores abortSignal so missing the guard would overwrite the source.
    local.remove = origRemove;
    const origCanonical = local.canonicalPath.bind(local);
    const moveWriteAbort = new AbortController();
    let moveWriteCalls = 0;
    let sawMoveRead = false;
    local.openBinaryReader = async (path, opts, ctx) => {
      const reader = await origOpen(path, opts, ctx);
      if (path === target) {
        sawMoveRead = true;
      }
      return reader;
    };
    let moveParentCanonicals = 0;
    local.canonicalPath = async (path, ctx) => {
      const result = await origCanonical(path, ctx);
      if (sawMoveRead && path === cwd) {
        moveParentCanonicals += 1;
        if (moveParentCanonicals === 1) {
          moveWriteAbort.abort(new Error("abort before move writeFile"));
        }
      }
      return result;
    };
    local.fileInfo = origInfo;
    local.writeFile = async (path, content, _ctx) => {
      moveWriteCalls += 1;
      return origWrite(path, content, createDefaultEnvContext());
    };
    const moveWriteRes = await applyPatchInEnv(
      env,
      patch("*** Update File: abort-write.txt\n*** Move to: abort-move-dst.txt\n@@\n-old\n+new"),
      false,
      { context: createDefaultEnvContext(moveWriteAbort.signal) },
    );
    receipt(moveWriteRes, ["failed"], [], /abort before move writeFile/);
    assert.equal(moveWriteCalls, 0);
    assert.equal(await readFile(target, "utf8"), before);

    // 4. Pre-renameFile guard on edited move: abort AFTER writeAndVerifyEditedMove +
    //    assertMoveDestinationAbsent complete; local.renameFile ignores abortSignal so missing the
    //    guard would rename, while the guard skips rename and restores original source bytes cleanly.
    local.canonicalPath = origCanonical;
    local.openBinaryReader = origOpen;
    local.writeFile = origWrite;
    const dst = join(cwd, "abort-move-dst.txt");
    const moveRenameAbort = new AbortController();
    let wroteEditedSource = false;
    let renameCalls = 0;
    local.writeFile = async (path, content, ctx) => {
      if (path === target) {
        wroteEditedSource = true;
      }
      return origWrite(path, content, ctx);
    };
    local.fileInfo = async (path, ctx) => {
      const result = await origInfo(path, ctx);
      if (wroteEditedSource && path === dst) {
        moveRenameAbort.abort(new Error("abort before renameFile"));
      }
      return result;
    };
    local.renameFile = async (from, to, _ctx) => {
      renameCalls += 1;
      return origRename(from, to, createDefaultEnvContext());
    };
    const moveRes = await applyPatchInEnv(
      env,
      patch("*** Update File: abort-write.txt\n*** Move to: abort-move-dst.txt\n@@\n-old\n+new"),
      false,
      { context: createDefaultEnvContext(moveRenameAbort.signal) },
    );
    receipt(moveRes, ["failed"], [], /abort before renameFile/);
    assert.equal(renameCalls, 0);
    assert.equal(await readFile(target, "utf8"), before);
    assert.equal((await local.fileInfo(dst, createDefaultEnvContext())).ok, false);
  },
);

nodeTest(
  "restoreMoveSource inspects non-respelling destination on uncertain rename, flushes source parent on restore, and commitMove reports maybeCreatedDirectories",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const src = join(cwd, "src.txt");
    const dst = join(cwd, "dst.txt");
    await writeFile(src, before);
    let writeCount = 0;
    const origWrite = local.writeFile.bind(local);
    local.writeFile = async (path, content, ctx) => {
      writeCount += 1;
      return origWrite(path, content, ctx);
    };
    local.renameFile = async () => {
      await writeFile(dst, after);
      throw new Error("ambiguous rename after dst appeared");
    };
    const dstExists = await applyPatchInEnv(
      env,
      patch("*** Update File: src.txt\n*** Move to: dst.txt\n@@\n-old\n+new"),
    );
    receipt(dstExists, ["uncertain"], [], /exists after rename failure/);
    assert.equal(writeCount, 1);
    assert.equal(await readFile(src, "utf8"), after);
    assert.equal(await readFile(dst, "utf8"), after);

    // Source parent flushDir called on restore; not_supported is non-fatal, real error marks uncertain
    await rm(dst);
    await writeFile(src, before);
    const origFlushDir = local.flushDir.bind(local);
    let restoreFlushes = 0;
    local.writeFile = origWrite;
    local.renameFile = async () => ({
      ok: false,
      error: new FileError("permission_denied", "rename blocked"),
    });
    local.flushDir = async () => {
      restoreFlushes += 1;
      return { ok: false, error: new FileError("not_supported", "no dir sync") };
    };
    const restored = await applyPatchInEnv(
      env,
      patch("*** Update File: src.txt\n*** Move to: dst.txt\n@@\n-old\n+new"),
    );
    receipt(restored, ["failed"], [], /The original content of src\.txt is intact\./);
    assert.equal(restoreFlushes, 1);
    assert.equal(await readFile(src, "utf8"), before);

    local.flushDir = async () => ({
      ok: false,
      error: new FileError("permission_denied", "dir sync boom"),
    });
    const restoreFlushFail = await applyPatchInEnv(
      env,
      patch("*** Update File: src.txt\n*** Move to: dst.txt\n@@\n-old\n+new"),
    );
    receipt(restoreFlushFail, ["failed"], [], /The original content of src\.txt is intact\./);
    assert.match(restoreFlushFail.details.error ?? "", /dir sync boom/);
    const flushFailFile = restoreFlushFail.details.files[0];
    assert.ok(flushFailFile !== undefined);
    assert.equal(flushFailFile.warnings.length, 1);
    assert.match(flushFailFile.warnings[0] ?? "", /dir sync boom/);
    assert.equal(await readFile(src, "utf8"), before);

    // createDir failure appends "Destination directories may have been left in place" except not_found/not_supported
    local.flushDir = origFlushDir;
    local.createDir = async () => ({
      ok: false,
      error: new FileError("permission_denied", "mkdir failed midway"),
    });
    const maybeDirs = await applyPatchInEnv(
      env,
      patch("*** Update File: src.txt\n*** Move to: a/b/dst.txt"),
    );
    receipt(maybeDirs, ["failed"], [], /Destination directories may have been left in place:/);

    local.createDir = async () => ({
      ok: false,
      error: new FileError("not_supported", "mkdir unsupported"),
    });
    const noMaybeDirs = await applyPatchInEnv(
      env,
      patch("*** Update File: src.txt\n*** Move to: a/b/dst.txt"),
    );
    receipt(noMaybeDirs, ["failed"], [], /mkdir unsupported/);
    assert.doesNotMatch(noMaybeDirs.details.error ?? "", /left in place/);
  },
);

nodeTest(
  "assertValidTraversalPrefixes catches lexical removed symlink ancestors even when absolutePath resolves symlinks and memoizes shared prefixes",
  async (t) => {
    const { cwd, local } = await setup(t);
    const realDir = join(cwd, "real");
    await mkdir(join(realDir, "sub"), { recursive: true });
    await writeFile(join(realDir, "file.txt"), before);
    await symlink(realDir, join(cwd, "link"));
    const resolvingEnv = overrideEnv(local, {
      absolutePath: async (raw, ctx) => {
        const base = await local.absolutePath(raw, ctx);
        if (!base.ok) {
          return base;
        }
        if (base.value.startsWith(join(cwd, "link", ""))) {
          return { ok: true, value: join(realDir, base.value.slice(join(cwd, "link", "").length)) };
        }
        return base;
      },
    });
    const conflict = await applyPatchInEnv(
      resolvingEnv,
      patch("*** Delete File: link\n*** Update File: link/sub/../file.txt\n@@\n-old\n+new"),
    );
    receipt(conflict, ["failed", "failed"], [], /conflict through path traversal prefix/);

    // Memoize repeated traversal prefixes across files
    await mkdir(join(cwd, "shared"));
    await writeFile(join(cwd, "p1.txt"), before);
    await writeFile(join(cwd, "p2.txt"), before);
    await writeFile(join(cwd, "p3.txt"), before);
    let sharedStatCalls = 0;
    const sharedDir = join(cwd, "shared");
    const memoEnv = overrideEnv(local, {
      fileInfo: async (path, ctx) => {
        if (path === sharedDir) {
          sharedStatCalls += 1;
        }
        return local.fileInfo(path, ctx);
      },
    });
    const memoized = await replaceTextInEnv(memoEnv, {
      files: [edit("shared/../p1.txt"), edit("shared/../p2.txt"), edit("shared/../p3.txt")],
    });
    receipt(
      memoized,
      ["applied", "applied", "applied"],
      [join(cwd, "p1.txt"), join(cwd, "p2.txt"), join(cwd, "p3.txt")],
    );
    assert.equal(sharedStatCalls, 2);
  },
);

nodeTest(
  "pre-checks utf8ByteLength before encodeUtf8, reuses snapshot bytes when unchanged, records bytesBefore accurately, and rejects oversized info before openBinaryReader",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const oversized = "x".repeat(MAX_ENV_FILE_BYTES + 1);
    const encodeDescriptor = Object.getOwnPropertyDescriptor(TextEncoder.prototype, "encode");
    const origEncode: unknown = encodeDescriptor?.value;
    let encodeCalls = 0;
    Object.defineProperty(TextEncoder.prototype, "encode", {
      configurable: true,
      writable: true,
      value(this: unknown, input?: string): unknown {
        encodeCalls += 1;
        return typeof origEncode === "function"
          ? Reflect.apply(origEncode, this, [input])
          : new Uint8Array(0);
      },
    });
    try {
      assert.throws(
        () => encodeBoundedOutput(oversized, "Output", "big.txt"),
        /16777216-byte limit/,
      );
      assert.equal(encodeCalls, 0);
      const snap = new Uint8Array([97, 98, 99]);
      const reused = encodeBoundedOutput("abc", "Output", "same.txt", { text: "abc", bytes: snap });
      assert.equal(reused.unchanged, true);
      assert.equal(reused.bytes, snap);
      assert.equal(encodeCalls, 0);
    } finally {
      if (encodeDescriptor !== undefined) {
        Object.defineProperty(TextEncoder.prototype, "encode", encodeDescriptor);
      }
    }

    // bytesBefore on existing-file create failure and oversized file without openBinaryReader
    const existing = join(cwd, "exists.txt");
    await writeFile(existing, before);
    const createExists = await writeFilesInEnv(env, {
      files: [{ path: "exists.txt", content: "new\n", mode: "create" }],
    });
    receipt(createExists, ["failed"], [], /now exists/);
    assert.equal(createExists.details.files[0]?.bytesBefore, Buffer.byteLength(before));

    let openedOversized = 0;
    const oversizedEnv = overrideEnv(local, {
      fileInfo: async (path, ctx) => {
        if (path === existing) {
          return {
            ok: true,
            value: {
              name: "exists.txt",
              path,
              kind: "file",
              size: MAX_ENV_FILE_BYTES + 5,
              mtimeMs: 1,
            },
          };
        }
        return local.fileInfo(path, ctx);
      },
      openBinaryReader: async (path, opts, ctx) => {
        openedOversized += 1;
        return local.openBinaryReader(path, opts, ctx);
      },
    });
    const oversizedEdit = await replaceTextInEnv(oversizedEnv, { files: [edit("exists.txt")] });
    receipt(oversizedEdit, ["failed"], [], /16777216-byte limit/);
    assert.equal(openedOversized, 0);
    assert.equal(oversizedEdit.details.files[0]?.bytesBefore, MAX_ENV_FILE_BYTES + 5);

    const oversizedMove = await applyPatchInEnv(
      oversizedEnv,
      patch("*** Update File: exists.txt\n*** Move to: moved.txt\n@@\n-old\n+new"),
    );
    receipt(oversizedMove, ["failed"], [], /16777216-byte limit/);
    assert.equal(openedOversized, 0);

    // Directory delete/move must NOT report directory inode size as bytesBefore
    await mkdir(join(cwd, "adir"));
    const dirDel = await applyPatchInEnv(env, patch("*** Delete File: adir"));
    receipt(dirDel, ["failed"], [], /Cannot delete directory/);
    assert.equal(dirDel.details.files[0]?.bytesBefore, undefined);

    const dirMove = await applyPatchInEnv(env, patch("*** Update File: adir\n*** Move to: adir2"));
    receipt(dirMove, ["failed"], [], /Cannot move directory/);
    assert.equal(dirMove.details.files[0]?.bytesBefore, undefined);
  },
);

nodeTest(
  "skips fallback absolutePath on daemon FileError(aborted), stops assertNoRemovedAncestors before root, and windows resolveMutationEntry and resolveFallbackPaths",
  async (t) => {
    const { cwd, local } = await setup(t);
    const absSeen: string[] = [];
    const daemonAbortEnv = overrideEnv(local, {
      absolutePath: async (raw) => {
        absSeen.push(raw);
        if (raw === "f0.txt") {
          return { ok: false, error: new FileError("aborted", "daemon aborted") };
        }
        return { ok: true, value: join(cwd, raw) };
      },
    });
    const aborted = await writeFilesInEnv(daemonAbortEnv, {
      files: Array.from({ length: 8 }, (_, i) => ({
        path: `f${i}.txt`,
        content: "x",
        mode: "create" as const,
      })),
    });
    receipt(
      aborted,
      Array.from({ length: 8 }, () => "unattempted"),
      [],
      /daemon aborted/,
    );
    assert.equal(
      absSeen.some((p) => /^f[4-7]\.txt$/u.test(p)),
      false,
    );

    // assertNoRemovedAncestors never queries filesystem root ("/"), and resolveCanonicalEnvPath("/") never calls listDir("/")
    await writeFile(join(cwd, "del.txt"), before);
    await writeFile(join(cwd, "keep.txt"), before);
    const rootOps: string[] = [];
    let rootListDirCalls = 0;
    const rootGuardEnv = overrideEnv(local, {
      fileInfo: async (path, ctx) => {
        if (path === "/") {
          rootOps.push("fileInfo:/");
        }
        return local.fileInfo(path, ctx);
      },
      canonicalPath: async (path, ctx) => {
        if (path === "/") {
          rootOps.push("canonicalPath:/");
        }
        return local.canonicalPath(path, ctx);
      },
      listDir: async (path, ctx) => {
        if (path === "/") {
          rootListDirCalls += 1;
          rootOps.push("listDir:/");
        }
        return local.listDir(path, ctx);
      },
    });
    const delAndEdit = await applyPatchInEnv(
      rootGuardEnv,
      patch("*** Delete File: del.txt\n*** Update File: keep.txt\n@@\n-old\n+new"),
    );
    receipt(delAndEdit, ["applied", "applied"], [join(cwd, "del.txt"), join(cwd, "keep.txt")]);
    assert.deepEqual(rootOps, []);

    await resolveCanonicalEnvPath(rootGuardEnv, "/", createDefaultEnvContext(), new Map());
    assert.equal(rootListDirCalls, 0);

    // Concurrency windowing on resolveMutationEntry & resolveFallbackPaths (max 4, stop before window 1)
    let activeAbs = 0;
    let peakAbs = 0;
    const windowEnv = overrideEnv(local, {
      absolutePath: async (raw, ctx) => {
        activeAbs += 1;
        peakAbs = Math.max(peakAbs, activeAbs);
        await delay(10);
        try {
          return await local.absolutePath(raw, ctx);
        } finally {
          activeAbs -= 1;
        }
      },
    });
    const badBatch = await runEnvToolExecution(
      "replace_text",
      { files: Array.from({ length: 10 }, (_, i) => ({ path: `w${i}.txt`, edits: null })) },
      { env: windowEnv },
    );
    assert.equal(badBatch.isError, true);
    assert.ok(peakAbs <= 4, `expected fallback absolutePath concurrency <= 4, got ${peakAbs}`);
    assert.ok(peakAbs >= 2, `expected parallel fallback windowing, got ${peakAbs}`);
  },
);

nodeTest(
  "preserves Original name label on thrown listDir, falls back to summary on whitespace output, formats indexed errors cleanly, and checks sameFileInfo for respelling",
  async (t) => {
    const { env, local } = await setup(t);
    assert.equal(formatIndexedNoWriteError(0, new Error("")), "files[0]: No changes were written.");
    assert.equal(
      formatIndexedNoWriteError(1, new Error("No changes were written.")),
      "files[1]: No changes were written.",
    );
    assert.equal(
      formatIndexedNoWriteError(2, new Error("Bad path. No changes were written. Extra")),
      "files[2]: Bad path. Extra. No changes were written.",
    );

    // Whitespace-only formatted text falls back to structuredOutput.summary
    const blankToolErr = await runEnvToolExecution(
      "apply_patch",
      {
        input: patch("*** Add File: blank.txt\n+x"),
        get preview(): boolean {
          throw new Error("   ");
        },
      },
      { env },
    );
    assert.equal(blankToolErr.isError, true);
    assert.equal(blankToolErr.output[0]?.text, blankToolErr.structuredOutput.summary);
    assert.ok(blankToolErr.structuredOutput.summary.trim().length > 0);

    // Thrown listDir in assertOriginalRespellingNameIntact preserves "Original name ... could not be verified"
    const dir = "/mnt/RespellThrow";
    const srcPath = `${dir}/src.txt`;
    const dstPath = `${dir}/SRC.txt`;
    const srcBytes = new TextEncoder().encode(before);
    let currentBytes = srcBytes;
    const infoObj = () => ({
      name: "src.txt",
      path: srcPath,
      kind: "file" as const,
      size: currentBytes.byteLength,
      mtimeMs: 1,
      mode: 0o644,
    });
    const respellThrowEnv = overrideEnv(local, {
      id: "mock:respell-throw",
      os: "linux",
      cwd: dir,
      absolutePath: async (raw) => ({ ok: true, value: `${dir}/${raw}` }),
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === dir) {
          return {
            ok: true,
            value: { name: "RespellThrow", path: dir, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path === srcPath || path === dstPath) {
          return { ok: true, value: infoObj() };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({ ok: true, value: path === dstPath ? srcPath : path }),
      openBinaryReader: async () => {
        const snap = currentBytes;
        const info = infoObj();
        return {
          ok: true,
          value: {
            info: async () => ({ ok: true, value: info }),
            read: async (offset, length) => ({
              ok: true,
              value: snap.subarray(offset, offset + length),
            }),
            close: async () => undefined,
          },
        };
      },
      writeFile: async (_p, content) => {
        currentBytes =
          typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content);
        return { ok: true, value: undefined };
      },
      flushFile: async () => ({ ok: true, value: undefined }),
      flushDir: async () => ({ ok: true, value: undefined }),
      renameFile: async () => {
        throw new Error("rename dropped");
      },
      listDir: async () => {
        throw new Error("listDir exploded");
      },
    });
    const thrownList = await applyPatchInEnv(
      respellThrowEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt\n@@\n-old\n+new"),
    );
    receipt(
      thrownList,
      ["uncertain"],
      [],
      /Original name src\.txt could not be verified: listDir exploded/,
    );

    // planMoveEntry rejects respelling when sameFileInfo(entry, dstInfo) is false
    const mismatchInfoEnv = overrideEnv(respellThrowEnv, {
      id: "mock:respell-mismatch",
      fileInfo: async (path) => {
        if (path === dir) {
          return {
            ok: true,
            value: { name: "RespellThrow", path: dir, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path === srcPath) {
          return { ok: true, value: { ...infoObj(), mtimeMs: 1 } };
        }
        if (path === dstPath) {
          return { ok: true, value: { ...infoObj(), mtimeMs: 999 } };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
    });
    const mismatched = await applyPatchInEnv(
      mismatchInfoEnv,
      patch("*** Update File: src.txt\n*** Move to: SRC.txt"),
    );
    receipt(mismatched, ["failed"], [], /Move destination already exists/);
  },
);

nodeTest(
  "queue refreshes on uncontended retry without host, propagates aborted from resolvePathKeys inspectEntryInfo, and normalizes/deduplicates hostPaths",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const target = join(cwd, "retry.txt");
    await writeFile(target, before);
    let resolveCount = 0;
    const retried = await withEnvRefreshedLocks(
      env,
      async () => {
        resolveCount += 1;
        return {
          state: resolveCount,
          pathKeys: resolveCount === 1 ? [target] : [`${target}:v2`],
          needsCreateLock: false,
        };
      },
      async (state) => state,
      createDefaultEnvContext(),
    );
    // Simulate contention on attempt 0 to trigger attempt 1 uncontended refresh without host
    resolveCount = 0;
    let markHolderEntered = () => {};
    const holderEntered = new Promise<void>((done) => {
      markHolderEntered = done;
    });
    let releaseFirst = () => {};
    const firstGate = new Promise<void>((done) => {
      releaseFirst = done;
    });
    const holder = withEnvMutationQueue(env, [target], async () => {
      markHolderEntered();
      await firstGate;
    });
    await holderEntered;
    const contender = withEnvRefreshedLocks(
      env,
      async () => {
        resolveCount += 1;
        return {
          state: resolveCount,
          pathKeys: resolveCount === 1 ? [target] : [`${target}:retargeted`],
          needsCreateLock: false,
        };
      },
      async (state) => state,
      createDefaultEnvContext(),
    );
    await delay(10);
    releaseFirst();
    await holder;
    const finalState = await contender;
    assert.equal(retried, 1);
    assert.equal(finalState, 3);
    assert.equal(resolveCount, 3);

    // resolvePathKeys propagates FileError("aborted") from fallback inspectEntryInfo
    // Call 1 returns a dangling symlink so resolveCanonicalEnvPath throws dangling-symlink error;
    // call 2 (inside resolvePathKeys catch fallback inspectEntryInfo) returns FileError("aborted").
    let inspectCalls = 0;
    const abortInspectEnv = overrideEnv(local, {
      id: "mock:abort-inspect",
      fileInfo: async (path) => {
        inspectCalls += 1;
        if (inspectCalls === 1) {
          return {
            ok: true,
            value: { name: "a.txt", path, kind: "symlink", size: 0, mtimeMs: 0 },
          };
        }
        return { ok: false, error: new FileError("aborted", "fallback inspect canceled") };
      },
      canonicalPath: async () => ({ ok: false, error: new FileError("not_found", "dangling") }),
    });
    await assert.rejects(
      withEnvMutationQueue(abortInspectEnv, [target], async () => "never"),
      /fallback inspect canceled/,
    );
    assert.equal(inspectCalls, 2);

    // hostPaths deduplication preserving first-seen order and normalized locksCover comparison
    const seenHostPaths: string[][] = [];
    const hostQueue: HostFileMutationQueues = async (_e, paths, fn) => {
      seenHostPaths.push([...paths]);
      return fn();
    };
    let hostAttempt = 0;
    await withEnvRefreshedLocks(
      overrideEnv(local, { os: "win32", cwd: "C:\\Work" }),
      async () => {
        hostAttempt += 1;
        return {
          state: hostAttempt,
          pathKeys: ["c:\\work\\b.txt", "c:\\work\\a.txt"],
          hostPaths:
            hostAttempt === 1
              ? ["C:\\Work\\b.txt", "c:/work/b.txt", "C:\\Work\\a.txt"]
              : ["c:/work/b.txt", "C:/Work/a.txt"],
          needsCreateLock: false,
        };
      },
      async (state) => state,
      createDefaultEnvContext(),
      hostQueue,
    );
    assert.deepEqual(seenHostPaths, [["C:\\Work\\b.txt", "C:\\Work\\a.txt"]]);
  },
);

nodeTest(
  "fs-io catches atomic rename mid-read, propagates aborted in readErrorForOpen, validates reader size/abort, deduplicates flushDirectories, and short-circuits empty bytesEqual",
  async (t) => {
    const { cwd, local } = await setup(t);
    // bytesEqual empty fast path avoids Buffer.from
    const origBuffer = globalThis.Buffer;
    let emptyBufferCalls = 0;
    const origFrom = origBuffer.from.bind(origBuffer);
    Reflect.set(
      globalThis,
      "Buffer",
      new Proxy(origBuffer, {
        get(target, prop): unknown {
          if (prop === "from") {
            return (...args: Parameters<typeof origBuffer.from>) => {
              emptyBufferCalls += 1;
              return origFrom(...args);
            };
          }
          return Reflect.get(target, prop);
        },
      }),
    );
    try {
      assert.equal(bytesEqual(new Uint8Array(0), new Uint8Array(0)), true);
      assert.equal(emptyBufferCalls, 0);
    } finally {
      Reflect.set(globalThis, "Buffer", origBuffer);
    }

    // Atomic rename replacement mid-read caught by post-read env.fileInfo
    const target = join(cwd, "atomic.txt");
    await writeFile(target, before);
    const replacement = join(cwd, "replacement.txt");
    await writeFile(replacement, "replaced with different size!\n");
    const renameMidReadEnv = overrideEnv(local, {
      openBinaryReader: async (path, opts, ctx) => {
        const opened = await local.openBinaryReader(path, opts, ctx);
        if (!opened.ok) {
          return opened;
        }
        return {
          ok: true,
          value: {
            info: (c) => opened.value.info(c),
            read: async (offset, length, c) => {
              const chunk = await opened.value.read(offset, length, c);
              await local.renameFile(replacement, target, c);
              return chunk;
            },
            close: (c) => opened.value.close(c),
          },
        };
      },
    });
    await assert.rejects(
      readRegularFileBytes(renameMidReadEnv, target, "atomic.txt", createDefaultEnvContext()),
      /File changed while it was being read/,
    );

    // readErrorForOpen propagates FileError("aborted") from diagnostic env.fileInfo
    const openAbortEnv = overrideEnv(local, {
      openBinaryReader: async () => ({ ok: false, error: new FileError("invalid", "open err") }),
      fileInfo: async () => ({ ok: false, error: new FileError("aborted", "diag aborted") }),
    });
    await assert.rejects(
      readRegularFileBytes(openAbortEnv, target, "atomic.txt", createDefaultEnvContext()),
      /diag aborted/,
    );

    // Pre-aborted signal skips openBinaryReader; invalid negative/NaN size rejected
    const preAborted = new AbortController();
    preAborted.abort(new Error("pre-aborted read"));
    let openCalled = false;
    const preAbortEnv = overrideEnv(local, {
      openBinaryReader: async () => {
        openCalled = true;
        return { ok: false, error: new FileError("not_found", "nope") };
      },
    });
    await assert.rejects(
      readRegularFileBytes(
        preAbortEnv,
        target,
        "atomic.txt",
        createDefaultEnvContext(preAborted.signal),
      ),
      /pre-aborted read/,
    );
    assert.equal(openCalled, false);

    for (const badSize of [-1, Number.NaN, 1.5]) {
      const badSizeEnv = overrideEnv(local, {
        openBinaryReader: async (path) => ({
          ok: true,
          value: {
            info: async () => ({
              ok: true,
              value: { name: "atomic.txt", path, kind: "file", size: badSize, mtimeMs: 1 },
            }),
            read: async () => ({ ok: true, value: new Uint8Array(0) }),
            close: async () => undefined,
          },
        }),
      });
      await assert.rejects(
        readRegularFileBytes(badSizeEnv, target, "atomic.txt", createDefaultEnvContext()),
        /Invalid file size/,
      );
    }

    // Single-chunk fast path checks abortSignal after read
    const chunkAbort = new AbortController();
    const chunkAbortEnv = overrideEnv(local, {
      openBinaryReader: async (path) => ({
        ok: true,
        value: {
          info: async () => ({
            ok: true,
            value: { name: "atomic.txt", path, kind: "file", size: 3, mtimeMs: 1 },
          }),
          read: async () => {
            chunkAbort.abort(new Error("aborted on single chunk"));
            return { ok: true, value: new Uint8Array([1, 2, 3]) };
          },
          close: async () => undefined,
        },
      }),
    });
    await assert.rejects(
      readRegularFileBytes(
        chunkAbortEnv,
        target,
        "atomic.txt",
        createDefaultEnvContext(chunkAbort.signal),
      ),
      /aborted on single chunk/,
    );

    // flushDirectories deduplicates normalized POSIX and Windows directory spellings
    const flushedPosix: string[] = [];
    const posixFlushEnv = overrideEnv(local, {
      os: "linux",
      flushDir: async (dirPath) => {
        flushedPosix.push(dirPath);
        return { ok: true, value: undefined };
      },
    });
    await flushDirectories(
      posixFlushEnv,
      ["/dir", "/dir/", "/dir//"],
      ["/dir/a"],
      "a",
      createDefaultEnvContext(),
      false,
    );
    assert.deepEqual(flushedPosix, ["/dir"]);

    const flushedWin: string[] = [];
    const winFlushEnv = overrideEnv(local, {
      os: "win32",
      flushDir: async (dirPath) => {
        flushedWin.push(dirPath);
        return { ok: true, value: undefined };
      },
    });
    await flushDirectories(
      winFlushEnv,
      ["C:\\Dir", "C:/Dir", "c:\\dir\\"],
      ["C:\\Dir\\a"],
      "a",
      createDefaultEnvContext(),
      true,
    );
    assert.deepEqual(flushedWin, ["C:\\Dir"]);
  },
);

nodeTest(
  "paths probeCaseFold avoids caching false on vanished or symlink entries, listChildFold iterates past inconclusive children, isolates shared probe abort, folds dirs, and NFC-normalizes darwin",
  async (t) => {
    const { local } = await setup(t);
    const dir = "/mnt/ProbeVol";
    const dirInfo = {
      name: "ProbeVol",
      path: dir,
      kind: "directory" as const,
      size: 0,
      mtimeMs: 0,
    };
    const ctx = createDefaultEnvContext();

    // 1. Vanished existing entry during probeCaseFold does not poison cache with false
    let existingFetches = 0;
    const vanishEnv = overrideEnv(local, {
      id: "mock:vanish-probe",
      os: "linux",
      cwd: dir,
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === dir) {
          return { ok: true, value: dirInfo };
        }
        if (path === `${dir}/Foo`) {
          existingFetches += 1;
          return existingFetches === 1
            ? { ok: true, value: { name: "Foo", path, kind: "file", size: 1, mtimeMs: 1 } }
            : { ok: false, error: new FileError("not_found", "vanished") };
        }
        if (path === `${dir}/foo`) {
          return { ok: true, value: { name: "foo", path, kind: "file", size: 1, mtimeMs: 1 } };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({ ok: true, value: path }),
    });
    const vanishCache = new Map<string, boolean>();
    await resolveCanonicalEnvPath(vanishEnv, `${dir}/Foo`, ctx, vanishCache);
    assert.equal(vanishCache.has(dir), false);

    // 2. Both probeInfo and existingInfo symlinks -> inconclusive (not cached false)
    const symProbeEnv = overrideEnv(local, {
      id: "mock:sym-probe",
      os: "linux",
      cwd: dir,
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === dir) {
          return { ok: true, value: dirInfo };
        }
        if (path === `${dir}/Link` || path === `${dir}/link`) {
          return { ok: true, value: { name: "Link", path, kind: "symlink", size: 1, mtimeMs: 1 } };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({ ok: true, value: path }),
    });
    const symCache = new Map<string, boolean>();
    await resolveCanonicalEnvPath(symProbeEnv, `${dir}/Link`, ctx, symCache);
    assert.equal(symCache.has(dir), false);

    // 3. listChildFold iterates past inconclusive first ASCII child to conclusive second child
    const listRetryEnv = overrideEnv(local, {
      id: "mock:list-retry",
      os: "linux",
      cwd: dir,
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === dir) {
          return { ok: true, value: dirInfo };
        }
        if (path === `${dir}/alpha`) {
          return { ok: false, error: new FileError("permission_denied", "inconclusive") };
        }
        if (path === `${dir}/Beta` || path === `${dir}/beta`) {
          return {
            ok: true,
            value: { name: "Beta", path: `${dir}/Beta`, kind: "file", size: 1, mtimeMs: 1 },
          };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({
        ok: true,
        value: path === `${dir}/beta` ? `${dir}/Beta` : path,
      }),
      listDir: async () => ({
        ok: true,
        value: [
          { name: "Alpha", path: `${dir}/Alpha`, kind: "file", size: 1, mtimeMs: 1 },
          { name: "Beta", path: `${dir}/Beta`, kind: "file", size: 1, mtimeMs: 1 },
        ],
      }),
    });
    const listCache = new Map<string, boolean>();
    const listRes = await resolveCanonicalEnvPath(listRetryEnv, `${dir}/New.txt`, ctx, listCache);
    assert.equal(listRes.caseInsensitive, true);
    assert.equal(listCache.get(dir), true);

    // 4. Shared in-flight fold probe isolates AbortSignal between peer callers
    let releaseFirstProbe = () => {};
    const firstProbeGate = new Promise<void>((done) => {
      releaseFirstProbe = done;
    });
    let probeCalls = 0;
    const sharedAbortEnv = overrideEnv(listRetryEnv, {
      id: "mock:shared-abort",
      fileInfo: async (path, callCtx) => {
        if (path === `${dir}/beta`) {
          probeCalls += 1;
          if (probeCalls === 1) {
            await firstProbeGate;
            if (callCtx.abortSignal?.aborted === true) {
              return { ok: false, error: new FileError("aborted", "peer A aborted") };
            }
          }
        }
        return listRetryEnv.fileInfo(path, callCtx);
      },
    });
    const sharedCache = new Map<string, boolean>();
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const pA = resolveCanonicalEnvPath(
      sharedAbortEnv,
      `${dir}/Beta`,
      createDefaultEnvContext(ctrlA.signal),
      sharedCache,
    );
    await delay(5);
    const pB = resolveCanonicalEnvPath(
      sharedAbortEnv,
      `${dir}/Beta`,
      createDefaultEnvContext(ctrlB.signal),
      sharedCache,
    );
    ctrlA.abort(new Error("caller A canceled"));
    releaseFirstProbe();
    await assert.rejects(pA, /peer A aborted|caller A canceled/);
    const resB = await pB;
    assert.equal(resB.caseInsensitive, true);
    assert.equal(probeCalls, 2);

    // 5. buildTargetKey folds existing directory name on case-insensitive POSIX (keeping parentKey unfolded)
    const dirFoldEnv = overrideEnv(local, {
      id: "mock:dir-fold",
      os: "linux",
      cwd: "/mnt",
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === "/mnt/Disk") {
          return {
            ok: true,
            value: { name: "Disk", path, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path === "/mnt/Disk/Sub" || path === "/mnt/Disk/sub") {
          return { ok: true, value: { name: "Sub", path, kind: "directory", size: 0, mtimeMs: 0 } };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({
        ok: true,
        value: path === "/mnt/Disk/sub" ? "/mnt/Disk/Sub" : path,
      }),
    });
    const dirFoldCache = new Map<string, boolean>();
    const subUpper = await resolveCanonicalEnvPath(dirFoldEnv, "/mnt/Disk/Sub", ctx, dirFoldCache);
    assert.equal(subUpper.targetKey, "/mnt/Disk/sub");

    // 6. Darwin NFC normalization on case-sensitive POSIX volume
    const nfc = "caf\u00e9.txt";
    const nfd = "cafe\u0301.txt";
    const darwinSensEnv = overrideEnv(local, {
      id: "mock:darwin-sens",
      os: "darwin",
      cwd: dir,
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === dir) {
          return { ok: true, value: dirInfo };
        }
        if (path === `${dir}/${nfc}` || path === `${dir}/${nfd}`) {
          return { ok: true, value: { name: nfc, path, kind: "file", size: 1, mtimeMs: 1 } };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({ ok: true, value: path }),
    });
    const dCache = new Map<string, boolean>();
    const kNfc = await resolveCanonicalEnvPath(darwinSensEnv, `${dir}/${nfc}`, ctx, dCache);
    const kNfd = await resolveCanonicalEnvPath(darwinSensEnv, `${dir}/${nfd}`, ctx, dCache);
    assert.equal(kNfc.caseInsensitive, false);
    assert.equal(kNfc.targetKey, kNfd.targetKey);
  },
);

nodeTest(
  "parentChain rejects retargeted ancestor directory symlink before create or move publication",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const dirA = join(cwd, "a", "deep");
    const dirB = join(cwd, "b", "deep");
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    const alias = join(cwd, "alias");
    await symlink(join(cwd, "a"), alias);

    // 1. Retarget alias -> b right before create publish calls parentChain
    let deepChecks = 0;
    let retargeted = false;
    const origInfo = local.fileInfo.bind(local);
    local.fileInfo = async (path, ctx) => {
      if (path === join(alias, "deep")) {
        deepChecks += 1;
        if (!retargeted && deepChecks === 2) {
          retargeted = true;
          await rm(alias);
          await symlink(join(cwd, "b"), alias);
        }
      }
      return origInfo(path, ctx);
    };
    const createRes = await writeFilesInEnv(env, {
      files: [{ path: "alias/deep/new.txt", content: "secret\n", mode: "create" }],
    });
    receipt(createRes, ["failed"], [], /Parent path changed on disk/);
    assert.equal((await origInfo(join(dirB, "new.txt"), createDefaultEnvContext())).ok, false);
    assert.equal((await origInfo(join(dirA, "new.txt"), createDefaultEnvContext())).ok, false);

    // 2. Retarget alias -> b right before move publish calls parentChain
    await rm(alias);
    await symlink(join(cwd, "a"), alias);
    await writeFile(join(cwd, "src.txt"), before);
    deepChecks = 0;
    retargeted = false;
    const moveRes = await applyPatchInEnv(
      env,
      patch("*** Update File: src.txt\n*** Move to: alias/deep/moved.txt"),
    );
    receipt(moveRes, ["failed"], [], /Parent path changed on disk/);
    assert.equal((await origInfo(join(dirB, "moved.txt"), createDefaultEnvContext())).ok, false);
    assert.equal(await readFile(join(cwd, "src.txt"), "utf8"), before);
  },
);

nodeTest(
  "hostFileMutationQueues stays held until inherited LockFrame child claims drain",
  async (t) => {
    const { cwd, local } = await setup(t);
    const target = join(cwd, "shared.txt");
    await writeFile(target, before);

    // Strict exclusive host queue tracking active occupancy
    let hostTail = Promise.resolve();
    const events: string[] = [];
    const hostQueue: HostFileMutationQueues = async (_env, _paths, fn) => {
      const prev = hostTail;
      let release = () => {};
      hostTail = new Promise<void>((done) => {
        release = done;
      });
      await prev;
      try {
        return await fn();
      } finally {
        release();
      }
    };

    let releaseChild = () => {};
    const childGate = new Promise<void>((done) => {
      releaseChild = done;
    });
    let childStarted = () => {};
    const childRunning = new Promise<void>((done) => {
      childStarted = done;
    });

    let childDone: Promise<void> | undefined;
    const parentDone = withEnvRefreshedLocks(
      local,
      async () => ({
        state: undefined,
        pathKeys: [target],
        hostPaths: [target],
        needsCreateLock: false,
      }),
      async (_state, scopedContext) => {
        events.push("parent-enter");
        // Launch unawaited inherited child claim on scopedContext before parent returns
        childDone = withEnvMutationQueue(
          local,
          [target],
          async () => {
            events.push("child-enter");
            childStarted();
            await childGate;
            events.push("child-exit");
          },
          scopedContext,
        );
        await childRunning;
        events.push("parent-return");
      },
      createDefaultEnvContext(),
      hostQueue,
    );

    // Wait briefly so parent callback has returned and is draining the inherited child
    await delay(15);
    let hostWriterStarted = false;
    const hostWriter = hostQueue(
      local,
      [target],
      async () => {
        hostWriterStarted = true;
        events.push("unwrapped-host-writer");
      },
      createDefaultEnvContext(),
    );
    await delay(15);
    assert.equal(hostWriterStarted, false);
    releaseChild();
    await Promise.all([parentDone, childDone, hostWriter]);
    assert.deepEqual(events, [
      "parent-enter",
      "child-enter",
      "parent-return",
      "child-exit",
      "unwrapped-host-writer",
    ]);
  },
);

nodeTest(
  "daemon FileError(aborted) fails fast without waiting on gated siblings or being masked by permission_denied",
  async (t) => {
    const { cwd, local } = await setup(t);
    let fallbackLookups = 0;
    let releaseGated = () => {};
    const gated = new Promise<void>((done) => {
      releaseGated = done;
    });

    // 1. resolveMutationEntries: window 1 has a.txt (permission_denied), b.txt (daemon aborted),
    //    c.txt (gated forever), d.txt; window 2 has e.txt (must never be looked up by window 2 or fallback).
    const entryEnv = overrideEnv(local, {
      id: "mock:daemon-abort-entries",
      absolutePath: async (raw, ctx) => {
        if (raw === "a.txt") {
          return { ok: false, error: new FileError("permission_denied", "denied a") };
        }
        if (raw === "b.txt") {
          return { ok: false, error: new FileError("aborted", "daemon aborted b") };
        }
        if (raw === "c.txt") {
          await gated;
          return local.absolutePath(raw, ctx);
        }
        if (raw === "e.txt") {
          fallbackLookups += 1;
        }
        return local.absolutePath(raw, ctx);
      },
    });
    const entryRes = await replaceTextInEnv(entryEnv, {
      files: [edit("a.txt"), edit("b.txt"), edit("c.txt"), edit("d.txt"), edit("e.txt")],
    });
    receipt(
      entryRes,
      ["unattempted", "unattempted", "unattempted", "unattempted", "unattempted"],
      [],
      /daemon aborted b/,
    );
    assert.doesNotMatch(entryRes.details.error ?? "", /denied a/);
    assert.equal(fallbackLookups, 0);
    releaseGated();

    // 2. resolveBatch: file 0 permission_denied, file 1 daemon aborted, file 2 gated
    let releaseBatchGate = () => {};
    const batchGate = new Promise<void>((done) => {
      releaseBatchGate = done;
    });
    const batchEnv = overrideEnv(local, {
      id: "mock:daemon-abort-batch",
      fileInfo: async (path, ctx) => {
        if (path === join(cwd, "a.txt")) {
          return { ok: false, error: new FileError("permission_denied", "denied info a") };
        }
        if (path === join(cwd, "b.txt")) {
          return { ok: false, error: new FileError("aborted", "daemon info aborted b") };
        }
        if (path === join(cwd, "c.txt")) {
          await batchGate;
          return local.fileInfo(path, ctx);
        }
        return local.fileInfo(path, ctx);
      },
    });
    const batchRes = await replaceTextInEnv(batchEnv, {
      files: [edit("a.txt"), edit("b.txt"), edit("c.txt")],
    });
    receipt(batchRes, ["unattempted", "unattempted", "unattempted"], [], /daemon info aborted b/);
    assert.doesNotMatch(batchRes.details.error ?? "", /denied info a/);
    releaseBatchGate();
  },
);

nodeTest(
  "paths: transient fold failure never poisons concurrent missing targets and mount probe never falls back to parent dir",
  async (t) => {
    const { local } = await setup(t);
    const ctx = createDefaultEnvContext();

    // 1. Transient failure on existing file's fold probe must not cause concurrent missing Foo/foo
    //    targets to inherit false and bypass case-insensitive duplicate detection.
    const dir = "/mnt/ci";
    let releaseProbe = () => {};
    const probeGate = new Promise<void>((done) => {
      releaseProbe = done;
    });
    let alphaProbeAttempts = 0;
    const ciEnv = overrideEnv(local, {
      id: "mock:transient-fold-share",
      os: "linux",
      cwd: dir,
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === dir) {
          return { ok: true, value: { name: "ci", path, kind: "directory", size: 0, mtimeMs: 0 } };
        }
        if (path === `${dir}/Alpha`) {
          return {
            ok: true,
            value: { name: "Alpha", path, kind: "file", size: 1, mtimeMs: 1 },
          };
        }
        if (path === `${dir}/alpha`) {
          alphaProbeAttempts += 1;
          if (alphaProbeAttempts === 1) {
            await probeGate;
            return { ok: false, error: new FileError("unknown", "transient io blip") };
          }
          return {
            ok: true,
            value: { name: "Alpha", path, kind: "file", size: 1, mtimeMs: 1 },
          };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({
        ok: true,
        value: path === `${dir}/alpha` ? `${dir}/Alpha` : path,
      }),
      listDir: async () => ({
        ok: true,
        value: [{ name: "Alpha", path: `${dir}/Alpha`, kind: "file", size: 1, mtimeMs: 1 }],
      }),
    });
    const sharedCache = new Map<string, boolean>();
    const pExisting = resolveCanonicalEnvPath(ciEnv, `${dir}/Alpha`, ctx, sharedCache);
    await delay(5);
    const pFoo = resolveCanonicalEnvPath(ciEnv, `${dir}/Foo`, ctx, sharedCache);
    const pLower = resolveCanonicalEnvPath(ciEnv, `${dir}/foo`, ctx, sharedCache);
    releaseProbe();
    const [rExisting, rFoo, rLower] = await Promise.all([pExisting, pFoo, pLower]);
    assert.equal(rExisting.caseInsensitive, false);
    assert.equal(rFoo.caseInsensitive, true);
    assert.equal(rLower.caseInsensitive, true);
    assert.equal(rFoo.targetKey, rLower.targetKey);

    // 2. Case-sensitive mount /mnt/Mount inside case-insensitive parent /mnt:
    //    when listed children inside /mnt/Mount have inconclusive probes, never probe /mnt/mount!
    let probedParentDir = false;
    const mountEnv = overrideEnv(local, {
      id: "mock:cs-mount-in-ci-parent",
      os: "linux",
      cwd: "/mnt/Mount",
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === "/mnt" || path === "/mnt/Mount") {
          return {
            ok: true,
            value: { name: envBaseName(path, false), path, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path === "/mnt/mount") {
          probedParentDir = true;
          return {
            ok: true,
            value: { name: "Mount", path, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path === "/mnt/Mount/Child") {
          return {
            ok: true,
            value: { name: "Child", path, kind: "file", size: 1, mtimeMs: 1 },
          };
        }
        if (path === "/mnt/Mount/child") {
          return { ok: false, error: new FileError("unknown", "transient child error") };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({
        ok: true,
        value: path === "/mnt/mount" ? "/mnt/Mount" : path,
      }),
      listDir: async (path) => {
        if (path === "/mnt/Mount") {
          return {
            ok: true,
            value: [{ name: "Child", path: "/mnt/Mount/Child", kind: "file", size: 1, mtimeMs: 1 }],
          };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
    });
    const mountCache = new Map<string, boolean>();
    const mountRes = await resolveCanonicalEnvPath(mountEnv, "/mnt/Mount/New.txt", ctx, mountCache);
    assert.equal(probedParentDir, false);
    assert.equal(mountRes.caseInsensitive, false);
    assert.equal(mountCache.has("/mnt/Mount"), false);
  },
);

nodeTest(
  "paths: file:// URL scheme/query/backslash/localhost parity and POSIX leading // preservation",
  async (t) => {
    const { env, cwd, local } = await setup(t);
    const ctx = createDefaultEnvContext();

    // 1. Strict lowercase file:// scheme (matches Durable's startsWith("file://"))
    assert.equal(decodeRawFileUrlPath("FILE:///tmp/allowed%00.txt", false), undefined);
    assert.equal(decodeRawFileUrlPath("File:///tmp/a.txt", false), undefined);

    // 2. Strip raw ? and # before decoding while preserving %23 and %3F
    assert.equal(decodeRawFileUrlPath("file:///tmp/a%23b?c#d", false), "/tmp/a#b");
    assert.equal(decodeRawFileUrlPath("file:///tmp/a%3Fb?c#d", false), "/tmp/a?b");
    assert.equal(decodeRawFileUrlPath("file://localhost", false), "/");
    assert.equal(decodeRawFileUrlPath("file://", false), "/");

    // 3. Backslash and percent-encoded localhost file:// URLs match fileURLToPath traversal checks
    const regular = join(cwd, "regular");
    await writeFile(regular, "not a dir\n");
    const backslashUrl = `file://${cwd}/regular\\../out.txt`;
    const encodedLocalhostUrl = `file://%6cocalhost${cwd}/regular/../out.txt`;
    assert.deepEqual(await extractEnvTraversalPrefixes(local, backslashUrl, cwd, false, ctx), [
      regular,
    ]);
    assert.deepEqual(
      await extractEnvTraversalPrefixes(local, encodedLocalhostUrl, cwd, false, ctx),
      [regular],
    );
    const backslashRes = await writeFilesInEnv(env, {
      files: [{ path: backslashUrl, content: "x\n", mode: "create" }],
    });
    receipt(backslashRes, ["failed"], [], /not a directory/i);
    const encodedRes = await writeFilesInEnv(env, {
      files: [{ path: encodedLocalhostUrl, content: "x\n", mode: "create" }],
    });
    receipt(encodedRes, ["failed"], [], /not a directory/i);

    // 4. POSIX exact leading // preserved in envParentDir and extractEnvTraversalPrefixes
    assert.equal(envParentDir("//share", false), "//");
    assert.equal(envParentDir("//", false), "//");
    assert.equal(envParentDir("//share/sub", false), "//share");
    assert.deepEqual(await extractEnvTraversalPrefixes(local, "//share/../file", "/", false, ctx), [
      "//share",
    ]);
  },
);

nodeTest(
  "two queued withEnvRefreshedLocks siblings keep parent host coverage during parent drain without deadlocking",
  async (t) => {
    const { cwd, local } = await setup(t);
    const target = join(cwd, "queued-siblings.txt");
    await writeFile(target, before);

    // Strict exclusive host queue — re-entering while parent holds it would deadlock forever.
    let hostTail = Promise.resolve();
    let hostCalls = 0;
    const events: string[] = [];
    const hostQueue: HostFileMutationQueues = async (_env, _paths, fn) => {
      hostCalls += 1;
      const prev = hostTail;
      let release = () => {};
      hostTail = new Promise<void>((done) => {
        release = done;
      });
      await prev;
      try {
        return await fn();
      } finally {
        release();
      }
    };

    let releaseChild1 = () => {};
    const child1Gate = new Promise<void>((done) => {
      releaseChild1 = done;
    });
    let child1Started = () => {};
    const child1Running = new Promise<void>((done) => {
      child1Started = done;
    });
    let child2Queued = () => {};
    const child2Registered = new Promise<void>((done) => {
      child2Queued = done;
    });

    const lockPlan = async () => ({
      state: undefined,
      pathKeys: [target],
      hostPaths: [target],
      needsCreateLock: false,
    });

    let child1Done: Promise<void> | undefined;
    let child2Done: Promise<void> | undefined;
    const parentDone = withEnvRefreshedLocks(
      local,
      lockPlan,
      async (_state, scopedContext) => {
        events.push("parent-enter");
        child1Done = withEnvRefreshedLocks(
          local,
          lockPlan,
          async () => {
            events.push("child1-enter");
            child1Started();
            await child1Gate;
            events.push("child1-exit");
          },
          scopedContext,
          hostQueue,
        );
        await child1Running;
        child2Done = withEnvRefreshedLocks(
          local,
          async () => {
            const plan = await lockPlan();
            // Yield a microtask after resolve returns so child2 registers on parent.claims before parent exits.
            queueMicrotask(child2Queued);
            return plan;
          },
          async () => {
            events.push("child2-enter");
            events.push("child2-exit");
          },
          scopedContext,
          hostQueue,
        );
        await child2Registered;
        await delay(5);
        events.push("parent-return");
      },
      createDefaultEnvContext(),
      hostQueue,
    );

    // Wait until parent has returned and entered drainFrameClaims (parent.active === false)
    await delay(15);
    let hostWriterStarted = false;
    const hostWriter = hostQueue(
      local,
      [target],
      async () => {
        hostWriterStarted = true;
        events.push("unwrapped-host-writer");
      },
      createDefaultEnvContext(),
    );
    await delay(15);
    assert.equal(hostWriterStarted, false);

    // Release child1: child2 must wake up during parent drain, keep parent host coverage, and finish cleanly.
    releaseChild1();
    await Promise.all([parentDone, child1Done, child2Done, hostWriter]);
    assert.equal(hostCalls, 2);
    assert.deepEqual(events, [
      "parent-enter",
      "child1-enter",
      "parent-return",
      "child1-exit",
      "child2-enter",
      "child2-exit",
      "unwrapped-host-writer",
    ]);
  },
);

nodeTest(
  "listChildFold bounds eligible child probes to MAX_CHILD_CASE_PROBES without crossing mounts",
  async (t) => {
    const { local } = await setup(t);
    const ctx = createDefaultEnvContext();
    const dir = "/mnt/LargeMount";
    let flippedProbes = 0;
    let parentMountProbed = false;

    const entries = [
      { name: "LinkOnly", path: `${dir}/LinkOnly`, kind: "symlink" as const, size: 0, mtimeMs: 0 },
      { name: "12345", path: `${dir}/12345`, kind: "file" as const, size: 1, mtimeMs: 1 },
      ...Array.from({ length: 20 }, (_, index) => {
        const name = `File${String(index).padStart(2, "0")}`;
        return { name, path: `${dir}/${name}`, kind: "file" as const, size: 1, mtimeMs: 1 };
      }),
    ];
    const largeDirEnv = overrideEnv(local, {
      id: "mock:bounded-child-probes",
      os: "linux",
      cwd: dir,
      joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
      fileInfo: async (path) => {
        if (path === "/mnt" || path === dir) {
          return {
            ok: true,
            value: { name: envBaseName(path, false), path, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path === "/mnt/largeMount") {
          parentMountProbed = true;
          return {
            ok: true,
            value: { name: "LargeMount", path, kind: "directory", size: 0, mtimeMs: 0 },
          };
        }
        if (path.startsWith(`${dir}/file`)) {
          flippedProbes += 1;
          return { ok: false, error: new FileError("permission_denied", "no access") };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
      canonicalPath: async (path) => ({ ok: true, value: path }),
      listDir: async (path) => {
        if (path === dir) {
          return { ok: true, value: entries };
        }
        return { ok: false, error: new FileError("not_found", "missing") };
      },
    });
    const cache = new Map<string, boolean>();
    const resolved = await resolveCanonicalEnvPath(largeDirEnv, `${dir}/New.txt`, ctx, cache);
    assert.equal(flippedProbes, MAX_CHILD_CASE_PROBES);
    assert.equal(parentMountProbed, false);
    assert.equal(resolved.caseInsensitive, false);
    assert.equal(cache.has(dir), false);
  },
);

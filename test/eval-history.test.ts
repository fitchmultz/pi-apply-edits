import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { promisify } from "node:util";
import { verifyHistoryTree } from "../scripts/eval/history.ts";

const exec = promisify(execFile);

// Use real child processes with stable Git responses, including in shallow CI checkouts.
async function withHistoryGit(context: TestContext, stub: string, script: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pi-history-git-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(
    join(bin, "git"),
    `#!/usr/bin/env node
const [command, , ref] = process.argv.slice(3);
const path = "src/tool-results.ts";
${stub}
if (command === "ls-tree") process.stdout.write("100644 blob fixture\\t" + path + "\\0");
else if (command === "show") process.stdout.write("fixture\\n");
else process.exitCode = 2;
`,
    { mode: 0o700 },
  );
  const { stdout } = await exec(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { historyTasks } from "./scripts/eval/history.ts";
const task = historyTasks[0];
${script}
`,
    ],
    {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        TMPDIR: root,
        GIT_CONFIG_GLOBAL: join(root, "global"),
        GIT_CONFIG_NOSYSTEM: "0",
      },
      timeout: 10_000,
      killSignal: "SIGKILL",
    },
  );
  return stdout;
}

nodeTest(
  "history Git ignores external config and reads blobs beyond the default exec buffer",
  async (context) => {
    const bytes = await withHistoryGit(
      context,
      `
const assert = require("node:assert/strict");
assert.equal(process.env.GIT_CONFIG_GLOBAL, require("node:os").devNull);
assert.equal(process.env.GIT_CONFIG_NOSYSTEM, "1");
if (command === "show") {
  process.stdout.write("x".repeat(1024 * 1024 + 1));
  return;
}
`,
      `
const workspace = await task.createWorkspace();
try {
  process.stdout.write(String((await readFile(join(workspace.workdir, "src/tool-results.ts"))).length));
} finally {
  await workspace.clean();
}
`,
    );
    assert.equal(bytes, String(1024 * 1024 + 1));
  },
);

nodeTest(
  "history retries rejected source and target loads with the same signal",
  async (context) => {
    const passed = await withHistoryGit(
      context,
      `
if (command === "ls-tree") {
  const marker = require("node:path").join(process.env.TMPDIR, ref.endsWith("^") ? "source" : "target");
  try {
    require("node:fs").writeFileSync(marker, "", { flag: "wx" });
    process.exit(23);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}
`,
      `
const { signal } = new AbortController();
await assert.rejects(task.createWorkspace(signal), { code: 23 });
const workspace = await task.createWorkspace(signal);
try {
  await assert.rejects(task.verify(workspace.workdir, undefined, signal), { code: 23 });
  process.stdout.write(String((await task.verify(workspace.workdir, undefined, signal)).passed));
} finally {
  await workspace.clean();
}
`,
    );
    assert.equal(passed, "true");
  },
);

nodeTest(
  "aborting history verification stops its Git load without cancelling another caller",
  async (context) => {
    const status = await withHistoryGit(
      context,
      `
if (command === "ls-tree" && !ref.endsWith("^")) {
  const marker = require("node:path").join(process.env.TMPDIR, "blocked");
  try {
    require("node:fs").writeFileSync(marker, "", { flag: "wx" });
    setTimeout(() => process.exit(24), 3000);
    return;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}
`,
      `
import { access } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
const workspace = await task.createWorkspace();
try {
  const controller = new AbortController();
  const stopped = assert.rejects(task.verify(workspace.workdir, undefined, controller.signal), { name: "AbortError" });
  const marker = join(process.env.TMPDIR, "blocked");
  const deadline = Date.now() + 2000;
  while (!await access(marker).then(() => true, () => false)) {
    assert.ok(Date.now() < deadline, "Git did not reach the target tree load");
    await setTimeout(20);
  }
  const concurrent = task.verify(workspace.workdir);
  controller.abort();
  await stopped;
  process.stdout.write(JSON.stringify([(await concurrent).passed, (await task.verify(workspace.workdir)).passed]));
} finally {
  await workspace.clean();
}
`,
    );
    assert.deepEqual(JSON.parse(status), [true, true]);
  },
);

nodeTest(
  "a cancelled history oracle rejects rather than classifying files as unreadable",
  async () => {
    const reason = new Error("cancelled");
    await assert.rejects(
      verifyHistoryTree(".", new Map(), new Map(), AbortSignal.abort(reason)),
      (error: unknown) => error === reason,
    );
  },
);

nodeTest(
  "only declared creations use Git executability instead of exact permissions",
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-history-create-"));
    t.after(async () => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "created.ts");
    const root = { mode: 0o700 };
    const file = { mode: 0o644, bytes: Buffer.from("created\n"), created: true };
    const before = new Map([[".", root]]);
    const after = new Map<string, typeof root | typeof file>([
      [".", root],
      ["created.ts", file],
    ]);
    await writeFile(path, file.bytes);
    for (const mode of [0o664, 0o600]) {
      await chmod(path, mode);
      assert.equal((await verifyHistoryTree(dir, before, after)).passed, true);
    }
    await chmod(path, 0o700);
    assert.equal(
      (await verifyHistoryTree(dir, before, after)).behaviorError,
      "created.ts: executable bit differs",
    );
  },
);

nodeTest("directory permissions never hide nested edits or permit following a link", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-history-dir-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const src = join(dir, "src");
  await mkdir(src, { mode: 0o700 });
  const file = { mode: 0o644, bytes: Buffer.from("done\n") };
  const tree = new Map<string, { mode: number } | typeof file>([
    [".", { mode: 0o700 }],
    ["src", { mode: 0o755 }],
    ["src/edit.ts", file],
    ["src/control.ts", file],
  ]);
  const before = new Map(tree);
  before.set("src/edit.ts", { ...file, bytes: Buffer.from("todo\n") });
  for (const name of ["edit.ts", "control.ts"]) {
    await writeFile(join(src, name), file.bytes);
    await chmod(join(src, name), file.mode);
  }
  await writeFile(join(src, "extra.ts"), "");
  const result = await verifyHistoryTree(dir, before, tree);
  assert.deepEqual(result.missingEdits, []);
  assert.deepEqual(result.unexpectedFiles, ["src", "src/extra.ts"]);
  assert.equal(result.behaviorError, "src: mode 700, expected 755; src/extra.ts: unexpected entry");

  await chmod(join(src, "edit.ts"), 0o600);
  const changedMode = await verifyHistoryTree(dir, before, tree);
  assert.deepEqual(changedMode.missingEdits, ["src/edit.ts"]);
  assert.match(changedMode.behaviorError ?? "", /src\/edit\.ts: mode 600, expected 644/u);

  await rm(src, { recursive: true });
  await symlink(dir, src, "dir");
  const linked = await verifyHistoryTree(dir, before, tree);
  assert.match(linked.behaviorError ?? "", /src: expected directory/u);
  assert(!linked.unexpectedFiles.includes("src/src"));
});

// The CI checkout can be shallow. Exercise the same oracle without fetching history.
nodeTest(
  "history verification distinguishes partial moves, collateral changes and exact bytes",
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-history-oracle-"));
    t.after(async () => rm(dir, { recursive: true, force: true }));
    const old = join(dir, "old.ts");
    const moved = join(dir, "new.ts");
    const neighbor = join(dir, "neighbor.ts");
    const content = Buffer.from("hello\n");
    const file = { mode: 0o644, bytes: content };
    const root = { mode: 0o700 };
    const tree = (path: string) =>
      new Map<string, typeof root | typeof file>([
        [".", root],
        ["neighbor.ts", file],
        [path, file],
      ]);
    const before = tree("old.ts");
    const after = tree("new.ts");
    const verify = async () => verifyHistoryTree(dir, before, after);
    for (const path of [old, moved, neighbor]) {
      await writeFile(path, content);
      await chmod(path, file.mode);
    }
    const pending = await verify();
    assert.equal(pending.passed, false);
    assert.deepEqual(pending.missingEdits, ["old.ts"]);
    await rm(old);
    const stat = await lstat(moved);
    assert.deepEqual(await verify(), {
      passed: true,
      behaviorPassed: true,
      missingEdits: [],
      unexpectedFiles: [],
    });
    assert.equal((await lstat(moved)).mtimeMs, stat.mtimeMs);

    await writeFile(moved, "Hello\n");
    await chmod(neighbor, 0o600);
    await mkdir(join(dir, ".git"));
    await writeFile(join(dir, ".ignored"), "");
    const wrong = await verify();
    assert.deepEqual(wrong.missingEdits, ["new.ts"]);
    assert.deepEqual(wrong.unexpectedFiles, [".git", ".ignored", "neighbor.ts"]);
    assert.match(wrong.behaviorError ?? "", /content differs at byte 0/u);
    assert.deepEqual(await verify(), wrong);
    assert.equal(await readFile(moved, "utf8"), "Hello\n");
    assert.deepEqual((await readdir(dir)).sort(), [".git", ".ignored", "neighbor.ts", "new.ts"]);

    await rm(moved);
    await symlink(neighbor, moved);
    assert.match((await verify()).behaviorError ?? "", /new\.ts: expected regular file/u);
  },
);

nodeTest(
  "history verification allows non-022 umasks on newly created directories while enforcing existing directory modes",
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-history-newdir-"));
    t.after(async () => rm(dir, { recursive: true, force: true }));
    const root = { mode: 0o700 };
    const createdFile = { mode: 0o644, bytes: Buffer.from("new\n"), created: true };
    const before = new Map([[".", root]]);
    const after = new Map<string, typeof root | typeof createdFile>([
      [".", root],
      ["added", { mode: 0o755 }],
      ["added/file.ts", createdFile],
    ]);
    await mkdir(join(dir, "added"));
    await writeFile(join(dir, "added/file.ts"), createdFile.bytes);
    await chmod(join(dir, "added/file.ts"), 0o644);
    for (const mode of [0o775, 0o750, 0o700, 0o755]) {
      await chmod(join(dir, "added"), mode);
      const result = await verifyHistoryTree(dir, before, after);
      assert.equal(result.passed, true, `mode ${mode.toString(8)}`);
    }
    await chmod(join(dir, "added"), 0o555);
    const nonWritable = await verifyHistoryTree(dir, before, after);
    await chmod(join(dir, "added"), 0o755);
    assert.equal(nonWritable.passed, false);
    assert.match(nonWritable.behaviorError ?? "", /added: mode 555, expected owner rwx/u);
  },
);

nodeTest(
  "history verification allows empty leftover directories after deleting the last file while scanning for unexpected entries",
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-history-leftover-"));
    t.after(async () => rm(dir, { recursive: true, force: true }));
    const root = { mode: 0o700 };
    const oldFile = { mode: 0o644, bytes: Buffer.from("old\n") };
    const before = new Map<string, typeof root | typeof oldFile>([
      [".", root],
      ["gone", { mode: 0o755 }],
      ["gone/nested", { mode: 0o755 }],
      ["gone/nested/removed.ts", oldFile],
    ]);
    const after = new Map([[".", root]]);
    await mkdir(join(dir, "gone/nested"), { recursive: true });

    // Empty leftover directories from before are accepted.
    const emptyLeftover = await verifyHistoryTree(dir, before, after);
    assert.equal(emptyLeftover.passed, true, emptyLeftover.behaviorError);

    // An unexpected file inside the leftover directory is still caught.
    await writeFile(join(dir, "gone/nested/stray.txt"), "oops\n");
    const withStray = await verifyHistoryTree(dir, before, after);
    assert.equal(withStray.passed, false);
    assert.deepEqual(withStray.unexpectedFiles, ["gone/nested/stray.txt"]);
    assert.deepEqual(withStray.missingEdits, []);

    // A deleted file that was not actually removed is still reported as a missing edit.
    await rm(join(dir, "gone/nested/stray.txt"));
    await writeFile(join(dir, "gone/nested/removed.ts"), oldFile.bytes);
    const notRemoved = await verifyHistoryTree(dir, before, after);
    assert.equal(notRemoved.passed, false);
    assert.deepEqual(notRemoved.missingEdits, ["gone/nested/removed.ts"]);
    assert.deepEqual(notRemoved.unexpectedFiles, []);
  },
);

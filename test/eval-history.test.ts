import assert from "node:assert/strict";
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
import { test as nodeTest } from "node:test";
import { verifyHistoryTree } from "../scripts/eval/history.ts";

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

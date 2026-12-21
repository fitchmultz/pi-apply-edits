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

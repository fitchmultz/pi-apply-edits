import assert from "node:assert/strict";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  captureEntrySnapshot,
  captureSnapshot,
  planEntryMove,
  planNewFile,
  preparePlannedNestedFiles,
  publishEntryMove,
  publishPreparedNestedFiles,
} from "../src/file-system.ts";
import { lstatIfExists } from "../src/fs/observation.ts";
import { inCanonicalTemporaryDirectory as fixture } from "./editing-support.ts";
import { outcome } from "./file-system-support.ts";

nodeTest("pure move preserves inode, exact bytes and source metadata", async () => {
  await fixture(async (directory) => {
    const source = join(directory, "source");
    const target = join(directory, "target");
    const bytes = Buffer.from("\ufeffone\r\ntwo");
    await writeFile(source, bytes, { mode: 0o751 });
    const before = await stat(source, { bigint: true });
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    await publishEntryMove(await planEntryMove(entry, target));
    await assert.rejects(lstat(source), { code: "ENOENT" });
    assert.deepEqual(await readFile(target), bytes);
    const after = await stat(target, { bigint: true });
    for (const key of ["ino", "dev", "mode", "uid", "gid", "mtimeNs", "nlink"] as const) {
      assert.equal(after[key], before[key]);
    }
    assert.deepEqual(await readdir(directory), ["target"]);
  });
});

nodeTest("entry paths canonicalize their parent without dereferencing a final link", async () => {
  await fixture(async (directory) => {
    const parent = join(directory, "parent");
    await mkdir(parent);
    await symlink("parent", join(directory, "alias"));
    await symlink("missing", join(parent, "source"));
    const entry = await captureEntrySnapshot(join(directory, "alias", "source"));
    assert.ok(entry);
    assert.equal(entry.actualPath, join(parent, "source"));
    assert.ok(entry.symbolicLink);
    await publishEntryMove(await planEntryMove(entry, join(directory, "target")));
    assert.equal(await readlink(join(directory, "target")), "missing");
    assert.equal((await lstat(join(directory, "target"), { bigint: true })).ino, entry.stats.ino);
    await assert.rejects(lstat(join(parent, "source")), { code: "ENOENT" });
  });
});

nodeTest("move never overwrites a destination present at planning or publication", async () => {
  await fixture(async (directory) => {
    const source = join(directory, "source");
    const target = join(directory, "target");
    await writeFile(source, "source");
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    const plan = await planEntryMove(entry, target);
    await writeFile(target, "keep");
    await assert.rejects(planEntryMove(entry, target), /already exists/);
    await assert.rejects(publishEntryMove(plan), outcome([], []));
    assert.equal(await readFile(target, "utf8"), "keep");
    assert.equal(await readFile(source, "utf8"), "source");
  });
});

nodeTest("move rejects cross-device plans before publication", async (t) => {
  await fixture(async (directory) => {
    const source = join(directory, "source");
    await writeFile(source, "source");
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    if ((await stat("/dev", { bigint: true })).dev === entry.stats.dev) {
      t.skip("no second device available");
      return;
    }
    await assert.rejects(
      planEntryMove(entry, `/dev/pi-entry-test-${process.pid}`, undefined, true),
      /Cross-device moves are not supported/,
    );
    assert.equal(await readFile(source, "utf8"), "source");
  });
});

nodeTest("move cancellation before publication leaves the source untouched", async () => {
  await fixture(async (directory) => {
    const source = join(directory, "source");
    const target = join(directory, "target");
    await writeFile(source, "source");
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    const plan = await planEntryMove(entry, target);
    const abort = new AbortController();
    await assert.rejects(
      publishEntryMove(plan, undefined, abort.signal, { beforeCommit: () => abort.abort() }),
      outcome([], []),
    );
    assert.equal(await readFile(source, "utf8"), "source");
    await assert.rejects(lstat(target), { code: "ENOENT" });
  });
});

nodeTest("edited move accepts a case variant of its source path", async (t) => {
  await fixture(async (directory) => {
    const canonical = join(directory, "File.txt");
    const input = join(directory, "file.txt");
    const target = join(directory, "moved.txt");
    await writeFile(canonical, "before\n");
    const canonicalStats = await lstat(canonical, { bigint: true });
    const folded = await lstatIfExists(input);
    if (!folded || folded.dev !== canonicalStats.dev || folded.ino !== canonicalStats.ino) {
      t.skip("requires a case-insensitive temporary directory");
      return;
    }
    const entry = await captureEntrySnapshot(input);
    const snapshot = await captureSnapshot(input);
    assert.ok(entry && snapshot);
    assert.equal(entry.actualPath, canonical);
    assert.equal(snapshot.actualPath, canonical);
    const plan = await planEntryMove(entry, target);
    assert.deepEqual(await publishEntryMove(plan, { snapshot, bytes: Buffer.from("after\n") }), []);
    assert.equal(await readFile(target, "utf8"), "after\n");
    await assert.rejects(lstat(canonical), /ENOENT/);
  });
});

nodeTest("move finishes source removal after a post-publication abort", async () => {
  await fixture(async (directory) => {
    const source = join(directory, "source");
    const target = join(directory, "target");
    await writeFile(source, "source");
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    const abort = new AbortController();
    await publishEntryMove(await planEntryMove(entry, target), undefined, abort.signal, {
      afterCommit: () => abort.abort(),
    });
    await assert.rejects(lstat(source), { code: "ENOENT" });
    assert.equal(await readFile(target, "utf8"), "source");
  });
});

nodeTest("content move preserves source metadata and uses provided bytes", async () => {
  await fixture(async (directory) => {
    const source = join(directory, "source");
    const target = join(directory, "new", "deeper", "target");
    await writeFile(source, "old", { mode: 0o751 });
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    const plan = await planEntryMove(entry, target);
    const snapshot = await captureSnapshot(source);
    assert.ok(snapshot);
    const bytes = Buffer.from("\ufeffnew\r\nlast");
    await publishEntryMove(plan, { snapshot, bytes });
    await assert.rejects(lstat(source), { code: "ENOENT" });
    assert.deepEqual(await readFile(target), bytes);
    const after = await stat(target, { bigint: true });
    for (const key of ["mode", "uid", "gid"] as const) {
      assert.equal(after[key], snapshot.stats[key]);
    }
    assert.equal(after.nlink, 1n);
    assert.deepEqual(await readdir(directory), ["new"]);
  });
});

nodeTest(
  "content move failures leave original content intact and report only a published destination",
  async () => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      const target = join(directory, "target");
      await writeFile(source, "old");
      const entry = await captureEntrySnapshot(source);
      assert.ok(entry);
      const plan = await planEntryMove(entry, target);
      const snapshot = await captureSnapshot(source);
      assert.ok(snapshot);
      const replacement = { snapshot, bytes: Buffer.from("new") };
      await writeFile(target, "keep");
      await assert.rejects(publishEntryMove(plan, replacement), outcome([], []));
      assert.equal(await readFile(target, "utf8"), "keep");
      assert.equal(await readFile(source, "utf8"), "old");
      await rm(target);
      await assert.rejects(
        publishEntryMove(plan, replacement, undefined, {
          beforeSourceDelete: () => {
            throw new Error("source removal unavailable");
          },
        }),
        outcome([target], []),
      );
      assert.equal(await readFile(target, "utf8"), "new");
      assert.equal(await readFile(source, "utf8"), "old");
    });
  },
);

nodeTest(
  "mixed grouped moves and creates share a prebuilt missing root and truthful partial receipt",
  async () => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      const target = join(directory, "new", "moved");
      const created = join(directory, "new", "created");
      await writeFile(source, "source");
      const entry = await captureEntrySnapshot(source);
      assert.ok(entry);
      const move = await planEntryMove(entry, target);
      const prepared = await preparePlannedNestedFiles(
        [
          { plan: move.destination, bytes: Buffer.alloc(0), move: { entry } },
          { plan: await planNewFile(created), bytes: Buffer.from("created") },
        ],
        undefined,
        {
          beforeFilePublish: () => {
            throw new Error("second operation unavailable");
          },
        },
      );
      await assert.rejects(lstat(join(directory, "new")), { code: "ENOENT" });
      await assert.rejects(publishPreparedNestedFiles(prepared), outcome([target, source], []));
      assert.equal(await readFile(target, "utf8"), "source");
      await assert.rejects(lstat(source), { code: "ENOENT" });
      await assert.rejects(lstat(created), { code: "ENOENT" });
    });
  },
);

nodeTest("grouped link moves preserve the link entry and target", async () => {
  await fixture(async (directory) => {
    const source = join(directory, "source");
    const target = join(directory, "new", "link");
    await writeFile(join(directory, "kept"), "kept");
    await symlink("kept", source);
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    await publishEntryMove(await planEntryMove(entry, target));
    assert.equal(await readlink(target), "kept");
    assert.equal(await readFile(join(directory, "kept"), "utf8"), "kept");
  });
});

nodeTest("symlink-content moves reject without altering either entry or target", async () => {
  await fixture(async (directory) => {
    const file = join(directory, "file");
    const source = join(directory, "source");
    const target = join(directory, "target");
    await writeFile(file, "old");
    await symlink("file", source);
    const entry = await captureEntrySnapshot(source);
    const snapshot = await captureSnapshot(source);
    assert.ok(entry && snapshot);
    await assert.rejects(
      publishEntryMove(await planEntryMove(entry, target), {
        snapshot,
        bytes: Buffer.from("new"),
      }),
      /Cannot edit symbolic-link content/,
    );
    assert.equal(await readlink(source), "file");
    assert.equal(await readFile(file, "utf8"), "old");
  });
});

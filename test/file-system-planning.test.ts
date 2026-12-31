import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  rename,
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
  publishEntryDelete,
  publishEntryMove,
} from "../src/file-system.ts";
import { assertNewFilePlanCurrent, assertNewFileTargetAbsent } from "../src/fs/planning.ts";
import { inCanonicalTemporaryDirectory as fixture } from "./editing-support.ts";
import { withErrorCode, withFsMocks } from "./file-system-support.ts";

type StatArgs = Parameters<typeof lstat>;

async function longParent(directory: string, length: number): Promise<string> {
  let parent = directory;
  let remaining = length - Buffer.byteLength(parent);
  while (remaining > 0) {
    let segmentLength = Math.min(200, remaining - 1);
    if (remaining - segmentLength - 1 === 1) {
      segmentLength--;
    }
    assert(segmentLength > 0);
    parent = join(parent, "p".repeat(segmentLength));
    remaining -= segmentLength + 1;
  }
  await mkdir(parent, { recursive: true });
  return parent;
}

nodeTest(
  "entry source cleanup and content staging budgets fail before mutation",
  {
    skip: !["darwin", "linux", "android"].includes(process.platform),
  },
  async () => {
    await fixture(async (directory) => {
      const supported = (process.platform === "darwin" ? 1024 : 4096) - 33;
      const parent = await longParent(directory, supported - 90);
      const source = join(parent, "source");
      const target = join(directory, "target");
      await writeFile(source, "old");
      const entry = await captureEntrySnapshot(source, false);
      assert.ok(entry);
      const snapshot = await captureSnapshot(source, false);
      assert.ok(snapshot);
      const before = await stat(parent, { bigint: true });
      const rejected = /planned staging and cleanup.*No changes were written/s;
      await assert.rejects(captureEntrySnapshot(source), rejected);
      await assert.rejects(planEntryMove(entry, target), rejected);
      await assert.rejects(publishEntryDelete(entry), rejected);
      const preview = await planEntryMove(entry, target, undefined, true);
      await assert.rejects(
        publishEntryMove(preview, { snapshot, bytes: Buffer.from("new") }),
        rejected,
      );
      const nested = await planEntryMove(entry, join(directory, "new", "target"), undefined, true);
      await assert.rejects(
        preparePlannedNestedFiles([
          { plan: nested.destination, bytes: Buffer.from("new"), move: { entry, snapshot } },
        ]),
        rejected,
      );
      assert.equal(await readFile(source, "utf8"), "old");
      assert.deepEqual(await readdir(parent), ["source"]);
      await assert.rejects(lstat(target), { code: "ENOENT" });
      await assert.rejects(lstat(join(directory, "new")), { code: "ENOENT" });
      const after = await stat(parent, { bigint: true });
      assert.equal(after.mtimeNs, before.mtimeNs);
      assert.equal(after.ctimeNs, before.ctimeNs);
    });
  },
);

nodeTest(
  "move destination probe and missing-root budgets fail before private probes",
  {
    skip: !["darwin", "linux", "android"].includes(process.platform),
  },
  async () => {
    await fixture(async (directory) => {
      const supported = (process.platform === "darwin" ? 1024 : 4096) - 33;
      const source = join(directory, "source");
      await writeFile(source, "old");
      const entry = await captureEntrySnapshot(source);
      assert.ok(entry);
      const verifyDestinationBudget = async (nested: boolean): Promise<void> => {
        const parent = await longParent(directory, supported - (nested ? 90 : 45));
        const destination = nested ? join(parent, "new", "d".repeat(40), "f") : join(parent, "f");
        const before = await stat(directory, { bigint: true });
        const parentBefore = await stat(parent, { bigint: true });
        await assert.rejects(
          planEntryMove(entry, destination),
          /planned staging and cleanup.*No changes were written/s,
        );
        assert.deepEqual(await readdir(parent), []);
        const after = await stat(directory, { bigint: true });
        const parentAfter = await stat(parent, { bigint: true });
        assert.equal(after.mtimeNs, before.mtimeNs);
        assert.equal(after.ctimeNs, before.ctimeNs);
        assert.equal(parentAfter.mtimeNs, parentBefore.mtimeNs);
        assert.equal(parentAfter.ctimeNs, parentBefore.ctimeNs);
      };
      for (const nested of [false, true]) {
        await verifyDestinationBudget(nested);
      }
      assert.equal(await readFile(source, "utf8"), "old");
    });
  },
);

nodeTest(
  "direct moves budget their actual destination probes without create-only staging",
  {
    skip: !["darwin", "linux"].includes(process.platform),
  },
  async () => {
    await fixture(async (directory) => {
      const supported = (process.platform === "darwin" ? 1024 : 4096) - 33;
      const parent = await longParent(directory, supported - 90);
      const source = join(directory, "source");
      const target = join(parent, "target");
      await writeFile(source, "old");
      const entry = await captureEntrySnapshot(source);
      assert.ok(entry);
      await publishEntryMove(await planEntryMove(entry, target));
      assert.equal(await readFile(target, "utf8"), "old");
      await assert.rejects(lstat(source), { code: "ENOENT" });
      assert.deepEqual(await readdir(parent), ["target"]);
    });
  },
);

nodeTest(
  "preview entry planning reads non-writable directories without staging or probes",
  {
    skip: process.getuid?.() === 0,
  },
  async () => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      await writeFile(source, "old");
      await chmod(directory, 0o555);
      try {
        const entry = await captureEntrySnapshot(source, false);
        assert.ok(entry);
        const plan = await planEntryMove(entry, join(directory, "new", "target"), undefined, true);
        assert.equal(plan.destination.missingDirectories.length, 1);
        assert.deepEqual(await readdir(directory), ["source"]);
        await assert.rejects(planEntryMove(entry, join(directory, "target")), /writable/);
      } finally {
        await chmod(directory, 0o755);
      }
    });
  },
);

nodeTest("create plan checks explain parent changes and preserve the cause", async (t) => {
  await fixture(async (directory) => {
    const ancestor = join(directory, "ancestor");
    const missing = join(ancestor, "missing");
    const path = join(missing, "created");
    await mkdir(ancestor);
    const plan = await planNewFile(path);
    const message = /Create parent changed after planning .*created\. No changes were written\./u;
    const nativeLstat = lstat;
    const failure = Object.assign(new Error("permission denied"), { code: "EACCES" });
    t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
      if (entry === missing) {
        throw failure;
      }
      return nativeLstat(entry, options);
    });
    await withFsMocks(t, async () => {
      await assert.rejects(assertNewFilePlanCurrent(plan), { message, cause: failure });
    });
    await writeFile(missing, "keep");
    await assert.rejects(assertNewFileTargetAbsent(plan), withErrorCode(message, "ENOTDIR"));
    await rename(ancestor, join(directory, "retired"));
    await assert.rejects(assertNewFilePlanCurrent(plan), withErrorCode(message, "ENOENT"));
    assert.equal(await readFile(join(directory, "retired", "missing"), "utf8"), "keep");
  });
});

nodeTest(
  "moves budget traversal directories canceled by .. after a short parent alias",
  { skip: !["darwin", "linux", "android"].includes(process.platform) },
  async () => {
    await fixture(async (directory) => {
      const supported = (process.platform === "darwin" ? 1024 : 4096) - 33;
      const parent = await longParent(directory, supported - 100);
      const traversed = "d".repeat(120);
      const source = join(directory, "source");
      const destination = `${directory}/alias/${traversed}/../target`;
      await writeFile(source, "keep");
      await symlink(parent, join(directory, "alias"));
      const entry = await captureEntrySnapshot(source);
      assert(entry);
      const preview = await planEntryMove(entry, destination, undefined, true);
      assert.deepEqual(preview.destination.missingDirectories, []);
      assert.deepEqual(preview.destination.traversalDirectories, [join(parent, traversed)]);
      await assert.rejects(
        planEntryMove(entry, destination),
        /planned staging and cleanup.*No changes were written/s,
      );
      assert.deepEqual(await readdir(parent), []);
      assert.equal(await readFile(source, "utf8"), "keep");
    });
  },
);

nodeTest(
  "planNewFile detects redirected ancestors and unrecorded traversal parents between discovery and ancestor lookup",
  async (t) => {
    await fixture(async (directory) => {
      // 1. Missing ancestor becomes a symlink to elsewhere before findCreateAncestor
      const elsewhere = join(directory, "elsewhere");
      const missingA = join(directory, "a");
      const target1 = join(missingA, "b", "file");
      await mkdir(elsewhere);

      const nativeLstat = lstat;
      let calls1 = 0;
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        if (entry === join(missingA, "b")) {
          calls1++;
          if (calls1 === 3) {
            await symlink(elsewhere, missingA);
          }
        }
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(planNewFile(target1), /Create parent changed after planning/);
      });
      assert.equal(await readlink(missingA), elsewhere);

      // 2. Missing staged root appears before findCreateAncestor, stranding a traversal dir
      const rootDir = join(directory, "new");
      const target2 = `${directory}/new/walk/../sub/file`;
      let calls2 = 0;
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        if (entry === join(rootDir, "sub")) {
          calls2++;
          // Call 1 is candidate check in discoverProspectiveDirectory; call 2 is findCreateAncestor
          if (calls2 === 2) {
            await mkdir(rootDir);
          }
        }
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(planNewFile(target2), /Create parent changed after planning/);
      });
      assert.deepEqual(await readdir(rootDir), []);

      // 3. Discovered parent replaced with a new directory at the same pathname before findCreateAncestor
      const samePathParent = join(directory, "same-path");
      const movedParent = join(directory, "same-path-moved");
      await mkdir(samePathParent);
      const target3 = join(samePathParent, "file");
      let calls3 = 0;
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        if (entry === samePathParent) {
          calls3++;
          // Call 1 is existingDirectory lstat in discoverProspectiveDirectory; call 2 is findCreateAncestor
          if (calls3 === 2) {
            await rename(samePathParent, movedParent);
            await mkdir(samePathParent);
          }
        }
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(planNewFile(target3), /Create parent changed after planning/);
      });
      assert.deepEqual(await readdir(samePathParent), []);
      assert.deepEqual(await readdir(movedParent), []);
    });
  },
);

nodeTest(
  "create plans record shared traversal parents and reject a parent replaced by a symlink",
  async (t) => {
    await fixture(async (directory) => {
      const target = `${directory}/t1/../t2/../created`;
      const plan = await planNewFile(target);
      assert.deepEqual(plan.traversalDirectories, [join(directory, "t1"), join(directory, "t2")]);
      assert.deepEqual([...plan.traversalParents.keys()], [directory]);

      // Swapping a canonical traversal parent to a symlink before captureTraversalParents rejects
      const realParent = join(directory, "real-parent");
      const movedParent = join(directory, "moved-parent");
      await mkdir(realParent);
      const linkTarget = `${realParent}/walk/../created`;
      const nativeLstat = lstat;
      let realParentCalls = 0;
      t.mock.method(nodeFs.promises, "lstat", async (...[entry, options]: StatArgs) => {
        if (entry === realParent) {
          realParentCalls++;
          // Calls 1 & 2 are inside discoverProspectiveDirectory; call 3 is captureTraversalParents
          if (realParentCalls === 3) {
            await rename(realParent, movedParent);
            await symlink(movedParent, realParent);
          }
        }
        return nativeLstat(entry, options);
      });
      await withFsMocks(t, async () => {
        await assert.rejects(planNewFile(linkTarget), /a parent path is not a directory/);
      });
    });
  },
);

nodeTest(
  "findCreateAncestor and assertNewFilePlanCurrent reject symlink-substituted ancestors and replaced traversal parents",
  async () => {
    await fixture(async (directory) => {
      const ancestor = join(directory, "ancestor");
      const moved = join(directory, "moved-ancestor");
      await mkdir(ancestor);
      const plan = await planNewFile(join(ancestor, "missing", "created"));

      // Replace canonical ancestor with a symlink pointing back to the SAME directory inode
      await rename(ancestor, moved);
      await symlink(moved, ancestor);
      await assert.rejects(assertNewFilePlanCurrent(plan), /Create parent changed after planning/);

      // assertNewFilePlanCurrent also validates plan.traversalParents even when ancestorPath is untouched
      const aux = join(directory, "aux");
      const auxMoved = join(directory, "aux-moved");
      const dest = join(directory, "dest");
      await mkdir(aux);
      await mkdir(dest);
      await symlink(dest, join(directory, "to-dest"));
      const auxPlan = await planNewFile(`${aux}/walk/../../to-dest/created`);
      assert.equal(auxPlan.ancestorPath, dest);
      assert(auxPlan.traversalParents.has(aux));
      await rename(aux, auxMoved);
      await mkdir(aux);
      await assert.rejects(
        assertNewFilePlanCurrent(auxPlan),
        /Published create directory changed identity/,
      );
    });
  },
);

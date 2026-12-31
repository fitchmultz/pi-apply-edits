import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { lstat, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import * as pi from "@earendil-works/pi-coding-agent";
import { applyPatchToFiles, writeFiles } from "../src/apply-edits.ts";
import { inCanonicalTemporaryDirectory } from "./editing-support.ts";
import { withFsMocks } from "./file-system-support.ts";
import { assertStatuses, useQueueAdapter } from "./queue-support.ts";

nodeTest(
  "a single-key host cannot deadlock if a missing file appears under a directory symlink",
  { timeout: 15_000 },
  async (t) => {
    await inCanonicalTemporaryDirectory(async (cwd) => {
      await symlink(".", join(cwd, "alias"), "dir");
      const target = join(cwd, "file");
      const requests: string[] = [];
      useQueueAdapter(t, {
        withFileMutationQueue(path, hold) {
          // Between discovery and Pi's realpath lookup both spellings become one queue key.
          if (requests.length === 0) {
            nodeFs.writeFileSync(target, "concurrent", { flag: "wx" });
          }
          requests.push(path);
          return pi.withFileMutationQueue(path, hold);
        },
      });
      const result = await writeFiles(
        { files: [{ path: "alias/file", content: "ours", mode: "create" }] },
        cwd,
      );
      assert.deepEqual(requests, [target]);
      assert.match(result.details.error ?? "", /File now exists/);
      assert.deepEqual(result.details.modifiedFiles, []);
      assertStatuses(result.details.files, ["failed"]);
      assert.equal(await readFile(target, "utf8"), "concurrent");
    });
  },
);

for (const { label, entry, moved } of [
  { label: "delete", entry: "*** Delete File: loop", moved: false },
  { label: "move", entry: "*** Update File: loop\n*** Move to: moved", moved: true },
] as const) {
  nodeTest(
    `entry ${label} queues a self-referential link without resolving its target`,
    async (t) => {
      useQueueAdapter(t);
      await inCanonicalTemporaryDirectory(async (cwd) => {
        const path = join(cwd, "loop");
        await symlink("loop", path);
        const result = await applyPatchToFiles(`*** Begin Patch\n${entry}\n*** End Patch`, cwd);
        assert.equal(result.details.error, undefined, result.summary);
        assert(result.details.modifiedFiles.includes(path));
        await assert.rejects(lstat(path), /ENOENT/);
        if (moved) {
          assert.equal(await readlink(join(cwd, "moved")), "loop");
        } else {
          await assert.rejects(lstat(join(cwd, "moved")), /ENOENT/);
        }
      });
    },
  );
}

nodeTest("a later create waits for deletion of an unresolvable link entry", async (t) => {
  useQueueAdapter(t);
  await inCanonicalTemporaryDirectory(async (cwd) => {
    await symlink("loop", join(cwd, "loop"));
    const { deletion, creation } = await pi.withFileMutationQueue(cwd, async () => ({
      deletion: applyPatchToFiles("*** Begin Patch\n*** Delete File: loop\n*** End Patch", cwd),
      creation: writeFiles(
        { files: [{ path: "loop", content: "created\n", mode: "create" }] },
        cwd,
      ),
    }));
    for (const result of await Promise.all([deletion, creation])) {
      assert.equal(result.details.error, undefined, result.summary);
    }
    assert.equal(await readFile(join(cwd, "loop"), "utf8"), "created\n");
  });
});

for (const path of ["created", "nested/created"] as const) {
  for (const { label, entry, moved } of [
    { label: "delete", entry: `*** Delete File: ${path}`, moved: false },
    { label: "move", entry: `*** Update File: ${path}\n*** Move to: moved`, moved: true },
  ] as const) {
    nodeTest(`entry ${label} waits for an earlier create of ${path}`, async (t) => {
      useQueueAdapter(t);
      await inCanonicalTemporaryDirectory(async (cwd) => {
        const creation = writeFiles(
          { files: [{ path, content: "created\n", mode: "create" }] },
          cwd,
        );
        const mutation = applyPatchToFiles(`*** Begin Patch\n${entry}\n*** End Patch`, cwd);
        for (const result of await Promise.all([creation, mutation])) {
          assert.equal(result.details.error, undefined, result.summary);
        }
        await assert.rejects(lstat(join(cwd, path)), /ENOENT/);
        if (moved) {
          assert.equal(await readFile(join(cwd, "moved"), "utf8"), "created\n");
        } else {
          await assert.rejects(lstat(join(cwd, "moved")), /ENOENT/);
        }
      });
    });
  }
}

nodeTest(
  "missing entry errors identify the failed operation and commit valid sibling files only outside preview",
  async (t) => {
    useQueueAdapter(t);
    for (const entry of [
      "*** Delete File: gone",
      "*** Update File: missing/gone\n*** Move to: moved",
    ]) {
      for (const preview of [true, false]) {
        await inCanonicalTemporaryDirectory(async (cwd) => {
          const first = join(cwd, "first");
          await writeFile(first, "before\n");
          const result = await applyPatchToFiles(
            `*** Begin Patch\n*** Update File: first\n@@\n-before\n+after\n${entry}\n*** End Patch`,
            cwd,
            preview,
          );
          assert.match(result.summary, /files\[1\]: File does not exist: (?:missing\/)?gone\./);
          assert.doesNotMatch(result.summary, /ENOENT/);
          if (preview) {
            assert.match(result.summary, /No changes were written/);
            assert.deepEqual(result.details.modifiedFiles, []);
            assertStatuses(result.details.files, ["unattempted", "failed"]);
            assert.equal(await readFile(first, "utf8"), "before\n");
          } else {
            assert.match(result.summary, /Applied 1\/2 files \(first\); 1 file failed/);
            assert.deepEqual(result.details.modifiedFiles, [first]);
            assertStatuses(result.details.files, ["applied", "failed"]);
            assert.equal(await readFile(first, "utf8"), "after\n");
          }
        });
      }
    }
  },
);

nodeTest(
  "an unverified deletion reports source uncertainty and keeps the retained entry",
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (cwd) => {
      const source = join(cwd, "source");
      await writeFile(source, "retained\n");
      let retained = "";
      const originalLstat = nodeFs.promises.lstat;
      t.mock.method(
        nodeFs.promises,
        "lstat",
        async (...args: Readonly<Parameters<typeof originalLstat>>) => {
          const stats = await originalLstat(...args);
          if (
            typeof args[0] === "string" &&
            basename(args[0]) === "entry" &&
            dirname(dirname(args[0])) === cwd
          ) {
            retained = args[0];
            throw new Error("Fixture retained-entry verification unavailable");
          }
          return stats;
        },
      );
      await withFsMocks(t, async () => {
        const result = await applyPatchToFiles(
          "*** Begin Patch\n*** Delete File: source\n*** End Patch",
          cwd,
        );
        assert.match(result.details.error ?? "", /Fixture retained-entry verification unavailable/);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.equal(result.details.files[0]?.status, "uncertain");
        assert(result.summary.split("\n").includes(`Uncertain paths: ${source}`));
        await assert.rejects(lstat(source), { code: "ENOENT" });
        assert(retained.length > 0);
        assert.equal(await readFile(retained, "utf8"), "retained\n");
        assert(result.summary.includes(`The removed entry may remain at ${retained}.`));
      });
    });
  },
);

nodeTest(
  "an unverified linked move reports destination uncertainty and retains its source",
  { skip: process.platform === "android" },
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (cwd) => {
      const source = join(cwd, "source");
      const destination = join(cwd, "destination");
      await writeFile(source, "retained\n");
      const originalLstat = nodeFs.promises.lstat;
      t.mock.method(
        nodeFs.promises,
        "lstat",
        async (...args: Readonly<Parameters<typeof originalLstat>>) => {
          const stats = await originalLstat(...args);
          if (args[0] === destination) {
            throw new Error("Fixture destination verification unavailable");
          }
          return stats;
        },
      );
      await withFsMocks(t, async () => {
        const result = await applyPatchToFiles(
          "*** Begin Patch\n*** Update File: source\n*** Move to: destination\n*** End Patch",
          cwd,
        );
        assert.match(result.details.error ?? "", /Fixture destination verification unavailable/);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.equal(result.details.files[0]?.status, "uncertain");
        assert(result.summary.split("\n").includes(`Uncertain paths: ${destination}`));
        assert.equal(await readFile(source, "utf8"), "retained\n");
        assert.equal(await readFile(destination, "utf8"), "retained\n");
      });
    });
  },
);

nodeTest(
  "partial move text exposes its verified destination even when source removal fails",
  async (t) => {
    useQueueAdapter(t);
    await inCanonicalTemporaryDirectory(async (cwd) => {
      const source = join(cwd, "source");
      const destination = join(cwd, "destination");
      await writeFile(source, "retained\n");
      const rename = nodeFs.promises.rename;
      t.mock.method(
        nodeFs.promises,
        "rename",
        async (...args: Readonly<Parameters<typeof rename>>) => {
          if (args[0] === source) {
            throw new Error("Fixture source removal unavailable");
          }
          return rename(...args);
        },
      );
      await withFsMocks(t, async () => {
        // Android moves an unchanged source atomically; a content move still removes the source separately.
        const patch =
          process.platform === "android"
            ? "*** Begin Patch\n*** Update File: source\n*** Move to: destination\n@@\n-retained\n+changed\n*** End Patch"
            : "*** Begin Patch\n*** Update File: source\n*** Move to: destination\n*** End Patch";
        const result = await applyPatchToFiles(patch, cwd);
        assert(result.details.error !== undefined && result.details.error.length > 0);
        assert.deepEqual(result.details.modifiedFiles, [destination]);
        assert.equal(result.details.files[0]?.status, "failed");
        assert.match(result.summary, /after 1 verified path change/);
        assert(result.summary.includes(`Verified committed paths: ${destination}`));
        assert.equal(await readFile(source, "utf8"), "retained\n");
        assert.equal(
          await readFile(destination, "utf8"),
          process.platform === "android" ? "changed\n" : "retained\n",
        );
      });
    });
  },
);

nodeTest("success summaries distinguish create, delete, and move", async (t) => {
  useQueueAdapter(t);
  await inCanonicalTemporaryDirectory(async (cwd) => {
    const created = await applyPatchToFiles(
      "*** Begin Patch\n*** Add File: file\n+content\n*** End Patch",
      cwd,
    );
    assert.match(created.summary, /^Created 1 file/);
    const moved = await applyPatchToFiles(
      "*** Begin Patch\n*** Update File: file\n*** Move to: moved\n*** End Patch",
      cwd,
    );
    assert.match(moved.summary, /^Moved 1 file: file → moved/);
    const deleted = await applyPatchToFiles(
      "*** Begin Patch\n*** Delete File: moved\n*** End Patch",
      cwd,
    );
    assert.match(deleted.summary, /^Deleted 1 file/);
  });
});

nodeTest(
  "a batch rejects aliases introduced by a queued link move without holding the create queue",
  { timeout: 30_000 },
  async (t) => {
    useQueueAdapter(t);
    for (const preview of [true, false]) {
      await inCanonicalTemporaryDirectory(async (cwd) => {
        await writeFile(join(cwd, "target"), "before\n");
        await writeFile(join(cwd, "unrelated"), "unchanged\n");
        await symlink("target", join(cwd, "source-link"));
        const { move, batch } = await pi.withFileMutationQueue(join(cwd, "target"), async () => {
          const pendingMove = applyPatchToFiles(
            "*** Begin Patch\n*** Update File: source-link\n*** Move to: moved-link\n*** End Patch",
            cwd,
          );
          const pendingBatch = writeFiles(
            {
              preview,
              files: [
                { path: "moved-link", content: "one\n", mode: "replace" },
                { path: "target", content: "two\n", mode: "replace" },
              ],
            },
            cwd,
          );
          // Registration is ordered; this independent preview settles only after
          // the blocked move and batch have discovered their initial queue keys.
          const sentinel = await writeFiles(
            {
              preview: true,
              files: [{ path: "unrelated", content: "unchanged\n", mode: "replace" }],
            },
            cwd,
          );
          assert.equal(sentinel.details.error, undefined, sentinel.summary);
          return { move: pendingMove, batch: pendingBatch };
        });
        const moved = await move;
        assert.equal(moved.details.error, undefined, moved.summary);
        const rejected = await batch;
        assert.match(rejected.details.error ?? "", /same file/);
        assert.deepEqual(rejected.details.modifiedFiles, []);
        assert.equal(await readFile(join(cwd, "target"), "utf8"), "before\n");
        const created = await writeFiles(
          { files: [{ path: "new", content: "created\n", mode: "create" }] },
          cwd,
        );
        assert.equal(created.details.error, undefined, created.summary);
      });
    }
  },
);

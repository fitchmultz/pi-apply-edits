import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  lstat,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import * as pi from "@earendil-works/pi-coding-agent";
import { applyPatchToFiles, writeFiles } from "../src/apply-edits.ts";
import { setDefaultMutationQueueAdapter } from "../src/editing/queue.ts";

setDefaultMutationQueueAdapter(pi);

nodeTest(
  "a single-key host cannot deadlock if a missing file appears under a directory symlink",
  { timeout: 5000 },
  async (t) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-entry-create-race-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    await symlink(".", join(cwd, "alias"), "dir");
    const target = join(cwd, "file");
    const requests: string[] = [];
    setDefaultMutationQueueAdapter({
      withFileMutationQueue(path, hold) {
        // Between discovery and Pi's realpath lookup both spellings become one queue key.
        if (requests.length === 0) {
          nodeFs.writeFileSync(target, "concurrent", { flag: "wx" });
        }
        requests.push(path);
        return pi.withFileMutationQueue(path, hold);
      },
    });
    t.after(() => setDefaultMutationQueueAdapter(pi));
    const result = await writeFiles(
      { files: [{ path: "alias/file", content: "ours", mode: "create" }] },
      cwd,
    );
    assert.deepEqual(requests, [target]);
    assert.match(result.details.error ?? "", /File now exists/);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      ["failed"],
    );
    assert.equal(await readFile(target, "utf8"), "concurrent");
  },
);

for (const operation of ["delete", "move"] as const) {
  nodeTest(
    `entry ${operation} queues a self-referential link without resolving its target`,
    async (t) => {
      const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-entry-queue-")));
      t.after(() => rm(cwd, { recursive: true, force: true }));
      const path = join(cwd, "loop");
      await symlink("loop", path);
      const patch = `*** Begin Patch\n${operation === "delete" ? "*** Delete File: loop" : "*** Update File: loop\n*** Move to: moved"}\n*** End Patch`;
      const result = await applyPatchToFiles(patch, cwd);
      assert.equal(result.details.error, undefined, result.summary);
      assert(result.details.modifiedFiles.includes(path));
      await assert.rejects(lstat(path), /ENOENT/);
      if (operation === "move") {
        // Exhaustive entry variants preserve the moved link or leave no move destination after deletion.
        // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
        assert.equal(await readlink(join(cwd, "moved")), "loop");
      } else {
        // Exhaustive entry variants forbid a move destination when only deletion was requested.
        // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
        await assert.rejects(lstat(join(cwd, "moved")), /ENOENT/);
      }
    },
  );
}

nodeTest("a later create waits for deletion of an unresolvable link entry", async (t) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-entry-order-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await symlink("loop", join(cwd, "loop"));
  let deletion: ReturnType<typeof applyPatchToFiles> | undefined;
  let creation: ReturnType<typeof writeFiles> | undefined;
  await pi.withFileMutationQueue(cwd, async () => {
    deletion = applyPatchToFiles("*** Begin Patch\n*** Delete File: loop\n*** End Patch", cwd);
    creation = writeFiles({ files: [{ path: "loop", content: "created\n", mode: "create" }] }, cwd);
  });
  assert(deletion && creation);
  for (const result of await Promise.all([deletion, creation])) {
    assert.equal(result.details.error, undefined, result.summary);
  }
  assert.equal(await readFile(join(cwd, "loop"), "utf8"), "created\n");
});

for (const operation of ["delete", "move"] as const) {
  for (const path of ["created", "nested/created"]) {
    nodeTest(`entry ${operation} waits for an earlier create of ${path}`, async (t) => {
      const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-entry-create-order-")));
      t.after(() => rm(cwd, { recursive: true, force: true }));
      const creation = writeFiles({ files: [{ path, content: "created\n", mode: "create" }] }, cwd);
      const entry =
        operation === "delete"
          ? `*** Delete File: ${path}`
          : `*** Update File: ${path}\n*** Move to: moved`;
      const mutation = applyPatchToFiles(`*** Begin Patch\n${entry}\n*** End Patch`, cwd);
      for (const result of await Promise.all([creation, mutation])) {
        assert.equal(result.details.error, undefined, result.summary);
      }
      await assert.rejects(lstat(join(cwd, path)), /ENOENT/);
      if (operation === "move") {
        // Exhaustive queued-entry variants verify moved bytes or the absence of a delete-only destination.
        // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
        assert.equal(await readFile(join(cwd, "moved"), "utf8"), "created\n");
      } else {
        // Exhaustive queued-entry variants forbid a move destination after a delete-only operation.
        // oxlint-disable-next-line node-test/no-conditional-assertions -- QX-003: Exhaustive variants retain their assertions.
        await assert.rejects(lstat(join(cwd, "moved")), /ENOENT/);
      }
    });
  }
}

nodeTest(
  "missing entry errors identify the failed operation and commit valid sibling files only outside preview",
  async (t) => {
    async function runMissingEntry(entry: string, preview: boolean) {
      const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-entry-missing-")));
      t.after(() => rm(cwd, { recursive: true, force: true }));
      const first = join(cwd, "first");
      await writeFile(first, "before\n");
      const result = await applyPatchToFiles(
        `*** Begin Patch\n*** Update File: first\n@@\n-before\n+after\n${entry}\n*** End Patch`,
        cwd,
        preview,
      );
      return { first, result };
    }
    for (const entry of [
      "*** Delete File: gone",
      "*** Update File: missing/gone\n*** Move to: moved",
    ]) {
      const previewRun = await runMissingEntry(entry, true);
      assert.match(
        previewRun.result.summary,
        /files\[1\]: File does not exist: (?:missing\/)?gone\./,
      );
      assert.doesNotMatch(previewRun.result.summary, /ENOENT/);
      assert.match(previewRun.result.summary, /No changes were written/);
      assert.deepEqual(previewRun.result.details.modifiedFiles, []);
      assert.deepEqual(
        previewRun.result.details.files.map((file) => file.status),
        ["unattempted", "failed"],
      );
      assert.equal(await readFile(previewRun.first, "utf8"), "before\n");

      const liveRun = await runMissingEntry(entry, false);
      assert.match(liveRun.result.summary, /files\[1\]: File does not exist: (?:missing\/)?gone\./);
      assert.doesNotMatch(liveRun.result.summary, /ENOENT/);
      assert.match(liveRun.result.summary, /Applied 1\/2 files \(first\); 1 file failed/);
      assert.deepEqual(liveRun.result.details.modifiedFiles, [liveRun.first]);
      assert.deepEqual(
        liveRun.result.details.files.map((file) => file.status),
        ["applied", "failed"],
      );
      assert.equal(await readFile(liveRun.first, "utf8"), "after\n");
    }
  },
);

nodeTest(
  "an unverified deletion reports source uncertainty and keeps the retained entry",
  async (t) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-entry-unverified-delete-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const source = join(cwd, "source");
    await writeFile(source, "retained\n");
    let retained = "";
    const originalLstat = nodeFs.promises.lstat;
    const mock = t.mock.method(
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
    syncBuiltinESMExports();
    try {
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
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

nodeTest(
  "an unverified linked move reports destination uncertainty and retains its source",
  { skip: process.platform === "android" },
  async (t) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-entry-unverified-move-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const source = join(cwd, "source");
    const destination = join(cwd, "destination");
    await writeFile(source, "retained\n");
    const originalLstat = nodeFs.promises.lstat;
    const mock = t.mock.method(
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
    syncBuiltinESMExports();
    try {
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
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

nodeTest(
  "partial move text exposes its verified destination even when source removal fails",
  async (t) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-entry-partial-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const source = join(cwd, "source");
    const destination = join(cwd, "destination");
    await writeFile(source, "retained\n");
    const rename = nodeFs.promises.rename;
    const mock = t.mock.method(
      nodeFs.promises,
      "rename",
      async (...args: Readonly<Parameters<typeof rename>>) => {
        if (args[0] === source) {
          throw new Error("Fixture source removal unavailable");
        }
        return rename(...args);
      },
    );
    syncBuiltinESMExports();
    try {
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
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

nodeTest("success summaries distinguish create, delete, and move", async (t) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-entry-summary-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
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

nodeTest(
  "a batch rejects aliases introduced by a queued link move without holding the create queue",
  {
    timeout: 10_000,
  },
  async (t) => {
    async function verifyQueuedAlias(preview: boolean): Promise<void> {
      const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-entry-alias-")));
      t.after(() => rm(cwd, { recursive: true, force: true }));
      await writeFile(join(cwd, "target"), "before\n");
      await writeFile(join(cwd, "unrelated"), "unchanged\n");
      await symlink("target", join(cwd, "source-link"));
      let move!: ReturnType<typeof applyPatchToFiles>;
      let batch!: ReturnType<typeof writeFiles>;
      await pi.withFileMutationQueue(join(cwd, "target"), async () => {
        move = applyPatchToFiles(
          "*** Begin Patch\n*** Update File: source-link\n*** Move to: moved-link\n*** End Patch",
          cwd,
        );
        batch = writeFiles(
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
    }
    for (const preview of [true, false]) {
      await verifyQueuedAlias(preview);
    }
  },
);

import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { test as nodeTest } from "node:test";

import nodeFs from "node:fs";
import { chmod, lstat, mkdir, readFile, rename } from "node:fs/promises";
import { writeFiles } from "../src/apply-edits.ts";
import { prospectiveTarget } from "../src/native-path.ts";
import { filePath } from "./editing-support.ts";
import { nativePathFixture } from "./native-paths-support.ts";
import { withRacingEditing } from "./racing.ts";

nodeTest("prospective native aliases deduplicate before nested queue acquisition", async (t) => {
  const cwd = await nativePathFixture(t);
  for (const path of ["link/../new", "missing/../link/../new"]) {
    const result = await writeFiles(
      {
        files: [
          { path, content: "first", mode: "create" },
          { path: "actual/new", content: "second", mode: "create" },
        ],
      },
      cwd,
    );
    assert.match(result.summary, /same file/);
    assert.deepEqual(result.details.modifiedFiles, []);
    await assert.rejects(lstat(join(cwd, "actual", "new")), /ENOENT/);
    await assert.rejects(lstat(join(cwd, "missing")), /ENOENT/);
  }
});

for (const destination of ["created", "new/created"]) {
  nodeTest(
    `create preserves missing/.. traversal before an existing symlink: ${destination}`,
    async (t) => {
      const cwd = await nativePathFixture(t);
      const path = `missing/deeper/../../link/../${destination}`;
      const request = { files: [{ path, content: "created", mode: "create" as const }] };
      const preview = await writeFiles({ ...request, preview: true }, cwd);
      assert.equal(preview.details.error, undefined, preview.summary);
      await assert.rejects(lstat(join(cwd, "missing")), /ENOENT/);
      const result = await writeFiles(request, cwd);
      assert.equal(result.details.error, undefined, result.summary);
      assert.equal(await readFile(`${cwd}/${path}`, "utf8"), "created");
      assert.equal(await readFile(join(cwd, "actual", destination), "utf8"), "created");
      assert((await lstat(join(cwd, "missing", "deeper"))).isDirectory());
    },
  );
}

nodeTest(
  "prospective creates refuse existing referents without publishing traversal directories",
  async (t) => {
    const cwd = await nativePathFixture(t);
    const result = await writeFiles(
      { files: [{ path: "missing/../link/../target", content: "wrong", mode: "create" }] },
      cwd,
    );
    assert(result.details.error !== undefined && result.details.error.length > 0);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.equal(await readFile(join(cwd, "actual", "target"), "utf8"), "native\n");
    await assert.rejects(lstat(join(cwd, "missing")), /ENOENT/);
  },
);

nodeTest(
  "batch planning failure and cancellation leave prospective traversal directories untouched",
  async (t) => {
    const cwd = await nativePathFixture(t);
    const first = { path: "missing/../link/../created", content: "new", mode: "create" as const };
    // A filesystem-level parent failure (creating beneath a regular file) stays batch-fatal.
    const failed = await writeFiles(
      { files: [first, { path: "actual/target/child", content: "bad", mode: "create" }] },
      cwd,
    );
    assert(failed.details.error !== undefined && failed.details.error.length > 0);
    const controller = new AbortController();
    const cancelled = await writeFiles({ files: [first] }, cwd, controller.signal, (summary) => {
      if (summary.startsWith("Publishing")) {
        controller.abort();
      }
    });
    assert.match(cancelled.summary, /aborted/);
    for (const result of [failed, cancelled]) {
      assert.deepEqual(result.details.modifiedFiles, []);
    }
    await assert.rejects(lstat(join(cwd, "missing")), /ENOENT/);
    await assert.rejects(lstat(join(cwd, "actual", "created")), /ENOENT/);
  },
);

nodeTest(
  "overlapping auxiliary traversal and staged roots fail before any batch write",
  async (t) => {
    const cwd = await nativePathFixture(t);
    for (const first of ["missing/file", "missing"]) {
      const result = await writeFiles(
        {
          files: [
            { path: "missing/deeper/../../link/../created", content: "first", mode: "create" },
            { path: first, content: "second", mode: "create" },
          ],
        },
        cwd,
      );
      assert.match(result.summary, /traversal directory.*Split.*calls/s);
      assert.deepEqual(result.details.modifiedFiles, []);
      await assert.rejects(lstat(join(cwd, "missing")), /ENOENT/);
      await assert.rejects(lstat(join(cwd, "actual", "created")), /ENOENT/);
    }
  },
);

nodeTest(
  "independent traversal directories and ordinary shared-root batches stay supported",
  async (t) => {
    const cwd = await nativePathFixture(t);
    const files = [
      "missing/../link/../new/a",
      "missing/../link/../new/b",
      "other/traverse/../child",
    ].map((path) => ({ path, content: path, mode: "create" as const }));
    const result = await writeFiles({ files }, cwd);
    assert.equal(result.details.error, undefined, result.summary);
    await Promise.all(
      files.map(async (file) => {
        assert.equal(await readFile(`${cwd}/${file.path}`, "utf8"), file.content);
      }),
    );
  },
);

nodeTest(
  "auxiliary directory permissions fail during batch planning",
  { skip: process.getuid?.() === 0 },
  async (t) => {
    const cwd = await nativePathFixture(t);
    const readonly = join(cwd, "readonly");
    await mkdir(readonly, { mode: 0o555 });
    try {
      await assert.rejects(mkdir(join(readonly, "missing")), { code: "EACCES" });
      const preview = await writeFiles(
        {
          preview: true,
          files: [{ path: "readonly/missing/../../out", content: "preview", mode: "create" }],
        },
        cwd,
      );
      assert.equal(preview.details.error, undefined, preview.summary);
      assert.deepEqual(preview.details.modifiedFiles, []);
      const result = await writeFiles(
        {
          files: [
            { path: "target", content: "must not change", mode: "replace" },
            { path: "readonly/missing/../../out", content: "must not appear", mode: "create" },
          ],
        },
        cwd,
      );
      assert(result.details.error !== undefined && result.details.error.length > 0, result.summary);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.equal(await readFile(join(cwd, "target"), "utf8"), "lexical\n");
      await assert.rejects(lstat(join(cwd, "out")), /ENOENT/);
    } finally {
      await chmod(readonly, 0o755);
    }
  },
);

for (const race of ["replaced parent", "permission loss"] as const) {
  nodeTest(
    `traversal refuses a late ${race} before publishing the target`,
    {
      skip: race === "permission loss" && process.getuid?.() === 0,
    },
    async (t) => {
      const cwd = await nativePathFixture(t);
      const parent = join(cwd, "actual", "inner");
      const originalLstat = nodeFs.promises.lstat;
      let changed = false;
      try {
        await withRacingEditing(
          (mock) => {
            mock.method(
              nodeFs.promises,
              "lstat",
              async (...args: Readonly<Parameters<typeof originalLstat>>) => {
                const result = await originalLstat(...args);
                if (!changed && basename(filePath(args[0])) === "create") {
                  // The private file is ready. Invalidate the auxiliary parent before commit.
                  changed = true;
                  if (race === "replaced parent") {
                    await rename(parent, join(cwd, "actual", "saved"));
                    await mkdir(parent);
                  } else {
                    await chmod(parent, 0o555);
                  }
                }
                return result;
              },
            );
          },
          async (module) => {
            const { details } = await module.writeFiles(
              {
                files: [{ path: "link/missing/../../created", content: "created", mode: "create" }],
              },
              cwd,
            );
            assert(changed, "The auxiliary parent did not change");
            assert.match(
              details.error ?? "",
              race === "replaced parent" ? /changed identity/ : /EACCES|writable/,
            );
            assert.equal(details.files[0]?.status, "failed");
            assert.deepEqual(details.modifiedFiles, []);
          },
        );
        await assert.rejects(lstat(join(parent, "missing")), { code: "ENOENT" });
        await assert.rejects(lstat(join(cwd, "actual", "created")), { code: "ENOENT" });
      } finally {
        if (race === "permission loss") {
          await chmod(parent, 0o755);
        }
      }
    },
  );
}

nodeTest(
  "cancellation removes the traversal directory already created for publication",
  async (t) => {
    const cwd = await nativePathFixture(t);
    const controller = new AbortController();
    const originalMkdir = nodeFs.promises.mkdir;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "mkdir",
          async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
            const result = await originalMkdir(...args);
            if (filePath(args[0]) === join(cwd, "missing")) {
              controller.abort();
            }
            return result;
          },
        );
      },
      async (module) => {
        const { details } = await module.writeFiles(
          { files: [{ path: "missing/../link/../created", content: "created", mode: "create" }] },
          cwd,
          controller.signal,
        );
        assert(controller.signal.aborted, "No traversal directory was created");
        assert.match(details.error ?? "", /aborted/);
        assert.equal(details.files[0]?.status, "failed");
        assert.deepEqual(details.modifiedFiles, []);
      },
    );
    await assert.rejects(lstat(join(cwd, "missing")), { code: "ENOENT" });
    await assert.rejects(lstat(join(cwd, "actual", "created")), { code: "ENOENT" });
  },
);

nodeTest(
  "prospectiveTarget rejects traversal beneath an existing regular file with ENOTDIR",
  async (t) => {
    const cwd = await nativePathFixture(t);
    const existingFile = join(cwd, "target");
    await assert.rejects(prospectiveTarget(`${existingFile}/../other`), { code: "ENOTDIR" });
    await assert.rejects(prospectiveTarget(`${existingFile}/a/b`), { code: "ENOTDIR" });
  },
);

nodeTest("create rejects a parent replaced between stat and canonical lookup", async (t) => {
  const cwd = await nativePathFixture(t);
  const parent = join(cwd, "parent");
  const replacement = join(cwd, "replacement");
  await mkdir(parent);
  await mkdir(replacement);
  const { stat, realpath } = nodeFs.promises;
  let checked = false;

  await withRacingEditing(
    (mock) => {
      mock.method(nodeFs.promises, "stat", async (...args: Readonly<Parameters<typeof stat>>) => {
        const result = await stat(...args);
        if (args[0] === parent && args[1]?.bigint === true) {
          checked = true;
        }
        return result;
      });
      mock.method(
        nodeFs.promises,
        "realpath",
        async (...args: Readonly<Parameters<typeof realpath>>) => {
          if (args[0] === parent && checked) {
            await rename(parent, join(cwd, "saved"));
            await rename(replacement, parent);
          }
          return realpath(...args);
        },
      );
    },
    async (module) => {
      const { details } = await module.writeFiles(
        { files: [{ path: "parent/created", content: "must not publish", mode: "create" }] },
        cwd,
      );
      assert.match(details.error ?? "", /Parent directory changed during path resolution/);
      assert.equal(details.files[0]?.status, "failed");
      assert.deepEqual(details.modifiedFiles, []);
    },
  );
  await assert.rejects(lstat(join(parent, "created")), { code: "ENOENT" });
  await assert.rejects(lstat(join(cwd, "saved", "created")), { code: "ENOENT" });
});

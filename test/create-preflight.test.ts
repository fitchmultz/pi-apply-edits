import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { copyFile, readFile, readdir, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { applyPatchToFiles } from "../src/apply-edits.ts";
import { inTemporaryDirectory } from "./editing-support.ts";

// The volume probe caches its result per device, so exercise an incoherent volume in isolation.
nodeTest(
  "direct create preflight refuses an unsupported filesystem before deleting a sibling",
  { skip: process.platform !== "darwin" && process.platform !== "linux" },
  async (t) => {
    await inTemporaryDirectory(async (cwd) => {
      const existing = join(cwd, "existing");
      await writeFile(existing, "keep\n");
      // A link that does not preserve inode identity invalidates even exclusive publication.
      const link = t.mock.method(nodeFs.promises, "link", copyFile);
      syncBuiltinESMExports();
      try {
        const patch =
          "*** Begin Patch\n*** Delete File: existing\n*** Add File: created\n+new\n*** End Patch";
        const preview = await applyPatchToFiles(patch, cwd, true);
        assert.equal(preview.details.error, undefined, preview.summary);
        assert.deepEqual(preview.details.modifiedFiles, []);
        assert.deepEqual(await readdir(cwd), ["existing"]);
        assert.equal(link.mock.callCount(), 0);
        const result = await applyPatchToFiles(patch, cwd);
        assert.match(result.details.error ?? "", /does not keep file identity and link counts/);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["unattempted", "failed"],
        );
        assert.deepEqual(await readdir(cwd), ["existing"]);
        assert.equal(await readFile(existing, "utf8"), "keep\n");
      } finally {
        link.mock.restore();
        syncBuiltinESMExports();
      }
    });
  },
);

import assert from "node:assert/strict";
import { join } from "node:path";
import { test as nodeTest } from "node:test";

import { lstat, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import * as pi from "@earendil-works/pi-coding-agent";
import { applyPatchToFiles, replaceTextInFiles, writeFiles } from "../src/apply-edits.ts";
import { createEditingTools } from "../src/tools.ts";
import { nativePathFixture } from "./native-paths-support.ts";
import { withRacingEditing } from "./racing.ts";

nodeTest("write_files follows native symlink/.. traversal", async (t) => {
  const cwd = await nativePathFixture(t);
  const result = await writeFiles(
    { files: [{ path: "link/../target", content: "changed\n", mode: "replace" }] },
    cwd,
  );
  assert.equal(result.details.error, undefined, result.summary);
  assert.equal(await readFile(`${cwd}/link/../target`, "utf8"), "changed\n");
  assert.equal(await readFile(join(cwd, "target"), "utf8"), "lexical\n");
  assert.deepEqual(result.details.modifiedFiles, [join(cwd, "actual", "target")]);
});

for (const kind of ["replace", "patch"] as const) {
  nodeTest(
    `${kind} previews and edits native paths without changing Unicode or formatting`,
    async (t) => {
      const cwd = await nativePathFixture(t);
      const name = "a\u00a0b";
      await writeFile(join(cwd, "actual", name), "\uFEFFbefore\r\nuntouched\n");
      await writeFile(join(cwd, "actual", "a b"), "ASCII neighbor");
      await writeFile(join(cwd, name), "lexical neighbor");
      const path = `link/../${name}`;
      const edit = (preview: boolean) => {
        if (kind === "replace") {
          return replaceTextInFiles(
            { preview, files: [{ path, edits: [{ oldText: "before", newText: "after" }] }] },
            cwd,
          );
        }
        const [tool] = createEditingTools(() => cwd);
        assert(tool.prepareArguments);
        const prepared = tool.prepareArguments({
          input: `*** Begin Patch\n*** Update File: ${path}\n@@\n-before\n+after\n*** End Patch`,
          preview,
        });
        return applyPatchToFiles(prepared.input, cwd, prepared.preview === true);
      };
      const preview = await edit(true);
      assert.equal(preview.details.error, undefined, preview.summary);
      assert(preview.summary.includes(path));
      assert.deepEqual(preview.details.modifiedFiles, []);
      assert.equal(
        await readFile(join(cwd, "actual", name), "utf8"),
        "\uFEFFbefore\r\nuntouched\n",
      );
      const result = await edit(false);
      assert.equal(result.details.error, undefined, result.summary);
      assert.equal(await readFile(join(cwd, "actual", name), "utf8"), "\uFEFFafter\r\nuntouched\n");
      assert.equal(await readFile(join(cwd, "actual", "a b"), "utf8"), "ASCII neighbor");
      assert.equal(await readFile(join(cwd, name), "utf8"), "lexical neighbor");
    },
  );
}

nodeTest(
  "invalid traversal and missing/.. replacements never write a lexical neighbor",
  async (t) => {
    const cwd = await nativePathFixture(t);
    await symlink("target/", join(cwd, "slash-link"));
    await symlink("target/../target", join(cwd, "dotdot-link"));
    for (const path of [
      "target/../target",
      "target/",
      "missing/../target",
      "slash-link",
      "dotdot-link",
    ]) {
      const result = await writeFiles(
        { files: [{ path, content: "wrong", mode: "replace" }] },
        cwd,
      );
      assert(result.details.error !== undefined && result.details.error.length > 0, path);
      assert.equal(result.details.files[0]?.status, "failed", path);
      assert.deepEqual(result.details.modifiedFiles, [], path);
      assert.equal(await readFile(join(cwd, "target"), "utf8"), "lexical\n");
    }
    await assert.rejects(lstat(join(cwd, "missing")), /ENOENT/);
  },
);

for (const [operation, patch] of [
  ["delete", "*** Delete File: link/../entry"],
  ["move", "*** Update File: link/../entry\n*** Move to: link/../moved"],
] as const) {
  nodeTest(
    `${operation} traverses parents natively but acts on the final symlink itself`,
    async (t) => {
      const cwd = await nativePathFixture(t);
      await symlink("target", join(cwd, "actual", "entry"));
      await symlink("target", join(cwd, "entry"));
      const result = await applyPatchToFiles(`*** Begin Patch\n${patch}\n*** End Patch`, cwd);
      assert.equal(result.details.error, undefined, result.summary);
      assert.equal(result.details.files[0]?.status, "applied");
      await assert.rejects(lstat(join(cwd, "actual", "entry")), { code: "ENOENT" });
      assert.equal(await readlink(join(cwd, "entry")), "target");
      assert.equal(await readFile(join(cwd, "actual", "target"), "utf8"), "native\n");
      if (operation === "move") {
        assert.equal(await readlink(join(cwd, "actual", "moved")), "target");
      }
    },
  );
}

nodeTest(
  "public physical lock holds a native-addressed batch through callback completion",
  async (t) => {
    const cwd = await nativePathFixture(t);
    const physical = join(cwd, "actual", "target");
    const lexical = join(cwd, "target");
    const readTargets = () => Promise.all([readFile(physical, "utf8"), readFile(lexical, "utf8")]);
    await withRacingEditing(
      () => {},
      async (module, registered) => {
        const pending = await pi.withFileMutationQueue(physical, async () => {
          const batch = module.writeFiles(
            {
              files: [
                { path: "link/../target", content: "changed", mode: "replace" },
                { path: "target", content: "second", mode: "replace" },
              ],
            },
            cwd,
          );
          await registered();
          const held = await readTargets();
          return { batch, held, observed: pi.withFileMutationQueue(physical, readTargets) };
        });
        const [result, observed] = await Promise.all([pending.batch, pending.observed]);
        assert.equal(result.details.error, undefined, result.summary);
        assert.deepEqual(pending.held, ["native\n", "lexical\n"]);
        assert.deepEqual(observed, ["changed", "second"]);
      },
    );
  },
);

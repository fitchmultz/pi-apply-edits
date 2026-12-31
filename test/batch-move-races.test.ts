import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { chmod, readFile, realpath, writeFile, link, symlink, rename } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { withRacingEditing } from "./racing.ts";
import { inCanonicalTemporaryDirectory, inTemporaryDirectory } from "./editing-support.ts";
import { syncBuiltinESMExports } from "node:module";
import { planFile } from "../src/editing/planning.ts";
import { parsePatch } from "../src/patch/parser.ts";

nodeTest("a patch move refuses a source changed after the entry move was planned", async (t) => {
  const patch = parsePatch(
    "*** Begin Patch\n*** Update File: source\n*** Move to: destination\n@@\n-before\n+after\n*** End Patch",
  ).operations[0];
  assert(patch?.kind === "update");
  const lstat = nodeFs.promises.lstat;
  for (const change of [
    "missing",
    "replaced",
    "symlink",
    "in-place",
    "permissions",
    "hardlink",
    "ambiguous-hardlink",
  ] as const) {
    await inCanonicalTemporaryDirectory(async (cwd) => {
      const source = join(cwd, "source");
      const saved = join(cwd, "saved");
      const destination = join(cwd, "destination");
      await writeFile(source, "before\n", { mode: 0o600 });
      const ambiguous = change === "ambiguous-hardlink";
      let current = "before\n";
      if (change === "in-place") {
        current += "external change\n";
      } else if (ambiguous) {
        current += "before\n";
      }
      let raced = false;
      const hook = t.mock.method(
        nodeFs.promises,
        "lstat",
        async (...args: Parameters<typeof lstat>) => {
          if (args[0] === destination && !raced) {
            raced = true;
            switch (change) {
              case "in-place":
                await writeFile(source, current);
                break;
              case "permissions":
                await chmod(source, 0o400);
                break;
              case "hardlink":
              case "ambiguous-hardlink":
                if (ambiguous) {
                  await writeFile(source, current);
                }
                await link(source, saved);
                break;
              case "missing":
              case "replaced":
              case "symlink":
                await rename(source, saved);
                if (change === "replaced") {
                  await writeFile(source, "before\nbefore\n");
                } else if (change === "symlink") {
                  await symlink(saved, source);
                }
            }
          }
          return lstat(...args);
        },
      );
      syncBuiltinESMExports();
      try {
        await assert.rejects(
          planFile(
            { kind: "patch", path: "source", patch },
            source,
            { cwd, preview: !ambiguous },
            () => {},
          ),
          {
            message: ambiguous
              ? /Ambiguous context in chunk 1: matches at lines 1, 2/
              : "Entry changed while reading source. No changes were written.",
          },
        );
      } finally {
        hook.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(raced, true);
      const retained = change === "in-place" || change === "permissions" ? source : saved;
      assert.equal(await readFile(retained, "utf8"), current);
      const retainedStats = await lstat(retained);
      assert.equal(retainedStats.nlink, change === "hardlink" || ambiguous ? 2 : 1);
      if (change === "permissions") {
        assert.equal(retainedStats.mode & 0o777, 0o400);
      }
      await assert.rejects(readFile(destination), { code: "ENOENT" });
    });
  }
});

nodeTest("failed chunk matching on a raced move leaves the sibling edit unattempted", async () => {
  await inTemporaryDirectory(async (directory) => {
    const cwd = await realpath(directory);
    const source = join(cwd, "source");
    const sibling = join(cwd, "sibling");
    await writeFile(source, "x\n");
    await writeFile(sibling, "before\n");
    const open = nodeFs.promises.open;
    let raced = false;
    await withRacingEditing(
      (mock) => {
        mock.method(nodeFs.promises, "open", async (...args: Readonly<Parameters<typeof open>>) => {
          if (args[0] === source && !raced) {
            raced = true;
            await writeFile(source, "x\nx\n");
          }
          return open(...args);
        });
      },
      async (editing) => {
        const result = await editing.applyPatchToFiles(
          "*** Begin Patch\n*** Update File: sibling\n@@\n-before\n+after\n" +
            "*** Update File: source\n*** Move to: moved\n@@\n-x\n+y\n*** End Patch",
          cwd,
          false,
        );
        assert.equal(raced, true);
        assert.equal(await readFile(sibling, "utf8"), "before\n");
        assert.equal(await readFile(source, "utf8"), "x\nx\n");
        await assert.rejects(readFile(join(cwd, "moved")), { code: "ENOENT" });
        assert.match(
          result.details.error ?? "",
          /Ambiguous context in chunk 1: matches at lines 1, 2/,
        );
        assert.match(
          result.details.error ?? "",
          /Entry changed while reading source\. No changes were written\./,
        );
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["unattempted", "failed"],
        );
        assert.partialDeepStrictEqual(result.details.files[1], {
          operation: "move",
          editsRequested: 1,
          bytesBefore: 4,
        });
        assert.equal(Object.hasOwn(result.details.files[1] ?? {}, "bytesAfter"), false);
      },
    );
  });
});

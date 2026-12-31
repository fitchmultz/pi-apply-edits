import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  readdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { applyPatchToFiles, replaceTextInFiles, writeFiles } from "../src/apply-edits.ts";
import { editorDirectory, patch } from "./editor-support.ts";
import { withRacingEditing } from "./racing.ts";

const update = (path: string, before: string, after: string) =>
  `*** Update File: ${path}\n@@\n-${before}\n+${after}`;

nodeTest(
  "patch plans and applies create/update/move/delete with verified absolute receipts",
  async (t) => {
    const cwd = await editorDirectory(t);
    await writeFile(join(cwd, "source"), "\uFEFFbefore\r\nlast");
    await chmod(join(cwd, "source"), 0o751);
    await writeFile(join(cwd, "obsolete"), "delete\n");
    await writeFile(join(cwd, "plain"), "old\n");
    const result = await applyPatchToFiles(
      patch(
        "*** Update File: source\n*** Move to: nested/moved\n@@\n-before\n+after",
        "*** Add File: nested/new\n+created",
        "*** Delete File: obsolete",
        update("plain", "old", "new"),
      ),
      cwd,
    );
    assert.equal(result.details.error, undefined, result.summary);
    assert.deepEqual(
      new Set(result.details.modifiedFiles),
      new Set(
        ["source", "nested/moved", "nested/new", "obsolete", "plain"].map((path) =>
          join(cwd, path),
        ),
      ),
    );
    assert.deepEqual(
      result.details.files.map((file) => [file.operation, file.status]),
      [
        ["move", "applied"],
        ["create", "applied"],
        ["delete", "applied"],
        ["patch", "applied"],
      ],
    );
    assert.equal(await readFile(join(cwd, "nested/moved"), "utf8"), "\uFEFFafter\r\nlast");
    assert.equal((await lstat(join(cwd, "nested/moved"))).mode & 0o777, 0o751);
    assert.equal(await readFile(join(cwd, "nested/new"), "utf8"), "created\n");
    assert.equal(await readFile(join(cwd, "plain"), "utf8"), "new\n");
    await Promise.all(
      ["source", "obsolete"].map((name) => assert.rejects(lstat(join(cwd, name)), /ENOENT/)),
    );
  },
);

nodeTest(
  "nested directory finalization failure keeps verified moves and creates applied",
  async (t) => {
    const cwd = await editorDirectory(t);
    const root = join(cwd, "nested");
    await writeFile(join(cwd, "source"), "before\n");
    const originalOpen = nodeFs.promises.open;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const handle = await originalOpen(...args);
            if (args[0] === root) {
              mock.method(handle, "chmod", async () => {
                throw Object.assign(new Error("directory finalization failed"), { code: "EIO" });
              });
            }
            return handle;
          },
        );
      },
      async (module) => {
        const result = await module.applyPatchToFiles(
          patch(
            "*** Update File: source\n*** Move to: nested/moved\n@@\n-before\n+after",
            "*** Add File: nested/new\n+created",
            "*** Add File: unreached\n+later",
          ),
          cwd,
        );
        assert.match(result.details.error ?? "", /directory finalization failed/);
        assert.match(result.details.error ?? "", /Partial create publication retained 2 files/);
        assert.match(result.details.error ?? "", /Uncertain paths: none\n/);
        assert.deepEqual(
          result.details.modifiedFiles,
          ["nested/moved", "source", "nested/new"].map((path) => join(cwd, path)),
        );
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["applied", "applied", "unattempted"],
        );
      },
    );
    assert.equal(await readFile(join(root, "moved"), "utf8"), "after\n");
    assert.equal(await readFile(join(root, "new"), "utf8"), "created\n");
    await assert.rejects(lstat(join(cwd, "source")), { code: "ENOENT" });
    await assert.rejects(lstat(join(cwd, "unreached")), { code: "ENOENT" });
    const staging = (await readdir(cwd)).filter((path) => path.endsWith(".tmpdir"));
    assert.equal(staging.length, 1, "batch discard must retain partial publication staging");
    assert.equal(
      await readFile(join(cwd, staging[0] ?? "", "publish", "new"), "utf8"),
      "created\n",
    );
  },
);

nodeTest("a patch naming one file twice gets patch-specific recovery advice", async (t) => {
  const cwd = await editorDirectory(t);
  await writeFile(join(cwd, "a.txt"), "old\n");
  for (const operations of [
    ["*** Delete File: a.txt", "*** Add File: a.txt\n+new"],
    [update("a.txt", "old", "mid"), update("a.txt", "mid", "new")],
  ]) {
    const result = await applyPatchToFiles(patch(...operations), cwd);
    assert.equal(
      result.details.error,
      `files[1] refers to the same file as files[0] (${join(cwd, "a.txt")}). A patch can name each file once. Use one Update File section, or write_files with mode: "replace" to rewrite a file.`,
    );
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.equal(await readFile(join(cwd, "a.txt"), "utf8"), "old\n");
  }
});

nodeTest("patch BOM rejection leaves update and move sources untouched", async (t) => {
  const cwd = await editorDirectory(t);
  const original = "heading\n\uFEFFpayload\n";
  await writeFile(join(cwd, "source"), original);
  async function verifyBomRejection(preview: boolean, move: string): Promise<void> {
    const result = await applyPatchToFiles(
      patch(`*** Update File: source\n${move}-heading`),
      cwd,
      preview,
    );
    assert(result.details.error !== undefined);
    assert.match(result.details.error, /U\+FEFF/);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.equal(await readFile(join(cwd, "source"), "utf8"), original);
    assert.deepEqual(await readdir(cwd), ["source"]);
  }
  await verifyBomRejection(false, "");
  await verifyBomRejection(false, "*** Move to: moved\n");
  await verifyBomRejection(true, "*** Move to: moved\n");
});

nodeTest("a failed move reports the source size used to match its chunks", async (t) => {
  const cwd = await editorDirectory(t);
  const source = join(cwd, "source");
  await writeFile(source, "x\n");
  const open = nodeFs.promises.open;
  let mutated = false;
  await withRacingEditing(
    (mock) => {
      mock.method(nodeFs.promises, "open", async (...args: Readonly<Parameters<typeof open>>) => {
        if (!mutated && args[0] === source) {
          mutated = true;
          await writeFile(source, "x\nx\n");
        }
        return open(...args);
      });
    },
    async (editing) => {
      const result = await editing.applyPatchToFiles(
        patch("*** Update File: source\n*** Move to: moved\n@@\n-x\n+y"),
        cwd,
        true,
      );
      assert.match(
        result.details.error ?? "",
        /Ambiguous context in chunk 1: matches at lines 1, 2/,
      );
      assert.partialDeepStrictEqual(result.details.files[0], {
        status: "failed",
        operation: "move",
        editsRequested: 1,
        bytesBefore: 4,
      });
      assert.equal(Object.hasOwn(result.details.files[0] ?? {}, "bytesAfter"), false);
      assert.deepEqual(result.details.modifiedFiles, []);
      assert.deepEqual(await readdir(cwd), ["source"]);
    },
  );
});

nodeTest("pure moves and deletes operate on link entries, including dangling links", async (t) => {
  const cwd = await editorDirectory(t);
  await writeFile(join(cwd, "target"), "untouched\n");
  await symlink("target", join(cwd, "link"));
  await symlink("absent", join(cwd, "dangling"));
  const result = await applyPatchToFiles(
    patch("*** Update File: link\n*** Move to: moved", "*** Delete File: dangling"),
    cwd,
  );
  assert.equal(result.details.error, undefined, result.summary);
  assert.equal(await readlink(join(cwd, "moved")), "target");
  assert.equal(await readFile(join(cwd, "target"), "utf8"), "untouched\n");
  assert.deepEqual(
    result.details.files.map((file) => [
      file.bytesBefore,
      file.bytesAfter,
      file.addedLines,
      file.deletedLines,
    ]),
    [
      [6, 6, undefined, undefined],
      [6, 0, undefined, undefined],
    ],
  );
  assert.deepEqual(
    new Set(result.details.modifiedFiles),
    new Set(["link", "moved", "dangling"].map((path) => join(cwd, path))),
  );
  const reject = await applyPatchToFiles(
    patch("*** Update File: moved\n*** Move to: elsewhere\n@@\n-untouched\n+wrong"),
    cwd,
  );
  assert.match(reject.summary, /link-target content/);
  assert.deepEqual(reject.details.modifiedFiles, []);
});

nodeTest("batch refuses to delete a link used by another requested path", async (t) => {
  const cwd = await editorDirectory(t);
  await mkdir(join(cwd, "real"));
  await symlink("real", join(cwd, "alias"));
  await symlink("alias", join(cwd, "pointer"));
  const deletion = "*** Delete File: alias";
  async function verifyTraversalRejection(operations: readonly string[]): Promise<void> {
    const result = await applyPatchToFiles(patch(...operations), cwd);
    assert.match(result.summary, /traverses symbolic link/);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.equal(await readlink(join(cwd, "alias")), "real");
    await assert.rejects(lstat(join(cwd, "real/child.txt")), /ENOENT/);
  }
  for (const name of ["alias", "pointer"]) {
    const creation = `*** Add File: ${name}/child.txt\n+content`;
    for (const operations of [
      [deletion, creation],
      [creation, deletion],
    ]) {
      await verifyTraversalRejection(operations);
    }
  }
});

nodeTest("batch refuses to delete a link before deleting an entry through it", async (t) => {
  const cwd = await editorDirectory(t);
  await mkdir(join(cwd, "real"));
  await writeFile(join(cwd, "real/child.txt"), "retained\n");
  await symlink("real", join(cwd, "alias"));
  const result = await applyPatchToFiles(
    patch("*** Delete File: alias", "*** Delete File: alias/child.txt"),
    cwd,
  );
  assert.match(result.summary, /traverses symbolic link/);
  assert.deepEqual(result.details.modifiedFiles, []);
  assert.equal(await readlink(join(cwd, "alias")), "real");
  assert.equal(await readFile(join(cwd, "real/child.txt"), "utf8"), "retained\n");

  await symlink("alias/child.txt", join(cwd, "file-link"));
  const edit = await applyPatchToFiles(
    patch("*** Delete File: alias", "*** Update File: file-link\n@@\n-retained\n+changed"),
    cwd,
  );
  assert.match(edit.summary, /traverses symbolic link/);
  assert.deepEqual(edit.details.modifiedFiles, []);
  assert.equal(await readFile(join(cwd, "real/child.txt"), "utf8"), "retained\n");

  const independent = await applyPatchToFiles(
    patch("*** Delete File: alias", "*** Delete File: file-link"),
    cwd,
  );
  assert.equal(independent.details.error, undefined, independent.summary);
  await Promise.all(
    ["alias", "file-link"].map((name) => assert.rejects(lstat(join(cwd, name)), /ENOENT/)),
  );
  assert.equal(await readFile(join(cwd, "real/child.txt"), "utf8"), "retained\n");
});

nodeTest(
  "a per-file content failure commits valid sibling files and identifies only the failed file",
  async (t) => {
    const cwd = await editorDirectory(t);
    await writeFile(join(cwd, "first"), "before\n");
    await writeFile(join(cwd, "second"), "actual\n");
    const result = await applyPatchToFiles(
      patch(
        update("first", "before", "after"),
        update("second", "wrong", "after"),
        "*** Add File: third\n+new",
      ),
      cwd,
    );
    assert(result.details.error !== undefined && result.details.error.length > 0);
    assert.match(result.details.error, /Applied 2\/3 files.*Retry only the failed file/s);
    assert.deepEqual(result.details.modifiedFiles, [join(cwd, "first"), join(cwd, "third")]);
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      ["applied", "failed", "applied"],
    );
    assert.equal(await readFile(join(cwd, "first"), "utf8"), "after\n");
    assert.equal(await readFile(join(cwd, "second"), "utf8"), "actual\n");
    assert.equal(await readFile(join(cwd, "third"), "utf8"), "new\n");
    assert.deepEqual((await readdir(cwd)).sort(), ["first", "second", "third"]);
  },
);

nodeTest(
  "cancellation retains earlier committed receipts and never misreports a final committed write",
  async (t) => {
    const cwd = await editorDirectory(t);
    await Promise.all(["a", "b", "c"].map((path) => writeFile(join(cwd, path), "before\n")));
    const controller = new AbortController();
    const result = await writeFiles(
      { files: ["a", "b", "c"].map((path) => ({ path, content: "after\n", mode: "replace" })) },
      cwd,
      controller.signal,
      (summary) => {
        if (summary.startsWith("Completed 1/")) {
          controller.abort();
        }
      },
    );
    assert(result.details.error !== undefined && result.details.error.length > 0);
    assert.deepEqual(result.details.modifiedFiles, [join(cwd, "a")]);
    assert.deepEqual(
      result.details.files.map((file) => file.status),
      ["applied", "failed", "unattempted"],
    );
    assert.equal(await readFile(join(cwd, "a"), "utf8"), "after\n");
    assert.equal(await readFile(join(cwd, "b"), "utf8"), "before\n");
    assert.equal(await readFile(join(cwd, "c"), "utf8"), "before\n");
    const finalAbort = new AbortController();
    const last = await writeFiles(
      { files: [{ path: "b", content: "after\n", mode: "replace" }] },
      cwd,
      finalAbort.signal,
      (summary) => {
        if (summary.startsWith("Completed")) {
          finalAbort.abort();
        }
      },
    );
    assert.equal(last.details.error, undefined, last.summary);
    assert.deepEqual(last.details.modifiedFiles, [join(cwd, "b")]);
    assert.equal(last.details.files[0]?.status, "applied");
    assert.equal(await readFile(join(cwd, "b"), "utf8"), "after\n");
  },
);

nodeTest(
  "compact replacements, exact writes, and unchanged receipts share the publication path",
  async (t) => {
    const cwd = await editorDirectory(t);
    await writeFile(join(cwd, "file"), "\uFEFFold\r\nSTART\r\nlarge body\r\nEND\r\nold\n");
    const replaced = await replaceTextInFiles(
      {
        files: [
          {
            path: "file",
            edits: [
              { oldText: "old", newText: "new", all: true },
              { oldText: "START", endText: "END", newText: "range" },
            ],
          },
        ],
      },
      cwd,
    );
    assert.equal(replaced.details.error, undefined, replaced.summary);
    assert.equal(await readFile(join(cwd, "file"), "utf8"), "\uFEFFnew\r\nrange\r\nnew\n");
    const content = "exact\nbytes\r\n";
    const exact = await writeFiles(
      { files: [{ path: "file", content, mode: "replace", preserveFormatting: false }] },
      cwd,
    );
    assert.equal(exact.details.error, undefined, exact.summary);
    assert.equal(await readFile(join(cwd, "file"), "utf8"), content);
    const unchanged = await writeFiles(
      { files: [{ path: "file", content, mode: "replace", preserveFormatting: false }] },
      cwd,
    );
    assert.equal(unchanged.details.files[0]?.status, "unchanged");
    assert.deepEqual(unchanged.details.modifiedFiles, []);
    const createConflict = await writeFiles(
      { files: [{ path: "file", content: "bad", mode: "create" }] },
      cwd,
    );
    assert(createConflict.details.error !== undefined && createConflict.details.error.length > 0);
    assert.equal(await readFile(join(cwd, "file"), "utf8"), content);
  },
);

nodeTest(
  "preview does not stage directories or delete entries and does not cache a plan",
  async (t) => {
    const cwd = await editorDirectory(t);
    await writeFile(join(cwd, "file"), "before\n");
    const input = patch(update("file", "before", "after"), "*** Add File: new/child\n+new");
    const preview = await applyPatchToFiles(input, cwd, true);
    assert.equal(preview.details.error, undefined, preview.summary);
    assert.equal(preview.details.preview, true);
    assert.deepEqual(preview.details.modifiedFiles, []);
    assert.deepEqual(await readdir(cwd), ["file"]);
    await writeFile(join(cwd, "file"), "changed\n");
    const applied = await applyPatchToFiles(input, cwd);
    assert(applied.details.error !== undefined && applied.details.error.length > 0);
    assert.deepEqual(applied.details.modifiedFiles, [join(cwd, "new/child")]);
    assert.deepEqual(
      applied.details.files.map((file) => file.status),
      ["failed", "applied"],
    );
    assert.equal(await readFile(join(cwd, "file"), "utf8"), "changed\n");
    assert.deepEqual((await readdir(cwd)).sort(), ["file", "new"]);
    const deletion = await applyPatchToFiles(patch("*** Delete File: file"), cwd, true);
    assert.equal(deletion.details.error, undefined, deletion.summary);
    assert.equal(await readFile(join(cwd, "file"), "utf8"), "changed\n");
  },
);

nodeTest("overlapping patch and structured calls observe invocation order", async (t) => {
  const cwd = await editorDirectory(t);
  await writeFile(join(cwd, "file"), "one\n");
  const results = await Promise.all([
    applyPatchToFiles(patch(update("file", "one", "two")), cwd),
    replaceTextInFiles(
      { files: [{ path: "file", edits: [{ oldText: "two", newText: "three" }] }] },
      cwd,
    ),
  ]);
  for (const result of results) {
    assert.equal(result.details.error, undefined, result.summary);
  }
  assert.equal(await readFile(join(cwd, "file"), "utf8"), "three\n");
});

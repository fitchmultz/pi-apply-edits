import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { parseBatchDetails, reconstructBatchDetails } from "../roam/card-receipts.ts";
import {
  callErrorText,
  createEditingCardWords,
  fileSectionLabelKey,
  fileStatusKey,
} from "../roam/card-words.ts";
import { messages } from "../roam/contract.ts";
import { linesOf, parseUnifiedDiff } from "../roam/diff-parser.ts";
import { makeToolCall } from "./roam-plugin-support.ts";

nodeTest("parseBatchDetails normalizes truncated diffs, blank errors, and whitespace paths", () => {
  const truncated = parseBatchDetails({
    preview: false,
    modifiedFiles: [],
    files: [
      {
        path: "big.bin",
        operation: "rewrite",
        status: "applied",
        preview: false,
        diffTruncated: true,
        diff: "[Diff omitted: input size or diff work exceeded the bounded budget.]",
        warnings: [],
      },
    ],
  });
  assert.ok(truncated);
  assert.equal(truncated.files.length, 1);
  const truncatedFile = truncated.files[0];
  assert.ok(truncatedFile);
  assert.equal(truncatedFile.diff, "");
  assert.equal(truncatedFile.diffTruncated, true);
  assert.equal(truncatedFile.requested, false);

  const blankError = parseBatchDetails({
    error: "\t\r ",
    files: [{ path: " ", status: "failed" }],
  });
  assert.ok(blankError);
  assert.equal(blankError.error, undefined);
  assert.equal(blankError.files[0]?.path, " ");
});

nodeTest(
  "reconstructBatchDetails builds requested diffs and content without inventing outcomes",
  () => {
    const replaceCases = [
      {
        name: "multiline replace",
        edit: { oldText: "alpha\nbeta", newText: "ALPHA\nBETA" },
        diff: "@@\n-alpha\n-beta\n+ALPHA\n+BETA",
      },
      {
        name: "added trailing LF",
        edit: { oldText: "alpha", newText: "alpha\n" },
        diff: "@@\n-alpha\n\\ No newline at end of file\n+alpha",
      },
      {
        name: "removed trailing LF",
        edit: { oldText: "alpha\n", newText: "alpha" },
        diff: "@@\n-alpha\n+alpha\n\\ No newline at end of file",
      },
      {
        name: "changed with added trailing LF",
        edit: { oldText: "alpha\nbeta", newText: "ALPHA\nBETA\n" },
        diff: "@@\n-alpha\n-beta\n\\ No newline at end of file\n+ALPHA\n+BETA",
      },
      {
        name: "changed with removed trailing LF",
        edit: { oldText: "alpha\nbeta\n", newText: "ALPHA\nBETA" },
        diff: "@@\n-alpha\n-beta\n+ALPHA\n+BETA\n\\ No newline at end of file",
      },
      {
        name: "matching CRLF and CR trailing endings",
        edit: { oldText: "before\r\n", newText: "after\r" },
        diff: "@@\n-before\n+after",
      },
      {
        name: "removed trailing CR",
        edit: { oldText: "before\r", newText: "after" },
        diff: "@@\n-before\n+after\n\\ No newline at end of file",
      },
      {
        name: "added trailing CR",
        edit: { oldText: "before", newText: "after\r" },
        diff: "@@\n-before\n\\ No newline at end of file\n+after",
      },
      {
        name: "insert before",
        edit: { oldText: "anchor\nnext", newText: "inserted", insert: "before" },
        diff: "@@\n+inserted\n anchor\n next",
      },
      {
        name: "insert after",
        edit: { oldText: "anchor", newText: "one\ntwo", insert: "after" },
        diff: "@@\n anchor\n+one\n+two",
      },
      {
        name: "range replacement",
        edit: { oldText: "alpha", endText: "omega", newText: "middle" },
        diff: "@@\n-alpha\n...\n-omega\n+middle",
      },
    ];
    for (const item of replaceCases) {
      const details = reconstructBatchDetails(
        "replace_text",
        makeToolCall("replace_text", { files: [{ path: "src/a.ts", edits: [item.edit] }] }),
      );
      assert.ok(details, item.name);
      const file = details.files[0];
      assert.ok(file, item.name);
      assert.equal(file.diff, item.diff, item.name);
      assert.equal(file.operation, "edit", item.name);
      assert.equal(file.status, undefined, item.name);
      assert.equal(file.requested, true, item.name);
    }

    // Signed replacement previews stay unnumbered when parsed as unified diff.
    const firstReplace = reconstructBatchDetails(
      "replace_text",
      makeToolCall("replace_text", {
        files: [{ path: "src/a.ts", edits: [{ oldText: "alpha\nbeta", newText: "ALPHA\nBETA" }] }],
      }),
    );
    assert.ok(firstReplace);
    assert.equal(firstReplace.preview, false);
    assert.deepEqual(firstReplace.modifiedFiles, []);
    const replaceFile = firstReplace.files[0];
    assert.ok(replaceFile);
    assert.equal(replaceFile.content, undefined);
    assert.equal(fileStatusKey(replaceFile), "updateRequested");
    assert.equal(fileSectionLabelKey(replaceFile), "plannedChanges");
    const parsedReplace = parseUnifiedDiff(linesOf(replaceFile.diff));
    assert.deepEqual(
      parsedReplace.lines.map((entry) => [entry.kind, entry.oldLine, entry.line]),
      [
        ["hunk", undefined, undefined],
        ["remove", undefined, undefined],
        ["remove", undefined, undefined],
        ["add", undefined, undefined],
        ["add", undefined, undefined],
      ],
    );

    // write_files reconstruction (create, replace, and preview)
    const writeDetails = reconstructBatchDetails(
      "write_files",
      makeToolCall("write_files", {
        files: [
          { path: "src/new.ts", content: "hello\nworld\n", mode: "create" },
          { path: "src/old.ts", content: "replaced", mode: "replace" },
        ],
      }),
    );
    assert.ok(writeDetails);
    assert.equal(writeDetails.files.length, 2);
    const [created, rewritten] = writeDetails.files;
    assert.ok(created && rewritten);
    assert.equal(created.operation, "create");
    assert.equal(created.content, "hello\nworld\n");
    assert.equal(created.diff, "");
    assert.equal(fileStatusKey(created), "createRequested");
    assert.equal(fileSectionLabelKey(created), "plannedChanges");
    assert.equal(rewritten.operation, "rewrite");
    assert.equal(rewritten.content, "replaced");
    assert.equal(fileStatusKey(rewritten), "rewriteRequested");

    const previewWrite = reconstructBatchDetails(
      "write_files",
      makeToolCall("write_files", {
        files: [{ path: "src/new.ts", content: "hi", mode: "create" }],
        preview: true,
      }),
    );
    assert.ok(previewWrite?.files[0]);
    assert.equal(previewWrite.preview, true);
    assert.equal(previewWrite.files[0].preview, true);
    assert.equal(fileStatusKey(previewWrite.files[0]), "wouldCreate");
    assert.equal(fileSectionLabelKey(previewWrite.files[0]), "changes");

    // apply_patch reconstruction (add, move, delete, literal ++, anchored hunk, preview, invalid, error)
    const patchInput = [
      "*** Begin Patch",
      "*** Add File: src/add.ts",
      "+one",
      "+two",
      "*** Update File: src/move.ts",
      "*** Move to: src/moved.ts",
      "@@",
      "-before",
      "+after",
      "*** Delete File: src/gone.ts",
      "*** End Patch",
    ].join("\n");
    const patchDetails = reconstructBatchDetails(
      "apply_patch",
      makeToolCall("apply_patch", { input: patchInput }),
    );
    assert.ok(patchDetails);
    assert.equal(patchDetails.files.length, 3);
    const [added, moved, deleted] = patchDetails.files;
    assert.ok(added && moved && deleted);
    assert.equal(added.diff, "@@ -0,0 +1,2 @@\n+one\n+two");
    assert.equal(messages.render(messages.message(fileStatusKey(added))), "Create requested");
    assert.equal(moved.moveTo, "src/moved.ts");
    assert.equal(moved.diff, "@@\n-before\n+after");
    assert.equal(messages.render(messages.message(fileStatusKey(moved))), "Move requested");
    assert.equal(deleted.diff, "");
    assert.equal(messages.render(messages.message(fileStatusKey(deleted))), "Delete requested");

    const addPlus = reconstructBatchDetails(
      "apply_patch",
      makeToolCall("apply_patch", {
        input: "*** Begin Patch\n*** Add File: src/counter.ts\n+++ counter;\n*** End Patch",
      }),
    )?.files[0];
    assert.ok(addPlus);
    assert.equal(addPlus.diff, "@@ -0,0 +1,1 @@\n+++ counter;");
    const parsedAddPlus = parseUnifiedDiff(linesOf(addPlus.diff));
    const addPlusLine = parsedAddPlus.lines[1];
    assert.ok(addPlusLine);
    assert.equal(addPlusLine.kind, "add");
    assert.equal(addPlusLine.code, "++ counter;");

    const anchored = reconstructBatchDetails(
      "apply_patch",
      makeToolCall("apply_patch", {
        input:
          "*** Begin Patch\n*** Update File: src/anchor.ts\n@@ target\n-before\n+after\n*** End Patch",
      }),
    )?.files[0];
    assert.equal(anchored?.diff, "@@ target\n-before\n+after");

    const previewPatch = reconstructBatchDetails(
      "apply_patch",
      makeToolCall("apply_patch", { input: patchInput, preview: true }),
    );
    assert.ok(previewPatch);
    assert.equal(previewPatch.preview, true);
    assert.deepEqual(
      previewPatch.files.map((file) => [file.preview, fileStatusKey(file)]),
      [
        [true, "wouldCreate"],
        [true, "wouldMove"],
        [true, "wouldDelete"],
      ],
    );

    assert.equal(
      reconstructBatchDetails("apply_patch", makeToolCall("apply_patch", { input: "bad" })),
      undefined,
    );

    const failedRequest = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** End Patch" },
      { status: "error", output: "Match not found" },
    );
    const failedDetails = reconstructBatchDetails("apply_patch", failedRequest);
    assert.ok(failedDetails?.files[0]);
    assert.equal(failedDetails.files[0].status, undefined);
    assert.equal(failedDetails.files[0].requested, true);
    assert.equal(fileStatusKey(failedDetails.files[0]), "updateRequested");
    assert.equal(callErrorText(failedRequest, failedDetails), "Match not found");
  },
);

nodeTest("coerced previews and structured arguments reconstruct cleanly across all tools", () => {
  const write = makeToolCall("write_files", {
    preview: "true",
    files: { path: "src/a.ts", mode: "create", content: "hello" },
  });
  const writeWords = createEditingCardWords("write_files");
  assert.equal(writeWords.describe?.(write).verb.key, "cardPreviewedWrite");
  assert.equal(writeWords.description?.(write), "src/a.ts");
  const created = reconstructBatchDetails("write_files", write)?.files[0];
  assert.ok(created);
  assert.equal(fileStatusKey(created), "wouldCreate");
  assert.equal(created.content, "hello");

  const replace = makeToolCall("replace_text", {
    preview: "true",
    files: JSON.stringify([{ path: "src/a.ts", edits: { oldText: "hello", newText: "world" } }]),
  });
  assert.equal(
    createEditingCardWords("replace_text").describe?.(replace).verb.key,
    "cardPreviewedEdit",
  );
  const edited = reconstructBatchDetails("replace_text", replace)?.files[0];
  assert.ok(edited);
  assert.equal(fileStatusKey(edited), "wouldUpdate");
  assert.equal(edited.diff, "@@\n-hello\n+world");

  const patch = makeToolCall("apply_patch", {
    preview: "true",
    input: "*** Begin Patch\n*** Delete File: src/a.ts\n*** End Patch",
  });
  assert.equal(
    createEditingCardWords("apply_patch").describe?.(patch).verb.key,
    "cardPreviewedPatch",
  );
  const deleted = reconstructBatchDetails("apply_patch", patch)?.files[0];
  assert.ok(deleted);
  assert.equal(fileStatusKey(deleted), "wouldDelete");
});

nodeTest("error-only receipts recover requested files without replacing receipt metadata", () => {
  const { file: cardFile } = createEditingCardWords("write_files");
  assert.ok(cardFile);
  const files = [{ path: "new.ts", content: "Requested content" }];
  const details = {
    preview: false,
    modifiedFiles: ["/ws/already.ts"],
    files: [],
    error: "Write could not finish",
  };
  const call = makeToolCall("write_files", { files, preview: true }, { status: "error", details });
  const receipt = reconstructBatchDetails("write_files", call, parseBatchDetails(details));
  assert.ok(receipt);
  assert.equal(receipt.error, details.error);
  assert.deepEqual(receipt.modifiedFiles, details.modifiedFiles);
  assert.equal(receipt.preview, false);
  const recoveredFile = receipt.files[0];
  assert.ok(recoveredFile);
  assert.equal(recoveredFile.preview, false);
  assert.equal(recoveredFile.status, undefined);
  assert.equal(cardFile(call), "new.ts");

  const previewCall = makeToolCall(
    "write_files",
    { files },
    { status: "error", details: { ...details, preview: true } },
  );
  assert.equal(cardFile(previewCall), undefined);
});

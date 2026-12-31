import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { ReadonlyEditingExecution } from "../src/editing/contracts.ts";
import { toolResult } from "../src/tool-results.ts";
import {
  editingGuideline,
  formatEditingReceipt,
  prepareReplaceTextArguments,
  prepareWriteFilesArguments,
  buildEditingSubject,
  preparePreview,
} from "../src/editing/schemas.ts";

nodeTest("nested error summary retains uncertain status without implying no writes", () => {
  const receipt = toolResult({
    summary: "Multi-file batch failed",
    details: {
      error: "Commit status is uncertain",
      modifiedFiles: [],
      files: [
        {
          path: "/tmp/uncertain.txt",
          operation: "create",
          status: "uncertain",
          editsRequested: 1,
          editsApplied: 0,
          matches: [],
          diff: "",
          diffTruncated: false,
          warnings: [],
        },
        {
          path: "/tmp/unattempted.txt",
          operation: "create",
          status: "unattempted",
          editsRequested: 1,
          editsApplied: 0,
          matches: [],
          diff: "",
          diffTruncated: false,
          warnings: [],
        },
      ],
    },
  }).structuredContent;
  assert.partialDeepStrictEqual(receipt, {
    summary:
      "Editing failed (0 verified committed paths). files[0] uncertain; files[1] unattempted. Inspect error before retrying.",
  });
});

nodeTest(
  "tool subject and preview receipts preserve request context, limits, and failure evidence",
  () => {
    assert.deepEqual(preparePreview({ preview: "TRUE", keep: 1 }), { keep: 1, preview: true });
    assert.deepEqual(preparePreview({ preview: "0", keep: 1 }), { keep: 1, preview: false });
    assert.deepEqual(preparePreview({ preview: null, keep: 1 }), { keep: 1, preview: null });
    assert.deepEqual(preparePreview({ keep: 1 }), { keep: 1 });
    assert.throws(() => preparePreview({ preview: "maybe" }), /preview must be a boolean/);

    assert.deepEqual(
      buildEditingSubject("replace_text", {
        files: JSON.stringify([
          { path: "a.ts", edits: [] },
          { path: "b.ts", edits: [] },
        ]),
        preview: "true",
      }),
      { count: 2, preview: true, paths: ["a.ts", "b.ts"] },
    );
    assert.deepEqual(
      buildEditingSubject("replace_text", {
        files: { path: "single.ts", edits: [] },
      }),
      { count: 1, paths: ["single.ts"] },
    );
    assert.deepEqual(
      buildEditingSubject("write_files", {
        files: JSON.stringify({ path: "out.ts", content: "x", mode: "create" }),
      }),
      { count: 1, paths: ["out.ts"] },
    );
    assert.deepEqual(buildEditingSubject("write_files", { files: "{not-json" }), {});

    const previewExecution: ReadonlyEditingExecution = {
      summary: "Previewed 1 file",
      details: {
        preview: true,
        modifiedFiles: [],
        files: [
          {
            path: "file.ts",
            operation: "edit",
            status: "unattempted",
            preview: true,
            editsRequested: 1,
            editsApplied: 1,
            matches: [],
            diff: "-old\n+new\n",
            diffTruncated: false,
            warnings: [],
          },
        ],
      },
    };
    const oversizedCustom = formatEditingReceipt(previewExecution, {
      maxPreviewBytes: 40,
      truncatePreview: () => ({
        content: `head line\n${"z".repeat(200)}\ntail line`,
        truncated: false,
      }),
    });
    assert.equal(oversizedCustom.previewDiffTruncated, true);
    assert.equal(oversizedCustom.structuredReceipt.previewDiffTruncated, true);
    assert.match(oversizedCustom.previewDiff ?? "", /^head line\n\[Preview truncated\./);
    assert.equal((oversizedCustom.previewDiff ?? "").includes("z".repeat(50)), false);

    const customTruncated = formatEditingReceipt(previewExecution, {
      maxPreviewBytes: 200,
      truncatePreview: () => ({ content: "short", truncated: true }),
    });
    assert.equal(customTruncated.previewDiffTruncated, true);
    assert.match(customTruncated.previewDiff ?? "", /^short\n\[Preview truncated\./);

    const previewFailed: ReadonlyEditingExecution = {
      summary: "Could not find edits[0].oldText",
      details: {
        preview: true,
        modifiedFiles: [],
        error: "Could not find edits[0].oldText",
        files: [
          {
            path: "file.ts",
            operation: "edit",
            status: "failed",
            preview: true,
            editsRequested: 1,
            editsApplied: 0,
            matches: [],
            diff: "",
            diffTruncated: false,
            warnings: [],
          },
        ],
      },
    };
    const formattedPreviewFailure = formatEditingReceipt(previewFailed);
    assert.equal(formattedPreviewFailure.isError, true);
    assert.equal(
      formattedPreviewFailure.structuredReceipt.summary,
      "Preview failed. files[0] failed. No files written. Inspect error before retrying.",
    );

    const previewEmptyFailed: ReadonlyEditingExecution = {
      summary: "Invalid request",
      details: {
        preview: true,
        modifiedFiles: [],
        error: "Invalid request",
        files: [],
      },
    };
    assert.equal(
      formatEditingReceipt(previewEmptyFailed).structuredReceipt.summary,
      "Preview failed. No files written. Inspect error before retrying.",
    );

    const writeFailed: ReadonlyEditingExecution = {
      summary: "Could not find edits[0].oldText",
      details: {
        modifiedFiles: [],
        error: "Could not find edits[0].oldText",
        files: [
          {
            path: "file.ts",
            operation: "edit",
            status: "failed",
            editsRequested: 1,
            editsApplied: 0,
            matches: [],
            diff: "",
            diffTruncated: false,
            warnings: [],
          },
        ],
      },
    };
    assert.equal(
      formatEditingReceipt(writeFailed).structuredReceipt.summary,
      "Editing failed (0 verified committed paths). files[0] failed. Inspect error before retrying.",
    );
  },
);

nodeTest(
  "tool schemas retain preview clipping evidence and reject holes at their input indices",
  () => {
    // Surrogate pair clipping in previewPrefix.
    let seenByCustom = "";
    const emojiPreview: ReadonlyEditingExecution = {
      summary: "Previewed 1 file",
      details: {
        preview: true,
        modifiedFiles: [],
        files: [
          {
            path: "a",
            operation: "edit",
            status: "unattempted",
            preview: true,
            editsRequested: 1,
            editsApplied: 0,
            matches: [],
            diff: "😀rest",
            diffTruncated: false,
            warnings: [],
          },
        ],
      },
    };
    // "a\n" is 2 UTF-16 units; maxPreviewBytes: 2 => remaining = 3 => clips at index 1 of "😀rest" (mid-surrogate).
    const clipped = formatEditingReceipt(emojiPreview, {
      maxPreviewBytes: 2,
      truncatePreview: (text) => {
        seenByCustom = text;
        return { content: text, truncated: false };
      },
    });
    assert.equal(seenByCustom.isWellFormed(), true);
    assert.equal((clipped.previewDiff ?? "").isWellFormed(), true);
    assert.equal(clipped.previewDiffTruncated, true);

    // Negative maxPreviewBytes clamps to 0 and still returns a truncated footer instead of slicing from end.
    const negativeBudget = formatEditingReceipt(emojiPreview, { maxPreviewBytes: -10 });
    assert.equal(negativeBudget.previewDiffTruncated, true);
    assert.match(negativeBudget.previewDiff ?? "", /Preview truncated/);
    assert.doesNotMatch(negativeBudget.previewDiff ?? "", /rest/);

    // Empty diff with diffTruncated: true retains previewDiffTruncated and footer.
    const omittedOnly: ReadonlyEditingExecution = {
      summary: "Previewed 1 file",
      details: {
        preview: true,
        modifiedFiles: [],
        files: [
          {
            path: "huge.txt",
            operation: "edit",
            status: "unattempted",
            preview: true,
            editsRequested: 1,
            editsApplied: 0,
            matches: [],
            diff: "",
            diffTruncated: true,
            warnings: [],
          },
        ],
      },
    };
    const formattedOmitted = formatEditingReceipt(omittedOnly);
    assert.equal(formattedOmitted.previewDiffTruncated, true);
    assert.equal(formattedOmitted.structuredReceipt.previewDiffTruncated, true);
    assert.match(formattedOmitted.previewDiff ?? "", /^\[Preview truncated\./);

    // Sparse arrays materialize holes as explicit undefined and fail indexed validation.
    const sparseFiles: unknown[] = [];
    sparseFiles[1] = { path: "b.txt", content: "x", mode: "create" };
    assert.throws(
      () => prepareWriteFilesArguments({ files: sparseFiles }),
      /files\[0\]: Each file needs a string path/,
    );

    const sparseEdits: unknown[] = [];
    sparseEdits[1] = { oldText: "a", newText: "b" };
    assert.throws(
      () => prepareReplaceTextArguments({ files: [{ path: "a.txt", edits: sparseEdits }] }),
      /files\[0\]: edits\[0\]: Each edit needs string oldText and newText fields/,
    );

    // editingGuideline returns "" when no recognized editing writers are active.
    assert.equal(editingGuideline([], "claude-sonnet", false), "");
    assert.equal(editingGuideline(["read", "grep"], "gemini-4-neon", true), "");
  },
);

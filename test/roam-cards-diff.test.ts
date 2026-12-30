import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import type { ToolCall } from "@earendil-works/pi-roam/v1/web/transcript";
import { parseBatchDetails, reconstructBatchDetails } from "../roam/card-receipts.ts";
import {
  callErrorText,
  createEditingCardWords,
  filePathRules,
  fileSectionLabelKey,
  fileStatusKey,
} from "../roam/card-words.ts";
import { type ApplyEditsTool, messages } from "../roam/contract.ts";
import { linesOf, parseUnifiedDiff, sliceParsedDiff } from "../roam/diff-parser.ts";
import {
  type CompiledCardsModule,
  loadCompiledCardsModule,
  makeToolCall,
  renderCardDetail,
  REPO_ROOT,
} from "./roam-plugin-support.ts";

nodeTest(
  "roam web reconstructs requested edit details from call.args without inventing per-file outcomes",
  () => {
    const reconstructed = (tool: ApplyEditsTool, call: ToolCall) => {
      const details = reconstructBatchDetails(tool, call);
      if (details === undefined) {
        throw new Error(`Expected reconstructed details for ${tool}`);
      }
      return details;
    };
    const fileAt = (details: ReturnType<typeof reconstructBatchDetails>, index: number) => {
      if (details === undefined) {
        throw new Error("Expected reconstructed details");
      }
      const file = details.files[index];
      if (file === undefined) {
        throw new Error(`Expected reconstructed file at index ${index}`);
      }
      return file;
    };
    const diffLineAt = (lines: ReturnType<typeof parseUnifiedDiff>["lines"], index: number) => {
      const line = lines[index];
      if (line === undefined) {
        throw new Error(`Expected diff line ${index}`);
      }
      return line;
    };

    const replaceDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [
          {
            path: "src/a.ts",
            edits: [{ oldText: "alpha\nbeta", newText: "ALPHA\nBETA" }],
          },
        ],
      }),
    );
    assert.equal(replaceDetails.preview, false);
    assert.deepEqual(replaceDetails.modifiedFiles, []);
    assert.equal(replaceDetails.files.length, 1);
    const replaceFile = fileAt(replaceDetails, 0);
    assert.equal(replaceFile.path, "src/a.ts");
    assert.equal(replaceFile.operation, "edit");
    assert.equal(replaceFile.status, undefined);
    assert.equal(replaceFile.requested, true);
    assert.equal(replaceFile.diff, "@@\n-alpha\n-beta\n+ALPHA\n+BETA");
    assert.equal(replaceFile.content, undefined);
    assert.equal(fileStatusKey(replaceFile), "updateRequested");
    assert.equal(fileSectionLabelKey(replaceFile), "plannedChanges");
    assert.deepEqual(filePathRules(replaceFile), {
      primaryPath: "src/a.ts",
      linkSource: true,
      linkTarget: false,
    });
    const signedDiff = parseUnifiedDiff(linesOf(replaceFile.diff));
    assert.equal(diffLineAt(signedDiff.lines, 0).kind, "hunk");
    assert.equal(diffLineAt(signedDiff.lines, 1).kind, "remove");
    assert.equal(diffLineAt(signedDiff.lines, 1).line, undefined);
    assert.equal(diffLineAt(signedDiff.lines, 1).oldLine, undefined);
    assert.equal(diffLineAt(signedDiff.lines, 2).kind, "remove");
    assert.equal(diffLineAt(signedDiff.lines, 3).kind, "add");
    assert.equal(diffLineAt(signedDiff.lines, 3).line, undefined);
    const addedTrailingDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [{ path: "src/a.ts", edits: [{ oldText: "alpha", newText: "alpha\n" }] }],
      }),
    );
    assert.equal(
      fileAt(addedTrailingDetails, 0).diff,
      "@@\n-alpha\n\\ No newline at end of file\n+alpha",
    );
    const removedTrailingDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [{ path: "src/a.ts", edits: [{ oldText: "alpha\n", newText: "alpha" }] }],
      }),
    );
    assert.equal(
      fileAt(removedTrailingDetails, 0).diff,
      "@@\n-alpha\n+alpha\n\\ No newline at end of file",
    );
    const changedAddedTrailingDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [
          {
            path: "src/a.ts",
            edits: [{ oldText: "alpha\nbeta", newText: "ALPHA\nBETA\n" }],
          },
        ],
      }),
    );
    assert.equal(
      fileAt(changedAddedTrailingDetails, 0).diff,
      "@@\n-alpha\n-beta\n\\ No newline at end of file\n+ALPHA\n+BETA",
    );
    const changedRemovedTrailingDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [
          {
            path: "src/a.ts",
            edits: [{ oldText: "alpha\nbeta\n", newText: "ALPHA\nBETA" }],
          },
        ],
      }),
    );
    assert.equal(
      fileAt(changedRemovedTrailingDetails, 0).diff,
      "@@\n-alpha\n-beta\n+ALPHA\n+BETA\n\\ No newline at end of file",
    );
    const insertBeforeDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [
          {
            path: "src/a.ts",
            edits: [{ oldText: "anchor\nnext", newText: "inserted", insert: "before" }],
          },
        ],
      }),
    );
    assert.equal(fileAt(insertBeforeDetails, 0).diff, "@@\n+inserted\n anchor\n next");
    const insertAfterDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [
          {
            path: "src/a.ts",
            edits: [{ oldText: "anchor", newText: "one\ntwo", insert: "after" }],
          },
        ],
      }),
    );
    assert.equal(fileAt(insertAfterDetails, 0).diff, "@@\n anchor\n+one\n+two");
    const rangeDetails = reconstructed(
      "replace_text",
      makeToolCall("replace_text", {
        files: [
          {
            path: "src/a.ts",
            edits: [{ oldText: "alpha", endText: "omega", newText: "middle" }],
          },
        ],
      }),
    );
    assert.equal(fileAt(rangeDetails, 0).diff, "@@\n-alpha\n...\n-omega\n+middle");

    const writeDetails = reconstructed(
      "write_files",
      makeToolCall("write_files", {
        files: [
          { path: "src/new.ts", content: "hello\nworld\n", mode: "create" },
          { path: "src/old.ts", content: "replaced", mode: "replace" },
        ],
      }),
    );
    assert.equal(writeDetails.files.length, 2);
    const created = fileAt(writeDetails, 0);
    assert.equal(created.path, "src/new.ts");
    assert.equal(created.operation, "create");
    assert.equal(created.content, "hello\nworld\n");
    assert.equal(created.diff, "");
    assert.equal(created.status, undefined);
    assert.equal(created.requested, true);
    assert.equal(fileStatusKey(created), "createRequested");
    assert.equal(fileSectionLabelKey(created), "plannedChanges");
    assert.deepEqual(filePathRules(created), {
      primaryPath: "src/new.ts",
      linkSource: true,
      linkTarget: false,
    });
    const rewritten = fileAt(writeDetails, 1);
    assert.equal(rewritten.path, "src/old.ts");
    assert.equal(rewritten.operation, "rewrite");
    assert.equal(rewritten.content, "replaced");
    assert.equal(fileStatusKey(rewritten), "rewriteRequested");
    assert.deepEqual(filePathRules(rewritten), {
      primaryPath: "src/old.ts",
      linkSource: true,
      linkTarget: false,
    });

    const previewWrite = reconstructed(
      "write_files",
      makeToolCall("write_files", {
        files: [{ path: "src/new.ts", content: "hi", mode: "create" }],
        preview: true,
      }),
    );
    assert.equal(previewWrite.preview, true);
    const previewCreated = fileAt(previewWrite, 0);
    assert.equal(previewCreated.preview, true);
    assert.equal(previewCreated.status, undefined);
    assert.equal(fileStatusKey(previewCreated), "wouldCreate");
    assert.equal(fileSectionLabelKey(previewCreated), "changes");
    assert.deepEqual(filePathRules(previewCreated), {
      primaryPath: undefined,
      linkSource: false,
      linkTarget: false,
    });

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
    const patchDetails = reconstructed(
      "apply_patch",
      makeToolCall("apply_patch", { input: patchInput }),
    );
    assert.equal(patchDetails.files.length, 3);
    const added = fileAt(patchDetails, 0);
    assert.equal(added.path, "src/add.ts");
    assert.equal(added.operation, "create");
    assert.equal(added.diff, "@@ -0,0 +1,2 @@\n+one\n+two");
    assert.equal(added.status, undefined);
    assert.equal(added.requested, true);
    assert.equal(fileStatusKey(added), "createRequested");
    assert.equal(messages.render(messages.message(fileStatusKey(added))), "Create requested");
    const moved = fileAt(patchDetails, 1);
    assert.equal(moved.path, "src/move.ts");
    assert.equal(moved.operation, "move");
    assert.equal(moved.moveTo, "src/moved.ts");
    assert.equal(moved.diff, "@@\n-before\n+after");
    assert.equal(fileStatusKey(moved), "moveRequested");
    assert.equal(messages.render(messages.message(fileStatusKey(moved))), "Move requested");
    assert.deepEqual(filePathRules(moved), {
      primaryPath: "src/move.ts",
      linkSource: true,
      linkTarget: true,
    });
    const deleted = fileAt(patchDetails, 2);
    assert.equal(deleted.path, "src/gone.ts");
    assert.equal(deleted.operation, "delete");
    assert.equal(deleted.diff, "");
    assert.equal(fileStatusKey(deleted), "deleteRequested");
    assert.equal(messages.render(messages.message(fileStatusKey(deleted))), "Delete requested");
    assert.deepEqual(filePathRules(deleted), {
      primaryPath: "src/gone.ts",
      linkSource: true,
      linkTarget: false,
    });

    const addPlusDetails = reconstructed(
      "apply_patch",
      makeToolCall("apply_patch", {
        input: "*** Begin Patch\n*** Add File: src/counter.ts\n+++ counter;\n*** End Patch",
      }),
    );
    const addPlusFile = fileAt(addPlusDetails, 0);
    assert.equal(addPlusFile.diff, "@@ -0,0 +1,1 @@\n+++ counter;");
    const addPlusDiff = parseUnifiedDiff(linesOf(addPlusFile.diff));
    assert.equal(diffLineAt(addPlusDiff.lines, 0).kind, "hunk");
    assert.equal(diffLineAt(addPlusDiff.lines, 1).kind, "add");
    assert.equal(diffLineAt(addPlusDiff.lines, 1).code, "++ counter;");
    const anchoredDetails = reconstructed(
      "apply_patch",
      makeToolCall("apply_patch", {
        input:
          "*** Begin Patch\n*** Update File: src/anchor.ts\n@@ target\n-before\n+after\n*** End Patch",
      }),
    );
    assert.equal(fileAt(anchoredDetails, 0).diff, "@@ target\n-before\n+after");

    const previewPatch = reconstructed(
      "apply_patch",
      makeToolCall("apply_patch", { input: patchInput, preview: true }),
    );
    assert.equal(previewPatch.preview, true);
    const previewAdded = fileAt(previewPatch, 0);
    const previewMoved = fileAt(previewPatch, 1);
    const previewDeleted = fileAt(previewPatch, 2);
    assert.equal(fileStatusKey(previewAdded), "wouldCreate");
    assert.equal(fileStatusKey(previewMoved), "wouldMove");
    assert.equal(fileStatusKey(previewDeleted), "wouldDelete");
    assert.deepEqual(filePathRules(previewMoved), {
      primaryPath: "src/move.ts",
      linkSource: true,
      linkTarget: false,
    });
    assert.deepEqual(filePathRules(previewDeleted), {
      primaryPath: "src/gone.ts",
      linkSource: true,
      linkTarget: false,
    });
    assert.equal(previewAdded.preview, true);
    assert.equal(previewMoved.preview, true);
    assert.equal(previewDeleted.preview, true);

    assert.equal(
      reconstructBatchDetails("apply_patch", makeToolCall("apply_patch", { input: "bad" })),
      undefined,
    );

    const failedRequest = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** End Patch" },
      { status: "error", output: "Match not found" },
    );
    const failedDetails = reconstructed("apply_patch", failedRequest);
    const failedFile = fileAt(failedDetails, 0);
    assert.equal(failedFile.status, undefined);
    assert.equal(failedFile.requested, true);
    assert.equal(fileStatusKey(failedFile), "updateRequested");
    assert.equal(fileSectionLabelKey(failedFile), "plannedChanges");
    assert.equal(callErrorText(failedRequest, failedDetails), "Match not found");
  },
);

nodeTest(
  "parseUnifiedDiff strips outer headers, preserves ---/+++ lines inside hunks, numbers removed lines on the old side, and tracks both sides across hunks",
  () => {
    const rawDiff = [
      "--- a/notes.md",
      "+++ b/notes.md",
      "@@ -10,4 +20,5 @@",
      " intro",
      "--- old horizontal rule",
      "+++ new plus header",
      "+after",
      " tail",
      "\\ No newline at end of file",
      "@@ -40,2 +50,2 @@",
      "-old fifty",
      "+new fifty",
      " keep fifty-one",
    ].join("\n");

    const rawLines = linesOf(`${rawDiff}\n`);
    assert.equal(rawLines.length, 13);
    assert.deepEqual(linesOf(""), []);
    assert.deepEqual(linesOf("single"), ["single"]);

    const parsed = parseUnifiedDiff(rawLines);
    assert.equal(parsed.lines.length, 11);
    assert.equal(
      parsed.lines.some(
        (entry) => entry.code.includes("a/notes.md") || entry.code.includes("b/notes.md"),
      ),
      false,
    );

    assert.deepEqual(parsed.lines[0], {
      kind: "hunk",
      sign: "",
      code: "@@ -10,4 +20,5 @@",
      line: undefined,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: undefined,
      plain: true,
    });
    assert.deepEqual(parsed.lines[1], {
      kind: "same",
      sign: " ",
      code: "intro",
      line: 20,
      oldLine: 10,
      oldIndex: 0,
      newIndex: 0,
      plain: false,
    });
    assert.deepEqual(parsed.lines[2], {
      kind: "remove",
      sign: "-",
      code: "-- old horizontal rule",
      line: undefined,
      oldLine: 11,
      oldIndex: 1,
      newIndex: undefined,
      plain: false,
    });
    assert.deepEqual(parsed.lines[3], {
      kind: "add",
      sign: "+",
      code: "++ new plus header",
      line: 21,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: 1,
      plain: false,
    });
    assert.deepEqual(parsed.lines[4], {
      kind: "add",
      sign: "+",
      code: "after",
      line: 22,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: 2,
      plain: false,
    });
    assert.deepEqual(parsed.lines[5], {
      kind: "same",
      sign: " ",
      code: "tail",
      line: 23,
      oldLine: 12,
      oldIndex: 2,
      newIndex: 3,
      plain: false,
    });
    assert.deepEqual(parsed.lines[6], {
      kind: "same",
      sign: "",
      code: "\\ No newline at end of file",
      line: undefined,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: undefined,
      plain: true,
    });
    assert.deepEqual(parsed.lines[7], {
      kind: "hunk",
      sign: "",
      code: "@@ -40,2 +50,2 @@",
      line: undefined,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: undefined,
      plain: true,
    });
    assert.deepEqual(parsed.lines[8], {
      kind: "remove",
      sign: "-",
      code: "old fifty",
      line: undefined,
      oldLine: 40,
      oldIndex: 3,
      newIndex: undefined,
      plain: false,
    });
    assert.deepEqual(parsed.lines[9], {
      kind: "add",
      sign: "+",
      code: "new fifty",
      line: 50,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: 4,
      plain: false,
    });
    assert.deepEqual(parsed.lines[10], {
      kind: "same",
      sign: " ",
      code: "keep fifty-one",
      line: 51,
      oldLine: 41,
      oldIndex: 4,
      newIndex: 5,
      plain: false,
    });

    assert.equal(parsed.oldText, "intro\n-- old horizontal rule\ntail\nold fifty\nkeep fifty-one");
    assert.equal(
      parsed.newText,
      "intro\n++ new plus header\nafter\ntail\nnew fifty\nkeep fifty-one",
    );

    const sliced = sliceParsedDiff(parsed, 4);
    assert.equal(sliced.lines.length, 4);
    assert.equal(sliced.oldText, "intro\n-- old horizontal rule");
    assert.equal(sliced.newText, "intro\n++ new plus header");
    const slicedRemove = sliced.lines[2];
    const slicedAdd = sliced.lines[3];
    if (slicedRemove === undefined || slicedAdd === undefined) {
      throw new Error("Expected sliced remove and add lines");
    }
    assert.equal(slicedRemove.oldIndex, 1);
    assert.equal(slicedRemove.oldLine, 11);
    assert.equal(slicedRemove.line, undefined);
    assert.equal(slicedAdd.newIndex, 1);
    assert.equal(slicedAdd.line, 21);
  },
);

nodeTest(
  "the transcript diff gutter wraps sign, padding, and number together in each lineLink (#089)",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);
    const markup = renderCardDetail(
      cards,
      makeToolCall(
        "apply_patch",
        {},
        {
          details: {
            files: [
              {
                path: "src/a.ts",
                operation: "patch",
                status: "applied",
                diff: "@@ -7,5 +7,6 @@\n seven\n eight\n nine\n ten\n eleven\n+twelve",
              },
            ],
          },
        },
      ),
    );
    assert.ok(
      markup.includes(
        '<span class="gutter"><button aria-label="Open line 7" class="lineLink" data-apply-edits-line="7" type="button"><span>  <span class="lineNumber">7</span></span></button></span>',
      ),
    );
    assert.ok(
      markup.includes(
        '<span class="gutter"><button aria-label="Open line 12" class="lineLink" data-apply-edits-line="12" type="button"><span>+<span class="lineNumber">12</span></span></button></span>',
      ),
    );
  },
);

nodeTest(
  "FileDiffBlock effectiveShown clamping resolves stale scrolled shown range to from: 0 when collapsed to 12 lines (#090)",
  async (t) => {
    const { effectiveShownLines, sideShown, mergeDiffColors } = await loadCompiledCardsModule(t);

    const rawLines = ["@@ -1,100 +1,100 @@"];
    for (let index = 1; index <= 100; index++) {
      rawLines.push(`+const line${index} = ${index};`);
    }
    const parsed = parseUnifiedDiff(rawLines);
    const collapsed = sliceParsedDiff(parsed, 12);
    const staleShown = { from: 64, to: 128 };

    assert.equal(effectiveShownLines(staleShown, collapsed.lines.length), undefined);
    assert.equal(effectiveShownLines({ from: 12, to: 64 }, collapsed.lines.length), undefined);
    assert.deepEqual(effectiveShownLines({ from: 0, to: 64 }, collapsed.lines.length), {
      from: 0,
      to: 64,
    });
    assert.deepEqual(effectiveShownLines(staleShown, parsed.lines.length), staleShown);

    const effective = effectiveShownLines(staleShown, collapsed.lines.length);
    assert.equal(sideShown(collapsed, "oldIndex", effective), undefined);
    assert.equal(sideShown(collapsed, "newIndex", effective), undefined);

    const oldColors = { from: 0, lines: [] };
    const newColors = {
      from: 0,
      lines: collapsed.newText.split("\n").map((text) => [{ content: text }]),
    };
    const merged = mergeDiffColors(collapsed, oldColors, newColors, staleShown);
    assert.equal(merged.from, 0);
    assert.equal(merged.lines.length, 12);
    assert.deepEqual(merged.lines[0], [{ content: "@@ -1,100 +1,100 @@" }]);
    assert.deepEqual(merged.lines[1], [{ content: "const line1 = 1;" }]);
  },
);

nodeTest(
  "cards.module.css places .toggle touch target rules in the joint touch/narrow media query with no width-only duplicate (#093a)",
  async () => {
    const css = await readFile(join(REPO_ROOT, "roam", "cards.module.css"), "utf8");
    assert.equal(/@media\s*\(\s*width\s*<\s*48rem\s*\)\s*\{/u.test(css), false);

    const jointMatch =
      /@media\s*\(\s*width\s*<\s*48rem\s*\),\s*\(\s*pointer:\s*coarse\s*\),\s*\(\s*hover:\s*none\s*\)\s*\{([\s\S]*?)\n\}/u.exec(
        css,
      );
    if (jointMatch === null) {
      throw new Error("Expected joint touch/narrow media block in roam/cards.module.css");
    }
    const jointBody = jointMatch[1] ?? "";
    assert.match(
      jointBody,
      /\.toggle\s*\{[^}]*min-block-size:\s*var\(--semantic-dimension-size-x-large\);[^}]*margin-block-end:\s*0;/u,
    );
    assert.match(jointBody, /\.toggle::after\s*\{[^}]*inset-block:\s*0;/u);
  },
);

nodeTest(
  "parseUnifiedDiff skips multi-file headers and git extended headers, preserves headerless body ---/+++ lines, and treats in-hunk blank lines as context (#094)",
  () => {
    const multiFileGitDiff = [
      "diff --git a/first.md b/first.md",
      "index 1111111..2222222 100644",
      "--- a/first.md",
      "+++ b/first.md",
      "@@ -1,2 +1,2 @@",
      "--- rule one",
      "+++ rule two",
      " keep",
      "diff --git a/second.md b/second-renamed.md",
      "old mode 100644",
      "new mode 100755",
      "similarity index 95%",
      "rename from second.md",
      "rename to second-renamed.md",
      "index 3333333..4444444",
      "--- a/second.md",
      "+++ b/second-renamed.md",
      "@@ -5 +5 @@",
      "--- inner remove",
      "+++ inner add",
      "diff --git a/new.txt b/new.txt",
      "new file mode 100644",
      "index 0000000..5555555",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,1 @@",
      "+created",
      "diff --git a/deleted.txt b/deleted.txt",
      "deleted file mode 100644",
      "index 6666666..0000000",
      "--- a/deleted.txt",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-gone",
      "diff --git a/copied.txt b/copied-dest.txt",
      "dissimilarity index 80%",
      "copy from copied.txt",
      "copy to copied-dest.txt",
      "index 7777777..8888888 100644",
      "--- a/copied.txt",
      "+++ b/copied-dest.txt",
      "@@ -1,1 +1,1 @@",
      "-src",
      "+dst",
    ];
    const parsedMulti = parseUnifiedDiff(multiFileGitDiff);
    assert.deepEqual(
      parsedMulti.lines.map((entry) => ({
        kind: entry.kind,
        sign: entry.sign,
        code: entry.code,
        oldLine: entry.oldLine,
        line: entry.line,
      })),
      [
        { kind: "hunk", sign: "", code: "@@ -1,2 +1,2 @@", oldLine: undefined, line: undefined },
        { kind: "remove", sign: "-", code: "-- rule one", oldLine: 1, line: undefined },
        { kind: "add", sign: "+", code: "++ rule two", oldLine: undefined, line: 1 },
        { kind: "same", sign: " ", code: "keep", oldLine: 2, line: 2 },
        { kind: "hunk", sign: "", code: "@@ -5 +5 @@", oldLine: undefined, line: undefined },
        { kind: "remove", sign: "-", code: "-- inner remove", oldLine: 5, line: undefined },
        { kind: "add", sign: "+", code: "++ inner add", oldLine: undefined, line: 5 },
        { kind: "hunk", sign: "", code: "@@ -0,0 +1,1 @@", oldLine: undefined, line: undefined },
        { kind: "add", sign: "+", code: "created", oldLine: undefined, line: 1 },
        { kind: "hunk", sign: "", code: "@@ -1,1 +0,0 @@", oldLine: undefined, line: undefined },
        { kind: "remove", sign: "-", code: "gone", oldLine: 1, line: undefined },
        { kind: "hunk", sign: "", code: "@@ -1,1 +1,1 @@", oldLine: undefined, line: undefined },
        { kind: "remove", sign: "-", code: "src", oldLine: 1, line: undefined },
        { kind: "add", sign: "+", code: "dst", oldLine: undefined, line: 1 },
      ],
    );

    const multiWithoutGitHeaders = [
      "--- a/one.ts",
      "+++ b/one.ts",
      "@@ -1,1 +1,1 @@",
      "-a",
      "+b",
      "--- a/two.ts",
      "+++ b/two.ts",
      "@@ -1,1 +1,1 @@",
      "-c",
      "+d",
    ];
    const parsedMultiPlain = parseUnifiedDiff(multiWithoutGitHeaders);
    assert.deepEqual(
      parsedMultiPlain.lines.map((entry) => ({ kind: entry.kind, code: entry.code })),
      [
        { kind: "hunk", code: "@@ -1,1 +1,1 @@" },
        { kind: "remove", code: "a" },
        { kind: "add", code: "b" },
        { kind: "hunk", code: "@@ -1,1 +1,1 @@" },
        { kind: "remove", code: "c" },
        { kind: "add", code: "d" },
      ],
    );

    const headerlessBody = [
      "--- a/doc.md",
      "+++ b/doc.md",
      " intro",
      "--- markdown divider",
      "+++ markdown heading",
    ];
    const parsedHeaderless = parseUnifiedDiff(headerlessBody);
    assert.deepEqual(
      parsedHeaderless.lines.map((entry) => ({
        kind: entry.kind,
        sign: entry.sign,
        code: entry.code,
      })),
      [
        { kind: "same", sign: " ", code: "intro" },
        { kind: "remove", sign: "-", code: "-- markdown divider" },
        { kind: "add", sign: "+", code: "++ markdown heading" },
      ],
    );

    const blankContextDiff = [
      "",
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -10,4 +10,4 @@",
      " const a = 1;",
      "",
      "-const b = 2;",
      "+const b = 3;",
      " const c = 4;",
      "",
    ];
    const parsedBlank = parseUnifiedDiff(blankContextDiff);
    assert.deepEqual(parsedBlank.lines[0], {
      kind: "same",
      sign: "",
      code: "",
      line: undefined,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: undefined,
      plain: true,
    });
    assert.deepEqual(parsedBlank.lines[3], {
      kind: "same",
      sign: " ",
      code: "",
      line: 11,
      oldLine: 11,
      oldIndex: 1,
      newIndex: 1,
      plain: false,
    });
    assert.equal(parsedBlank.lines[4]?.oldLine, 12);
    assert.equal(parsedBlank.lines[5]?.line, 12);
    assert.equal(parsedBlank.lines[6]?.oldLine, 13);
    assert.equal(parsedBlank.lines[6].line, 13);
    assert.deepEqual(parsedBlank.lines[7], {
      kind: "same",
      sign: "",
      code: "",
      line: undefined,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: undefined,
      plain: true,
    });
    assert.equal(parsedBlank.oldText, "const a = 1;\n\nconst b = 2;\nconst c = 4;");
    assert.equal(parsedBlank.newText, "const a = 1;\n\nconst b = 3;\nconst c = 4;");
  },
);

nodeTest("diff metadata is paired, and a bare CR consumes one context line (L12-HE-01–03)", () => {
  assert.deepEqual(parseUnifiedDiff(["+++ heading", "--- rule"]).contents, [
    "++ heading",
    "-- rule",
  ]);
  assert.deepEqual(parseUnifiedDiff(["--- rule", "+heading"]).contents, ["-- rule", "heading"]);

  const underline = "=".repeat(67);
  assert.deepEqual(
    parseUnifiedDiff([
      underline,
      "Index: x.ts",
      `${underline}\r`,
      "--- x.ts",
      "+++ x.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
    ]).contents,
    [underline, "@@ -1 +1 @@", "a", "b"],
  );
  const body = ["Index: literal content", underline];
  assert.deepEqual(parseUnifiedDiff(["+start", ...body]).contents, ["start", ...body]);
  assert.deepEqual(parseUnifiedDiff(["@@", ...body]).contents, ["@@", ...body]);
  assert.deepEqual(parseUnifiedDiff(["Index: unpaired", "+start"]).contents, [
    "Index: unpaired",
    "start",
  ]);

  const parsed = parseUnifiedDiff([
    "@@ -10,2 +20,2 @@\r",
    "\r",
    "-before\r",
    "+after\r",
    "--- a/next.ts\r",
    "+++ b/next.ts\r",
  ]);
  assert.deepEqual(
    parsed.lines.map(({ kind, code, oldLine, line }) => [kind, code, oldLine, line]),
    [
      ["hunk", "@@ -10,2 +20,2 @@\r", undefined, undefined],
      ["same", "\r", 10, 20],
      ["remove", "before\r", 11, undefined],
      ["add", "after\r", undefined, 21],
    ],
  );
  assert.equal(parsed.oldText, "\r\nbefore\r");
  assert.equal(parsed.newText, "\r\nafter\r");
});

nodeTest("diff anchors can be unnumbered and slices preserve full results (L12-HE-04–05)", () => {
  const raw = ["@@ -10,4 +20,5 @@ anchor", "-before", "+after"];
  const numbered = parseUnifiedDiff(raw);
  const unnumbered = parseUnifiedDiff(raw, { numbered: false });
  assert.equal(numbered.lines[1]?.oldLine, 10);
  assert.equal(numbered.lines[2]?.line, 20);
  assert.deepEqual(unnumbered.contents, numbered.contents);
  assert.equal(unnumbered.lines[1]?.oldLine, undefined);
  assert.equal(unnumbered.lines[2]?.line, undefined);
  assert.deepEqual(sliceParsedDiff(numbered, -1), parseUnifiedDiff([]));
  assert.deepEqual(sliceParsedDiff(numbered, 0), parseUnifiedDiff([]));
  assert.equal(sliceParsedDiff(numbered, raw.length), numbered);
  assert.equal(sliceParsedDiff(numbered, raw.length + 1), numbered);
});

nodeTest(
  "replacement previews detect every line ending without normalizing the input again (L12-HE-15)",
  (t) => {
    const oldText = "before\r\n";
    const newText = "after\r";
    const call = makeToolCall("replace_text", {
      files: [{ path: "x.ts", edits: [{ oldText, newText }] }],
    });
    const normalize = t.mock.method(String.prototype, "replaceAll");
    const request = reconstructBatchDetails("replace_text", call);
    normalize.mock.restore();
    assert.equal(normalize.mock.callCount(), 0);
    assert.equal(request?.files[0]?.diff, "@@\n-before\n+after");
    const noEnding = makeToolCall("replace_text", {
      files: [{ path: "x.ts", edits: [{ oldText: "before\n", newText: "after" }] }],
    });
    assert.equal(
      reconstructBatchDetails("replace_text", noEnding)?.files[0]?.diff,
      "@@\n-before\n+after\n\\ No newline at end of file",
    );
  },
);

nodeTest("diff colors reuse plain tokens and the empty result (L12-HE-16–17)", async (t) => {
  const { mergeDiffColors } = await loadCompiledCardsModule(t);
  const parsed = parseUnifiedDiff([
    "@@ -1 +1 @@",
    "-before",
    "+after",
    "\\ No newline at end of file",
  ]);
  const oldColors = { from: 0, lines: [[{ content: "before" }]] };
  const newColors = { from: 0, lines: [[{ content: "after" }]] };
  const merged = mergeDiffColors(parsed, oldColors, newColors, undefined);
  const recolored = mergeDiffColors(
    parsed,
    oldColors,
    { from: 0, lines: [[{ content: "after" }]] },
    undefined,
  );
  assert.deepEqual(merged.lines[0], [{ content: "@@ -1 +1 @@" }]);
  assert.equal(merged.lines[0], recolored.lines[0]);
  assert.deepEqual(merged.lines[3], [{ content: "\\ No newline at end of file" }]);
  assert.equal(merged.lines[3], recolored.lines[3]);

  const empty = { from: 0, lines: [] };
  const noColors = mergeDiffColors(parsed, empty, empty, undefined);
  assert.deepEqual(noColors, empty);
  assert.equal(mergeDiffColors(parsed, empty, empty, { from: 1, to: 2 }), noColors);
});

nodeTest(
  "diff links subscribe once per file and empty sides skip highlighting (L12-HE-18–19)",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);
    const path = "/ws/a.ts";
    const render = (diff: string, preview = false): string => {
      cards.cardTrace.links.length = 0;
      cards.cardTrace.messages.length = 0;
      cards.cardTrace.colors.length = 0;
      return renderCardDetail(
        cards,
        makeToolCall(
          "apply_patch",
          {},
          {
            details: {
              preview,
              files: [{ path, operation: "patch", status: "applied", preview, diff }],
            },
          },
        ),
      );
    };

    const short = render("@@ -0,0 +7,1 @@\n+a");
    assert.match(short, /data-apply-edits-line="7"/u);
    const shortCatalogReads = cards.cardTrace.messages.length;
    assert.deepEqual(cards.cardTrace.links, [path, path]);

    const longer = render("@@ -0,0 +7,3 @@\n+a\n+b\n+c");
    assert.match(longer, /data-apply-edits-line="9"/u);
    assert.deepEqual(cards.cardTrace.links, [path, path]);
    assert.equal(cards.cardTrace.messages.length, shortCatalogReads);
    assert.deepEqual(cards.cardTrace.colors, [
      { text: "", language: undefined },
      { text: "a\nb\nc", language: "typescript" },
    ]);

    const preview = render("@@ -7,1 +0,0 @@\n-", true);
    assert.doesNotMatch(preview, /data-apply-edits-line=/u);
    assert.deepEqual(cards.cardTrace.links, [path]);
    assert.deepEqual(cards.cardTrace.colors, [
      { text: "", language: "typescript" },
      { text: "", language: undefined },
    ]);
  },
);

nodeTest(
  "requested patch anchors don't number lines, while requested creates do (L12-HE-04)",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);
    const markup = renderCardDetail(
      cards,
      makeToolCall("apply_patch", {
        input: [
          "*** Begin Patch",
          "*** Update File: existing.ts",
          "@@ -10,4 +20,5 @@",
          "-before",
          "+after",
          "*** Add File: new.ts",
          "+created",
          "*** End Patch",
        ].join("\n"),
      }),
    );
    assert.match(markup, /class="gutter">-<\/span><span class="diffCode">before/u);
    assert.match(markup, /class="gutter">\+<\/span><span class="diffCode">after/u);
    assert.match(markup, /class="gutter">\+1<\/span><span class="diffCode">created/u);
  },
);

nodeTest(
  "header-only receipts have no diff snippet, and deleted or zero lines can't link (L12-HE-20–21)",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);
    const rename = {
      path: "/ws/old.ts",
      moveTo: "/ws/new.ts",
      operation: "move",
      status: "applied",
      diff: "diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n",
    };
    const removed = {
      path: "/ws/deleted.ts",
      operation: "delete",
      status: "applied",
      diff: "@@ -1,2 +1,1 @@\n-removed\n retained context\n",
    };
    const renamed = renderCardDetail(
      cards,
      makeToolCall("apply_patch", {}, { details: { files: [rename] } }),
    );
    assert.match(renamed, /Moved/u);
    assert.doesNotMatch(renamed, /data-language="diff"|>Changes</u);

    cards.cardTrace.links.length = 0;
    const batch = renderCardDetail(
      cards,
      makeToolCall("apply_patch", {}, { details: { files: [rename, removed] } }),
    );
    assert.equal([...batch.matchAll(/data-language="diff"/gu)].length, 1);
    assert.match(batch, /retained context/u);
    assert.doesNotMatch(batch, /data-apply-edits-line=/u);
    assert.deepEqual(cards.cardTrace.links, [rename.moveTo]);

    const zero = renderCardDetail(
      cards,
      makeToolCall(
        "apply_patch",
        {},
        {
          details: {
            files: [
              {
                path: rename.moveTo,
                operation: "patch",
                status: "applied",
                diff: "@@ -0,0 +0,2 @@\n+zero\n+one",
              },
            ],
          },
        },
      ),
    );
    assert.match(zero, /<span class="gutter">\+0<\/span><span class="diffCode">zero/u);
    assert.doesNotMatch(zero, /data-apply-edits-line="0"/u);
    assert.match(zero, /data-apply-edits-line="1"/u);
  },
);

nodeTest(
  "error-only receipts recover requested files without replacing receipt metadata (L12-HE-22)",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);
    const tool = "write_files";
    const { file: cardFile } = createEditingCardWords(tool);
    assert.ok(cardFile);
    const files = [{ path: "new.ts", content: "Requested content" }];
    const details = {
      preview: false,
      modifiedFiles: ["/ws/already.ts"],
      files: [],
      error: "Write could not finish",
    };
    const call = makeToolCall(tool, { files, preview: true }, { status: "error", details });
    const receipt = reconstructBatchDetails(tool, call, parseBatchDetails(details));
    assert.ok(receipt);
    assert.equal(receipt.error, details.error);
    assert.deepEqual(receipt.modifiedFiles, details.modifiedFiles);
    assert.equal(receipt.preview, false);
    const requestedFile = receipt.files[0];
    assert.ok(requestedFile);
    assert.equal(requestedFile.preview, false);
    assert.equal(requestedFile.status, undefined);
    assert.equal(cardFile(call), "new.ts");
    const markup = renderCardDetail(cards, call);
    assert.match(markup, /Write could not finish/u);
    assert.match(markup, /Requested content/u);
    assert.match(markup, /Create requested/u);
    assert.doesNotMatch(markup, /Read-only preview/u);

    const preview = makeToolCall(
      tool,
      { files },
      { status: "error", details: { ...details, preview: true } },
    );
    assert.equal(cardFile(preview), undefined);
    assert.match(renderCardDetail(cards, preview), /Would create/u);
  },
);

nodeTest(
  "code and diff toggles control their own snippets, including mixed line endings (L12-HE-23–24)",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);
    const text = Array.from(
      { length: 13 },
      (_, index) => `err-${index + 1}${index === 5 ? "\r\n" : "\r"}`,
    ).join("");
    const diff = [
      "@@ -0,0 +1,13 @@",
      ...Array.from({ length: 13 }, (_, index) => `+added-${index + 1}`),
    ].join("\n");
    const call = makeToolCall(
      "apply_patch",
      {},
      {
        status: "error",
        details: { error: text, files: [{ path: "/ws/a.ts", status: "failed", diff }] },
      },
    );
    const markup = renderCardDetail(cards, call);
    const controlled = [...markup.matchAll(/aria-controls="([^"]+)" aria-expanded="false"/gu)].map(
      (match) => match[1],
    );
    const snippets = [...markup.matchAll(/ id="([^"]+)" data-code-snippet/gu)].map(
      (match) => match[1],
    );
    assert.equal(controlled.length, 2);
    assert.equal(new Set(controlled).size, 2);
    assert.deepEqual(controlled, snippets);
    assert.match(markup, /Show all 13 lines/u);
    assert.match(markup, /Show all 14 lines/u);
    const visible = [...markup.matchAll(/<code\b[^>]*>(.*?)<\/code>/gsu)]
      .map((match) => match[1])
      .join("\n");
    assert.match(visible, /err-12/u);
    assert.doesNotMatch(visible, /err-13|added-12/u);
    assert.ok(markup.includes(`data-elanor-copy-value="${text}"`));
    assert.ok(markup.includes(`data-elanor-copy-value="${diff}"`));
  },
);

nodeTest(
  "transcript status and diagnostic updates leave receipt memo inputs unchanged (L12-HE-25)",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);
    const call = makeToolCall(
      "write_files",
      { files: [{ path: "a.ts", content: "new" }] },
      {
        details: { files: [{ path: "/ws/a.ts", status: "applied" }] },
      },
    );
    const render = (current: ToolCall): CompiledCardsModule["cardTrace"]["memo"] => {
      cards.cardTrace.memo.length = 0;
      renderCardDetail(cards, current);
      return cards.cardTrace.memo.slice(0, 2);
    };
    const [receipt, paths] = render(call);
    const [statusReceipt, statusPaths] = render({
      ...call,
      status: "error",
      output: "Warning in a later call update",
      diagnostics: [
        { severity: "warn", code: "edit_warning", message: "Warning in a later call update" },
      ],
    });
    assert.ok(receipt && paths && statusReceipt && statusPaths);
    assert.deepEqual(receipt.dependencies, [call.details, call.args, call.name]);
    assert.deepEqual(statusReceipt.dependencies, receipt.dependencies);
    assert.equal(statusReceipt.dependencies[0], receipt.dependencies[0]);
    assert.equal(statusReceipt.dependencies[1], receipt.dependencies[1]);
    assert.deepEqual(paths.dependencies, [call.args, receipt.result, call.name]);
    assert.deepEqual(statusPaths.dependencies, [call.args, statusReceipt.result, call.name]);
  },
);

nodeTest(
  "card code and diff sections have accessible names and handle duplicate warnings and paths cleanly",
  async (t) => {
    const cards = await loadCompiledCardsModule(t);
    const markup = renderCardDetail(
      cards,
      makeToolCall(
        "apply_patch",
        {},
        {
          status: "error",
          details: {
            error: "First failure",
            files: [
              {
                path: "/ws/dup.ts",
                operation: "patch",
                status: "applied",
                diff: "@@ -1,1 +1,1 @@\n-old\n+new",
                warnings: ["Repeated warning", "Repeated warning"],
              },
              {
                path: "/ws/dup.ts",
                operation: "patch",
                status: "failed",
                diff: "@@ -2,1 +2,1 @@\n-a\n+b",
              },
            ],
          },
        },
      ),
    );
    const sectionLabels = [...markup.matchAll(/<section[^>]*aria-labelledby="([^"]+)"/gu)].map(
      (match) => match[1],
    );
    assert.equal(sectionLabels.length, 3);
    assert.equal(new Set(sectionLabels).size, 3);
    for (const labelId of sectionLabels) {
      assert.ok(labelId !== undefined && markup.includes(`id="${labelId}"`));
    }
    assert.equal([...markup.matchAll(/<li>Repeated warning<\/li>/gu)].length, 2);
    assert.equal([...markup.matchAll(/data-apply-edits-file="\/ws\/dup\.ts"/gu)].length, 2);
  },
);

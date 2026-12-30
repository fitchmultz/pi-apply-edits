import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  fileDisplayPaths,
  parseBatchDetails,
  reconstructBatchDetails,
} from "../roam/card-receipts.ts";
import {
  callErrorText,
  createEditingCardWords,
  filePathRules,
  fileSectionLabelKey,
  fileStatusKey,
  moveHeader,
  visibleFileWarnings,
} from "../roam/card-words.ts";
import { messages } from "../roam/contract.ts";
import { makeToolCall } from "./roam-plugin-support.ts";

nodeTest(
  "roam web card words cover describe, running, description, file, and summary for all three tools across single, batch, preview, and failures",
  () => {
    const scenarios = [
      {
        tool: "apply_patch" as const,
        singleArgs: {
          input: "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch",
        },
        previewSingleArgs: {
          input: "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch",
          preview: true,
        },
        multiArgs: {
          input:
            "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Update File: src/b.ts\n@@\n-c\n+d\n*** End Patch",
        },
        previewMultiArgs: {
          input:
            "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Update File: src/b.ts\n@@\n-c\n+d\n*** End Patch",
          preview: true,
        },
        keys: {
          done: "cardPatched",
          running: "cardPatching",
          neutral: "cardPatch",
          previewDone: "cardPreviewedPatch",
          previewRunning: "cardPreviewingPatch",
          neutralPreview: "cardPreviewPatch",
          multiDone: "cardPatchedFiles",
          multiRunning: "cardPatchingFiles",
          neutralMulti: "cardPatchFiles",
          previewMultiDone: "cardPreviewedPatchFiles",
          emptyDone: "cardPatchedNothing",
          summary: "appliedPatches",
          summaryFirstOne: "Ran a patch",
          summaryLaterThree: "ran 3 patches",
        },
      },
      {
        tool: "replace_text" as const,
        singleArgs: {
          files: [{ path: "src/app.ts", edits: [{ oldText: "a", newText: "b" }] }],
        },
        previewSingleArgs: {
          files: [{ path: "src/app.ts", edits: [{ oldText: "a", newText: "b" }] }],
          preview: true,
        },
        multiArgs: {
          files: [
            { path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
            { path: "src/b.ts", edits: [{ oldText: "c", newText: "d" }] },
          ],
        },
        previewMultiArgs: {
          files: [
            { path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
            { path: "src/b.ts", edits: [{ oldText: "c", newText: "d" }] },
          ],
          preview: true,
        },
        keys: {
          done: "cardEdited",
          running: "cardEditing",
          neutral: "cardEdit",
          previewDone: "cardPreviewedEdit",
          previewRunning: "cardPreviewingEdit",
          neutralPreview: "cardPreviewEdit",
          multiDone: "cardEditedFiles",
          multiRunning: "cardEditingFiles",
          neutralMulti: "cardEditFiles",
          previewMultiDone: "cardPreviewedEditFiles",
          emptyDone: "cardEditedNothing",
          summary: "ranTextReplacements",
          summaryFirstOne: "Ran a text replacement",
          summaryLaterThree: "ran 3 text replacements",
        },
      },
      {
        tool: "write_files" as const,
        singleArgs: {
          files: [{ path: "src/app.ts", content: "hello", mode: "create" }],
        },
        previewSingleArgs: {
          files: [{ path: "src/app.ts", content: "hello", mode: "create" }],
          preview: true,
        },
        multiArgs: {
          files: [
            { path: "src/a.ts", content: "a", mode: "create" },
            { path: "src/b.ts", content: "b", mode: "create" },
          ],
        },
        previewMultiArgs: {
          files: [
            { path: "src/a.ts", content: "a", mode: "create" },
            { path: "src/b.ts", content: "b", mode: "create" },
          ],
          preview: true,
        },
        keys: {
          done: "cardWrote",
          running: "cardWriting",
          neutral: "cardWrite",
          previewDone: "cardPreviewedWrite",
          previewRunning: "cardPreviewingWrite",
          neutralPreview: "cardPreviewWrite",
          multiDone: "cardWroteFiles",
          multiRunning: "cardWritingFiles",
          neutralMulti: "cardWriteFiles",
          previewMultiDone: "cardPreviewedWriteFiles",
          emptyDone: "cardWroteNothing",
          summary: "ranWriteBatches",
          summaryFirstOne: "Ran a write batch",
          summaryLaterThree: "ran 3 write batches",
        },
      },
    ];

    assert.equal(scenarios.length, 3);
    for (const scenario of scenarios) {
      const words = createEditingCardWords(scenario.tool);
      const { describe, running, description, file, summary } = words;
      if (
        describe === undefined ||
        running === undefined ||
        description === undefined ||
        file === undefined ||
        summary === undefined
      ) {
        throw new Error(`Missing card word callbacks for ${scenario.tool}`);
      }

      const singleDoneCall = makeToolCall(scenario.tool, scenario.singleArgs);
      const singleLabel = describe(singleDoneCall);
      assert.equal(singleLabel.kind, "edit");
      assert.equal(singleLabel.verb.key, scenario.keys.done);
      assert.deepEqual(singleLabel.verb.params, ["app.ts"]);
      assert.equal(singleLabel.object, "app.ts");
      assert.equal(file(singleDoneCall), "src/app.ts");
      assert.equal(description(singleDoneCall), "src/app.ts");

      const singleRunningLabel = running(
        makeToolCall(scenario.tool, scenario.singleArgs, { status: "running" }),
      );
      assert.equal(singleRunningLabel.verb.key, scenario.keys.running);
      assert.deepEqual(singleRunningLabel.verb.params, ["app.ts"]);

      const previewSingleDone = describe(makeToolCall(scenario.tool, scenario.previewSingleArgs));
      assert.equal(previewSingleDone.verb.key, scenario.keys.previewDone);
      const previewSingleRunning = running(
        makeToolCall(scenario.tool, scenario.previewSingleArgs, { status: "running" }),
      );
      assert.equal(previewSingleRunning.verb.key, scenario.keys.previewRunning);

      for (const nonDoneStatus of ["error", "interrupted", "cancelled"] as const) {
        const neutralLabel = describe(
          makeToolCall(scenario.tool, scenario.singleArgs, { status: nonDoneStatus }),
        );
        assert.equal(
          neutralLabel.verb.key,
          scenario.keys.neutral,
          `${scenario.tool} ${nonDoneStatus}`,
        );
        assert.equal(
          /\bfailed\b/iu.test(messages.render(neutralLabel.verb)),
          false,
          `${scenario.tool} ${nonDoneStatus} adds no failure suffix`,
        );
        const neutralPreviewLabel = describe(
          makeToolCall(scenario.tool, scenario.previewSingleArgs, { status: nonDoneStatus }),
        );
        assert.equal(
          neutralPreviewLabel.verb.key,
          scenario.keys.neutralPreview,
          `${scenario.tool} preview ${nonDoneStatus}`,
        );
      }

      const multiDoneCall = makeToolCall(scenario.tool, scenario.multiArgs);
      const multiLabel = describe(multiDoneCall);
      assert.equal(multiLabel.verb.key, scenario.keys.multiDone);
      assert.deepEqual(multiLabel.verb.params, [2]);
      assert.equal(multiLabel.object, undefined);
      assert.equal(file(multiDoneCall), undefined);
      assert.equal(description(multiDoneCall), "src/a.ts, src/b.ts");

      const multiRunning = running(
        makeToolCall(scenario.tool, scenario.multiArgs, { status: "running" }),
      );
      assert.equal(multiRunning.verb.key, scenario.keys.multiRunning);

      const multiNeutral = describe(
        makeToolCall(scenario.tool, scenario.multiArgs, { status: "error" }),
      );
      assert.equal(multiNeutral.verb.key, scenario.keys.neutralMulti);
      assert.deepEqual(multiNeutral.verb.params, [2]);
      assert.equal(/\bfailed\b/iu.test(messages.render(multiNeutral.verb)), false);

      const previewMultiDone = describe(makeToolCall(scenario.tool, scenario.previewMultiArgs));
      assert.equal(previewMultiDone.verb.key, scenario.keys.previewMultiDone);

      const emptyCall = makeToolCall(scenario.tool, {}, { subject: null });
      assert.equal(describe(emptyCall).verb.key, scenario.keys.emptyDone);
      assert.equal(file(emptyCall), undefined);

      const subjectTailCall = makeToolCall(
        scenario.tool,
        {},
        { subject: { count: 1, pathTail: "deep/nested/tail.ts" } },
      );
      const subjectLabel = describe(subjectTailCall);
      assert.equal(subjectLabel.verb.key, scenario.keys.done);
      assert.equal(subjectLabel.object, "tail.ts");

      const firstSummary = summary(1, "first");
      assert.equal(firstSummary.message.key, scenario.keys.summary);
      assert.deepEqual(firstSummary.message.params, [1, "first"]);
      assert.equal(firstSummary.count, 1);
      const renderedFirst = messages.render(firstSummary.message);
      assert.equal(renderedFirst, scenario.keys.summaryFirstOne);
      assert.equal(/\bfiles?\b/iu.test(renderedFirst), false);

      const laterSummary = summary(3, "later");
      assert.equal(laterSummary.message.key, scenario.keys.summary);
      assert.deepEqual(laterSummary.message.params, [3, "later"]);
      assert.equal(laterSummary.count, 3);
      const renderedLater = messages.render(laterSummary.message);
      assert.equal(renderedLater, scenario.keys.summaryLaterThree);
      assert.equal(/\bfiles?\b/iu.test(renderedLater), false);
    }
  },
);

nodeTest("roam cards recognize coerced previews and structured arguments", () => {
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

nodeTest(
  "roam web card words resolve file() and description() accurately for committed move, committed delete, preview move, preview delete, and errors",
  () => {
    const words = createEditingCardWords("apply_patch");
    const { describe, description, file } = words;
    if (describe === undefined || description === undefined || file === undefined) {
      throw new Error("Expected describe, description, and file callbacks for apply_patch");
    }
    const writeWords = createEditingCardWords("write_files");
    const { description: writeDescription, file: writeTarget } = writeWords;
    if (writeDescription === undefined || writeTarget === undefined) {
      throw new Error("Expected description and file callbacks for write_files");
    }
    const parsedFile = (details: unknown) => {
      const receipt = parseBatchDetails(details)?.files[0];
      if (receipt === undefined) {
        throw new Error("Expected parsed file receipt");
      }
      return receipt;
    };

    const committedMove = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch",
      },
      {
        details: {
          preview: false,
          modifiedFiles: ["src/old.ts", "src/new.ts"],
          files: [
            {
              path: "src/old.ts",
              operation: "move",
              status: "applied",
              preview: false,
              moveTo: "src/new.ts",
            },
          ],
        },
      },
    );
    const moveLabelFromArgs = describe(committedMove);
    assert.equal(moveLabelFromArgs.verb.key, "cardPatched");
    assert.equal(moveLabelFromArgs.object, "old.ts");
    const moveLabelFromSubject = describe(
      makeToolCall("apply_patch", {}, { subject: { count: 1, paths: ["src/old.ts"] } }),
    );
    assert.equal(moveLabelFromSubject.verb.key, "cardPatched");
    assert.equal(moveLabelFromSubject.object, "old.ts");
    assert.equal(file(committedMove), "src/new.ts");
    assert.equal(description(committedMove), "src/old.ts -> src/new.ts");

    const committedDelete = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Delete File: src/gone.ts\n*** End Patch" },
      {
        details: {
          preview: false,
          modifiedFiles: ["src/gone.ts"],
          files: [
            {
              path: "src/gone.ts",
              operation: "delete",
              status: "applied",
              preview: false,
            },
          ],
        },
      },
    );
    assert.equal(file(committedDelete), undefined);
    assert.equal(description(committedDelete), "src/gone.ts");

    const previewMove = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch",
        preview: true,
      },
      {
        details: {
          preview: true,
          modifiedFiles: [],
          files: [
            {
              path: "src/old.ts",
              operation: "move",
              status: "unattempted",
              preview: true,
              moveTo: "src/new.ts",
            },
          ],
        },
      },
    );
    assert.equal(file(previewMove), "src/old.ts");
    assert.equal(description(previewMove), "src/old.ts -> src/new.ts");

    const previewDelete = makeToolCall(
      "apply_patch",
      {
        input: "*** Begin Patch\n*** Delete File: src/keep.ts\n*** End Patch",
        preview: true,
      },
      {
        details: {
          preview: true,
          modifiedFiles: [],
          files: [
            {
              path: "src/keep.ts",
              operation: "delete",
              status: "unattempted",
              preview: true,
            },
          ],
        },
      },
    );
    assert.equal(file(previewDelete), "src/keep.ts");

    const failedMove = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch",
      },
      {
        status: "error",
        output: "fallback output",
        details: {
          preview: false,
          modifiedFiles: [],
          error: "Destination already exists\nsecond line",
          files: [
            {
              path: "src/old.ts",
              operation: "move",
              status: "failed",
              preview: false,
              moveTo: "src/new.ts",
            },
          ],
        },
      },
    );
    assert.equal(file(failedMove), "src/old.ts");
    assert.equal(description(failedMove), "Destination already exists");
    assert.equal(
      callErrorText(failedMove, parseBatchDetails(failedMove.details)),
      "Destination already exists\nsecond line",
    );

    const partialFailure = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** Update File: src/b.ts\n@@\n-1\n+2\n*** Update File: src/c.ts\n@@\n-x\n+y\n*** End Patch",
      },
      {
        status: "error",
        details: {
          preview: false,
          modifiedFiles: ["src/a.ts", "src/b.ts"],
          error: "Match not found in src/c.ts\ndetails on next line",
          files: [
            { path: "src/a.ts", operation: "patch", status: "applied", preview: false },
            { path: "src/b.ts", operation: "patch", status: "applied", preview: false },
            { path: "src/c.ts", operation: "patch", status: "failed", preview: false },
          ],
        },
      },
    );
    assert.equal(
      description(partialFailure),
      "Partial failure (2 files verified): Match not found in src/c.ts",
    );

    const diagnosticOnlyError = makeToolCall(
      "apply_patch",
      { input: "bad" },
      {
        status: "error",
        diagnostics: [
          { severity: "warn", code: "warn", message: "ignored warning" },
          { severity: "error", code: "bad_patch", message: "Malformed patch header" },
        ],
      },
    );
    assert.equal(callErrorText(diagnosticOnlyError, undefined), "Malformed patch header");
    assert.equal(description(diagnosticOnlyError), "Malformed patch header");

    const deletedWithOutput = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Delete File: src/gone.ts\n*** End Patch" },
      {
        output: "Deleted src/gone.ts\nVerified removal",
        details: {
          preview: false,
          modifiedFiles: ["src/gone.ts"],
          files: [
            {
              path: "src/gone.ts",
              operation: "delete",
              status: "applied",
              preview: false,
            },
          ],
        },
      },
    );
    assert.equal(description(deletedWithOutput), "Deleted src/gone.ts");

    const argsMove = makeToolCall("apply_patch", {
      input: "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch",
    });
    assert.equal(describe(argsMove).verb.key, "cardPatched");
    assert.equal(file(argsMove), "src/old.ts");
    assert.equal(description(argsMove), "src/old.ts -> src/new.ts");

    const argsDelete = makeToolCall("apply_patch", {
      input: "*** Begin Patch\n*** Delete File: src/gone.ts\n*** End Patch",
    });
    assert.equal(file(argsDelete), "src/gone.ts");
    assert.equal(description(argsDelete), "src/gone.ts");

    const argsPreviewCreate = makeToolCall("write_files", {
      files: [{ path: "src/new.ts", content: "hello", mode: "create" }],
      preview: true,
    });
    assert.equal(writeTarget(argsPreviewCreate), undefined);
    assert.equal(writeDescription(argsPreviewCreate), "src/new.ts");

    const argsCreate = makeToolCall("write_files", {
      files: [{ path: "src/new.ts", content: "hello", mode: "create" }],
    });
    assert.equal(writeTarget(argsCreate), "src/new.ts");
    assert.equal(writeDescription(argsCreate), "src/new.ts");

    const subjectMove = makeToolCall(
      "apply_patch",
      {},
      { subject: { count: 1, paths: ["src/old.ts", "src/new.ts"] } },
    );
    assert.equal(describe(subjectMove).object, "old.ts");
    assert.equal(file(subjectMove), "src/old.ts");
    assert.equal(description(subjectMove), "src/old.ts -> src/new.ts");

    const subjectPreviewMove = makeToolCall(
      "apply_patch",
      {},
      { subject: { count: 1, preview: true, paths: ["src/old.ts", "src/new.ts"] } },
    );
    assert.equal(file(subjectPreviewMove), "src/old.ts");
    assert.equal(description(subjectPreviewMove), "src/old.ts -> src/new.ts");

    const uncertainMove = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch",
      },
      {
        details: {
          preview: false,
          modifiedFiles: [],
          files: [
            {
              path: "src/old.ts",
              operation: "move",
              status: "uncertain",
              preview: false,
              moveTo: "src/new.ts",
            },
          ],
        },
      },
    );
    assert.equal(file(uncertainMove), "src/old.ts");
    assert.deepEqual(filePathRules(parsedFile(uncertainMove.details)), {
      primaryPath: "src/old.ts",
      linkSource: true,
      linkTarget: true,
    });

    const uncertainCreate = makeToolCall(
      "write_files",
      { files: [{ path: "src/new.ts", content: "hello", mode: "create" }] },
      {
        details: {
          preview: false,
          modifiedFiles: [],
          files: [
            {
              path: "src/new.ts",
              operation: "create",
              status: "uncertain",
              preview: false,
            },
          ],
        },
      },
    );
    assert.equal(file(uncertainCreate), "src/new.ts");

    const failedCreate = makeToolCall(
      "write_files",
      { files: [{ path: "src/new.ts", content: "hello", mode: "create" }] },
      {
        status: "error",
        details: {
          preview: false,
          modifiedFiles: [],
          files: [{ path: "src/new.ts", operation: "create", status: "failed", preview: false }],
        },
      },
    );
    assert.equal(file(failedCreate), undefined);

    const cancelledCall = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Delete File: src/gone.ts\n*** End Patch" },
      {
        status: "cancelled",
        output: "canceled output",
        details: {
          preview: false,
          modifiedFiles: [],
          error: "should stay hidden",
          files: [
            { path: "src/gone.ts", operation: "delete", status: "unattempted", preview: false },
          ],
        },
      },
    );
    assert.equal(callErrorText(cancelledCall, parseBatchDetails(cancelledCall.details)), undefined);
    assert.equal(
      callErrorText(
        makeToolCall(
          "replace_text",
          { files: [{ path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] }] },
          { status: "cancelled", output: "canceled output" },
        ),
        undefined,
      ),
      undefined,
    );
    assert.equal(messages.render(messages.message("canceled")), "Canceled");
    const movedToLabel = messages.render(messages.message("movedTo"));
    assert.deepEqual(moveHeader({ moveTo: "src/new.ts" }, movedToLabel), {
      arrow: "→",
      arrowAriaHidden: true,
      hiddenLabel: "moved to ",
      target: "src/new.ts",
    });
    assert.equal(moveHeader({ moveTo: undefined }, movedToLabel), undefined);

    const replaceWords = createEditingCardWords("replace_text");
    const replaceDescription = replaceWords.description;
    if (replaceDescription === undefined) {
      throw new Error("Expected description callback for replace_text");
    }
    const warning = "edits[0] in src/a.ts made no change: oldText and newText are identical.";
    const warningArgs = {
      files: [
        {
          path: "src/a.ts",
          edits: [
            { oldText: "a", newText: "a" },
            { oldText: "b", newText: "B" },
          ],
        },
      ],
    };
    const warningDetails = {
      preview: false,
      modifiedFiles: ["src/a.ts"],
      files: [
        {
          path: "src/a.ts",
          operation: "edit",
          status: "applied",
          preview: false,
          warnings: [warning],
        },
      ],
    };
    const warnedCall = makeToolCall("replace_text", warningArgs, {
      output: `Updated 1 file (+1/-1): src/a.ts. Warning: ${warning}`,
      details: warningDetails,
      diagnostics: [{ severity: "warn", code: "edit_warning", message: warning }],
    });
    assert.equal(replaceDescription(warnedCall), "Updated 1 file (+1/-1): src/a.ts.");
    const unsurfacedWarnedCall = makeToolCall("replace_text", warningArgs, {
      output: `Updated 1 file (+1/-1): src/a.ts. Warning: ${warning}`,
      details: warningDetails,
    });
    assert.equal(
      replaceDescription(unsurfacedWarnedCall),
      `Updated 1 file (+1/-1): src/a.ts. Warning: ${warning}`,
    );
  },
);

nodeTest(
  "roam web cards display clean relative arg paths against authoritative receipt paths",
  () => {
    const absoluteFile = "/private/var/folders/ab/T/workspace/src/app.ts";
    const absoluteOther = "/private/var/folders/ab/T/workspace/src/other.ts";
    const absoluteOld = "/private/var/folders/ab/T/workspace/src/old.ts";
    const absoluteNew = "/private/var/folders/ab/T/workspace/src/new.ts";
    const writeWords = createEditingCardWords("write_files");
    const writeDescription = writeWords.description;
    const writeCardFile = writeWords.file;
    if (writeDescription === undefined || writeCardFile === undefined) {
      throw new Error("Expected write_files card words");
    }
    const singleWriteDetails = {
      preview: false,
      modifiedFiles: [absoluteFile],
      files: [{ path: absoluteFile, operation: "rewrite", status: "applied", preview: false }],
    };
    const relativeWrite = makeToolCall(
      "write_files",
      { files: [{ path: "src/app.ts", content: "next\n", mode: "replace" }] },
      {
        output: `Updated 1 file: ${absoluteFile}.`,
        details: singleWriteDetails,
      },
    );
    const relativeParsed = parseBatchDetails(relativeWrite.details);
    if (relativeParsed === undefined) {
      throw new Error("Expected parsed relative write receipt");
    }
    assert.deepEqual(fileDisplayPaths("write_files", relativeWrite, relativeParsed), [
      { path: "src/app.ts", moveTo: undefined },
    ]);
    assert.equal(writeCardFile(relativeWrite), "src/app.ts");
    assert.equal(writeDescription(relativeWrite), "Updated 1 file: src/app.ts.");

    const suffixWrite = makeToolCall(
      "write_files",
      { files: [{ path: "src/app.ts", content: "next\n", mode: "replace" }] },
      {
        output: `Updated 1 file: ${absoluteFile} (backup ${absoluteFile}.bak).`,
        details: singleWriteDetails,
      },
    );
    assert.equal(
      writeDescription(suffixWrite),
      `Updated 1 file: src/app.ts (backup ${absoluteFile}.bak).`,
    );

    const mismatchedWrite = makeToolCall(
      "write_files",
      { files: [{ path: "other/app.ts", content: "next\n", mode: "replace" }] },
      { details: singleWriteDetails },
    );
    assert.equal(writeCardFile(mismatchedWrite), absoluteFile);
    assert.equal(writeDescription(mismatchedWrite), absoluteFile);

    const absoluteWrite = makeToolCall(
      "write_files",
      { files: [{ path: absoluteFile, content: "next\n", mode: "replace" }] },
      { details: singleWriteDetails },
    );
    assert.equal(writeCardFile(absoluteWrite), absoluteFile);
    assert.equal(writeDescription(absoluteWrite), absoluteFile);

    const parentWrite = makeToolCall(
      "write_files",
      {
        files: [{ path: "../workspace/src/app.ts", content: "next\n", mode: "replace" }],
      },
      { details: singleWriteDetails },
    );
    assert.equal(writeCardFile(parentWrite), absoluteFile);

    const indexDetails = {
      preview: false,
      modifiedFiles: [absoluteFile, absoluteOther],
      files: [
        { path: absoluteFile, operation: "edit", status: "applied", preview: false },
        { path: absoluteOther, operation: "edit", status: "applied", preview: false },
      ],
    };
    const indexCall = makeToolCall(
      "replace_text",
      {
        files: [
          { path: "src/old.ts", edits: [{ oldText: "a", newText: "b" }] },
          { path: "src/app.ts", edits: [{ oldText: "a", newText: "b" }] },
        ],
      },
      { details: indexDetails },
    );
    const indexParsed = parseBatchDetails(indexCall.details);
    if (indexParsed === undefined) {
      throw new Error("Expected parsed indexed receipt");
    }
    assert.deepEqual(fileDisplayPaths("replace_text", indexCall, indexParsed), [
      { path: absoluteFile, moveTo: undefined },
      { path: absoluteOther, moveTo: undefined },
    ]);

    const patchWords = createEditingCardWords("apply_patch");
    const patchDescription = patchWords.description;
    const patchFile = patchWords.file;
    if (patchDescription === undefined || patchFile === undefined) {
      throw new Error("Expected apply_patch card words");
    }
    const moveDetails = {
      preview: false,
      modifiedFiles: [absoluteOld, absoluteNew],
      files: [
        {
          path: absoluteOld,
          operation: "move",
          status: "applied",
          preview: false,
          moveTo: absoluteNew,
        },
      ],
    };
    const moveCall = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch",
      },
      {
        output: `Moved 1 file: ${absoluteOld} → ${absoluteNew}.`,
        details: moveDetails,
      },
    );
    const moveParsed = parseBatchDetails(moveCall.details);
    if (moveParsed === undefined) {
      throw new Error("Expected parsed move receipt");
    }
    assert.deepEqual(fileDisplayPaths("apply_patch", moveCall, moveParsed), [
      { path: "src/old.ts", moveTo: "src/new.ts" },
    ]);
    assert.equal(patchFile(moveCall), "src/new.ts");
    assert.equal(patchDescription(moveCall), "Moved 1 file: src/old.ts → src/new.ts.");
  },
);

nodeTest(
  "roam web file outcome keys, section labels, warning deduplication, and path rules stay consistent",
  () => {
    const fileOf = (raw: Record<string, unknown>) => {
      const parsed = parseBatchDetails({
        preview: raw["preview"] === true,
        modifiedFiles: [],
        files: [raw],
      });
      const file = parsed?.files[0];
      if (file === undefined) {
        throw new Error("Expected parsed file receipt");
      }
      return file;
    };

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
    if (truncated === undefined) {
      throw new Error("Expected parsed truncated details");
    }
    assert.equal(truncated.files.length, 1);
    const truncatedFile = truncated.files[0];
    if (truncatedFile === undefined) {
      throw new Error("Expected truncated file");
    }
    assert.equal(truncatedFile.diff, "");
    assert.equal(truncatedFile.diffTruncated, true);
    assert.equal(truncatedFile.requested, false);

    const outcomes = [
      ["delete", "applied", false, "deleted", "changes"],
      ["create", "applied", false, "created", "changes"],
      ["move", "applied", false, "moved", "changes"],
      ["rewrite", "applied", false, "rewritten", "changes"],
      ["edit", "applied", false, "updated", "changes"],
      ["patch", "applied", false, "updated", "changes"],
      ["delete", "unattempted", true, "wouldDelete", "changes"],
      ["create", "unattempted", true, "wouldCreate", "changes"],
      ["move", "unattempted", true, "wouldMove", "changes"],
      ["rewrite", "unattempted", true, "wouldRewrite", "changes"],
      ["edit", "unattempted", true, "wouldUpdate", "changes"],
      ["patch", "unattempted", true, "wouldUpdate", "changes"],
      [undefined, "unattempted", true, "preview", "changes"],
      ["no_change", "unchanged", true, "unchanged", "changes"],
      ["no_change", "unattempted", false, "unattempted", "plannedChanges"],
      ["patch", "failed", false, "failed", "plannedChanges"],
      ["patch", "unattempted", false, "unattempted", "plannedChanges"],
      ["create", "uncertain", false, "uncertain", "plannedChanges"],
      ["patch", "unchanged", false, "unchanged", "changes"],
    ] as const;
    for (const [operation, status, preview, key, section] of outcomes) {
      const file = fileOf({
        path: "src/a.ts",
        ...(operation === undefined ? {} : { operation }),
        status,
        preview,
        diff: "",
        warnings: [],
      });
      assert.equal(fileStatusKey(file), key);
      assert.equal(fileSectionLabelKey(file), section);
    }

    const warningFile = fileOf({
      path: "src/a.ts",
      operation: "edit",
      status: "applied",
      preview: false,
      diff: "",
      warnings: ["warn a", "warn b"],
      addedLines: 2,
      deletedLines: 1,
    });
    assert.deepEqual(visibleFileWarnings(warningFile, []), ["warn a", "warn b"]);
    assert.deepEqual(
      visibleFileWarnings(warningFile, [
        { severity: "warn", code: "edit_warning", message: "warn a" },
      ]),
      ["warn b"],
    );

    const pathCases = [
      {
        file: {
          path: "a.ts",
          operation: "edit",
          status: "applied",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: "applied",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: "unchanged",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: "unattempted",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: undefined, linkSource: false, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "delete",
          status: "applied",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: undefined, linkSource: false, linkTarget: false },
      },
      {
        file: {
          path: "old.ts",
          operation: "move",
          status: "applied",
          preview: false,
          moveTo: "new.ts",
          requested: false,
        },
        expected: { primaryPath: "new.ts", linkSource: false, linkTarget: true },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: "uncertain",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "delete",
          status: "uncertain",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "old.ts",
          operation: "move",
          status: "uncertain",
          preview: false,
          moveTo: "new.ts",
          requested: false,
        },
        expected: { primaryPath: "old.ts", linkSource: true, linkTarget: true },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: "failed",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: undefined, linkSource: false, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "delete",
          status: "failed",
          preview: false,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "old.ts",
          operation: "move",
          status: "failed",
          preview: false,
          moveTo: "new.ts",
          requested: false,
        },
        expected: { primaryPath: "old.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: "unattempted",
          preview: true,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: undefined, linkSource: false, linkTarget: false },
      },
      {
        file: {
          path: "old.ts",
          operation: "move",
          status: "unattempted",
          preview: true,
          moveTo: "new.ts",
          requested: false,
        },
        expected: { primaryPath: "old.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "delete",
          status: "unattempted",
          preview: true,
          moveTo: undefined,
          requested: false,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: undefined,
          preview: false,
          moveTo: undefined,
          requested: true,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "create",
          status: undefined,
          preview: true,
          moveTo: undefined,
          requested: true,
        },
        expected: { primaryPath: undefined, linkSource: false, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "delete",
          status: undefined,
          preview: false,
          moveTo: undefined,
          requested: true,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "old.ts",
          operation: "move",
          status: undefined,
          preview: false,
          moveTo: "new.ts",
          requested: true,
        },
        expected: { primaryPath: "old.ts", linkSource: true, linkTarget: true },
      },
      {
        file: {
          path: "old.ts",
          operation: "move",
          status: undefined,
          preview: true,
          moveTo: "new.ts",
          requested: true,
        },
        expected: { primaryPath: "old.ts", linkSource: true, linkTarget: false },
      },
      {
        file: {
          path: "a.ts",
          operation: "edit",
          status: undefined,
          preview: false,
          moveTo: undefined,
          requested: true,
        },
        expected: { primaryPath: "a.ts", linkSource: true, linkTarget: false },
      },
    ] as const;
    for (const item of pathCases) {
      assert.deepEqual(filePathRules(item.file), item.expected);
    }
  },
);

nodeTest(
  "callErrorText surfaces parsed.error on cancelled batches with committed, failed, or uncertain files while hiding clean cancellations (#091)",
  () => {
    const words = createEditingCardWords("apply_patch");
    const description = words.description;
    if (description === undefined) {
      throw new Error("Expected description callback for apply_patch");
    }

    const cancelledCommitted = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** Update File: src/b.ts\n@@\n-3\n+4\n*** End Patch",
      },
      {
        status: "cancelled",
        details: {
          preview: false,
          modifiedFiles: ["src/a.ts"],
          error: "Canceled after updating src/a.ts",
          files: [
            { path: "src/a.ts", operation: "patch", status: "applied", preview: false },
            { path: "src/b.ts", operation: "patch", status: "unattempted", preview: false },
          ],
        },
      },
    );
    assert.equal(
      callErrorText(cancelledCommitted, parseBatchDetails(cancelledCommitted.details)),
      "Canceled after updating src/a.ts",
    );
    assert.equal(
      description(cancelledCommitted),
      "Partial failure (1 file verified): Canceled after updating src/a.ts",
    );

    const cancelledUncertain = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** End Patch" },
      {
        status: "cancelled",
        details: {
          preview: false,
          modifiedFiles: [],
          error: "Publish interrupted; inspect src/a.ts",
          files: [{ path: "src/a.ts", operation: "patch", status: "uncertain", preview: false }],
        },
      },
    );
    assert.equal(
      callErrorText(cancelledUncertain, parseBatchDetails(cancelledUncertain.details)),
      "Publish interrupted; inspect src/a.ts",
    );
    assert.equal(description(cancelledUncertain), "Publish interrupted; inspect src/a.ts");

    const cancelledFailed = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** End Patch" },
      {
        status: "cancelled",
        details: {
          preview: false,
          modifiedFiles: [],
          error: "Failed before cancellation",
          files: [{ path: "src/a.ts", operation: "patch", status: "failed", preview: false }],
        },
      },
    );
    assert.equal(
      callErrorText(cancelledFailed, parseBatchDetails(cancelledFailed.details)),
      "Failed before cancellation",
    );
    assert.equal(description(cancelledFailed), "Failed before cancellation");

    const cancelledCommittedWithoutError = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** End Patch" },
      {
        status: "cancelled",
        output: "Updated 1 file: src/a.ts.",
        details: {
          preview: false,
          modifiedFiles: ["src/a.ts"],
          files: [{ path: "src/a.ts", operation: "patch", status: "applied", preview: false }],
        },
      },
    );
    assert.equal(
      callErrorText(
        cancelledCommittedWithoutError,
        parseBatchDetails(cancelledCommittedWithoutError.details),
      ),
      undefined,
    );

    const cancelledCleanUnchanged = makeToolCall(
      "apply_patch",
      { input: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** End Patch" },
      {
        status: "cancelled",
        details: {
          preview: false,
          modifiedFiles: [],
          error: "should stay hidden on clean cancel",
          files: [{ path: "src/a.ts", operation: "patch", status: "unchanged", preview: false }],
        },
      },
    );
    assert.equal(
      callErrorText(cancelledCleanUnchanged, parseBatchDetails(cancelledCleanUnchanged.details)),
      undefined,
    );
  },
);

nodeTest(
  "stripSurfacedWarnings preserves filenames containing ' Warning: ', deduplicates multi-file warnings, and extractTargetInfo falls back to args when subject is null (#092)",
  () => {
    const replaceWords = createEditingCardWords("replace_text");
    const patchWords = createEditingCardWords("apply_patch");
    const writeWords = createEditingCardWords("write_files");
    const replaceDescription = replaceWords.description;
    const replaceDescribe = replaceWords.describe;
    const patchDescribe = patchWords.describe;
    const writeDescribe = writeWords.describe;
    if (
      replaceDescription === undefined ||
      replaceDescribe === undefined ||
      patchDescribe === undefined ||
      writeDescribe === undefined
    ) {
      throw new Error("Expected card word callbacks");
    }

    const trickyPath = "notes Warning: draft.txt";
    const trickyWarning = `edits[0] in ${trickyPath} made no change: oldText and newText are identical.`;
    const trickyCall = makeToolCall(
      "replace_text",
      {
        files: [{ path: trickyPath, edits: [{ oldText: "a", newText: "b" }] }],
      },
      {
        output: `Updated 1 file (+1/-1): ${trickyPath}. Warning: ${trickyWarning}`,
        details: {
          preview: false,
          modifiedFiles: [trickyPath],
          files: [
            {
              path: trickyPath,
              operation: "edit",
              status: "applied",
              preview: false,
              warnings: [trickyWarning],
            },
          ],
        },
        diagnostics: [{ severity: "warn", code: "edit_warning", message: trickyWarning }],
      },
    );
    assert.equal(replaceDescription(trickyCall), `Updated 1 file (+1/-1): ${trickyPath}.`);

    const unslicedPathCall = makeToolCall(
      "replace_text",
      {
        files: [{ path: trickyPath, edits: [{ oldText: "a", newText: "b" }] }],
      },
      {
        output: `Updated 1 file (+1/-1): ${trickyPath}.`,
        details: {
          preview: false,
          modifiedFiles: [trickyPath],
          files: [
            {
              path: trickyPath,
              operation: "edit",
              status: "applied",
              preview: false,
              warnings: ["Separate surfaced warning."],
            },
          ],
        },
        diagnostics: [
          { severity: "warn", code: "edit_warning", message: "Separate surfaced warning." },
        ],
      },
    );
    assert.equal(replaceDescription(unslicedPathCall), `Updated 1 file (+1/-1): ${trickyPath}.`);

    const prefixCollisionPath = "notes Warning: warn a.txt";
    const prefixCollisionCall = makeToolCall(
      "replace_text",
      {
        files: [{ path: prefixCollisionPath, edits: [{ oldText: "a", newText: "b" }] }],
      },
      {
        output: `Updated 1 file (+1/-1): ${prefixCollisionPath}. Warning: warn a.`,
        details: {
          preview: false,
          modifiedFiles: [prefixCollisionPath],
          files: [
            {
              path: prefixCollisionPath,
              operation: "edit",
              status: "applied",
              preview: false,
              warnings: ["warn a"],
            },
          ],
        },
        diagnostics: [{ severity: "warn", code: "edit_warning", message: "warn a" }],
      },
    );
    assert.equal(
      replaceDescription(prefixCollisionCall),
      `Updated 1 file (+1/-1): ${prefixCollisionPath}.`,
    );

    const prefixCollisionWithoutTrailingWarning = makeToolCall(
      "replace_text",
      {
        files: [{ path: prefixCollisionPath, edits: [{ oldText: "a", newText: "b" }] }],
      },
      {
        output: `Updated 1 file (+1/-1): ${prefixCollisionPath}.`,
        details: {
          preview: false,
          modifiedFiles: [prefixCollisionPath],
          files: [
            {
              path: prefixCollisionPath,
              operation: "edit",
              status: "applied",
              preview: false,
              warnings: ["warn a"],
            },
          ],
        },
        diagnostics: [{ severity: "warn", code: "edit_warning", message: "warn a" }],
      },
    );
    assert.equal(
      replaceDescription(prefixCollisionWithoutTrailingWarning),
      `Updated 1 file (+1/-1): ${prefixCollisionPath}.`,
    );

    const multiWarnCall = makeToolCall(
      "replace_text",
      {
        files: [
          { path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
          { path: "src/b.ts", edits: [{ oldText: "c", newText: "d" }] },
        ],
      },
      {
        output:
          "Updated 2 files (+2/-2): src/a.ts, src/b.ts. Warning: Shared warning. Second file warning.",
        details: {
          preview: false,
          modifiedFiles: ["src/a.ts", "src/b.ts"],
          files: [
            {
              path: "src/a.ts",
              operation: "edit",
              status: "applied",
              preview: false,
              warnings: ["Shared warning"],
            },
            {
              path: "src/b.ts",
              operation: "edit",
              status: "applied",
              preview: false,
              warnings: ["Shared warning", "Second file warning"],
            },
          ],
        },
        diagnostics: [
          { severity: "warn", code: "edit_warning", message: "Shared warning" },
          { severity: "warn", code: "edit_warning", message: "Second file warning" },
        ],
      },
    );
    assert.equal(replaceDescription(multiWarnCall), "Updated 2 files (+2/-2): src/a.ts, src/b.ts.");

    const nullSubjectSingle = makeToolCall(
      "replace_text",
      { files: [{ path: "src/app.ts", edits: [{ oldText: "a", newText: "b" }] }] },
      { subject: null },
    );
    const nullSubjectSingleLabel = replaceDescribe(nullSubjectSingle);
    assert.equal(nullSubjectSingleLabel.verb.key, "cardEdited");
    assert.equal(nullSubjectSingleLabel.object, "app.ts");

    const nullSubjectMulti = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Update File: src/b.ts\n@@\n-c\n+d\n*** End Patch",
      },
      { subject: null },
    );
    const nullSubjectMultiLabel = patchDescribe(nullSubjectMulti);
    assert.equal(nullSubjectMultiLabel.verb.key, "cardPatchedFiles");
    assert.deepEqual(nullSubjectMultiLabel.verb.params, [2]);

    const nullSubjectPreview = makeToolCall(
      "write_files",
      { files: [{ path: "src/new.ts", content: "hi", mode: "create" }], preview: true },
      { subject: null },
    );
    const nullSubjectPreviewLabel = writeDescribe(nullSubjectPreview);
    assert.equal(nullSubjectPreviewLabel.verb.key, "cardPreviewedWrite");
    assert.equal(nullSubjectPreviewLabel.object, "new.ts");
  },
);

nodeTest("description paths are replaced once at Unicode boundaries (L12-HE-06–07)", () => {
  const words = createEditingCardWords("write_files");
  const call = makeToolCall(
    "write_files",
    {
      files: ["pkg/a", "a", "b", "b:more"].map((path) => ({ path, content: "" })),
    },
    {
      output:
        "Updated /ws/pkg/a, pkg/a, /ws/b:more, /ws/b, /ws/bé.ts, /ws/b\u0301.ts, and /ws/b.猫.",
      details: {
        files: ["/ws/pkg/a", "pkg/a", "/ws/b", "/ws/b:more"].map((path) => ({
          path,
          status: "applied",
        })),
      },
    },
  );
  assert.equal(
    words.description?.(call),
    "Updated pkg/a, a, b:more, b, /ws/bé.ts, /ws/b\u0301.ts, and /ws/b.猫.",
  );
});

nodeTest("only warnings already surfaced as warnings are hidden (L12-HE-08–09)", () => {
  const warnings = ["First warning", "Second warning"];
  const output = "Updated x.ts. Warning: First warning. Second warning.";
  const call = makeToolCall(
    "replace_text",
    {},
    {
      output,
      details: { files: [{ path: "x.ts", status: "applied", warnings }] },
      diagnostics: [
        { severity: "warn", code: "edit_warning", message: "First warning" },
        { severity: "error", code: "edit_error", message: "Second warning" },
      ],
    },
  );
  const words = createEditingCardWords("replace_text");
  const describe = words.description;
  assert.ok(describe);
  assert.equal(describe(call), output);
  const file = parseBatchDetails(call.details)?.files[0];
  assert.ok(file);
  assert.deepEqual(visibleFileWarnings(file, call.diagnostics), ["Second warning"]);
  assert.equal(
    describe({
      ...call,
      diagnostics: warnings.map((message) => ({ severity: "warn", code: "edit_warning", message })),
    }),
    "Updated x.ts.",
  );
});

nodeTest("path shortening uses the receipt's path style (L12-HE-10)", () => {
  const { file: cardFile } = createEditingCardWords("write_files");
  assert.ok(cardFile);
  for (const [path, fullPath, expected] of [
    ["~backup.txt", "/ws/~backup.txt", "~backup.txt"],
    ["a:b.ts", "/ws/a:b.ts", "a:b.ts"],
    ["~/x.ts", "/ws/~/x.ts", "/ws/~/x.ts"],
    ["/src/x.ts", "/ws/src/x.ts", "/ws/src/x.ts"],
    ["C:a.ts", "C:\\ws\\C:a.ts", "C:\\ws\\C:a.ts"],
    ["~\\x.ts", "C:\\ws\\~\\x.ts", "C:\\ws\\~\\x.ts"],
    ["src/x.ts", "C:\\ws\\src\\x.ts", "src/x.ts"],
  ] as const) {
    const call = makeToolCall(
      "write_files",
      { files: [{ path, content: "" }] },
      {
        details: { files: [{ path: fullPath, status: "applied" }] },
      },
    );
    const parsed = parseBatchDetails(call.details);
    assert.ok(parsed);
    assert.equal(fileDisplayPaths("write_files", call, parsed)[0]?.path, expected);
    assert.equal(cardFile(call), expected);
  }
});

nodeTest(
  "discarded files cannot shift labels or turn a batch into a single target (L12-HE-11)",
  () => {
    const { file: cardFile } = createEditingCardWords("write_files");
    assert.ok(cardFile);
    const args = {
      files: [
        { path: "a.ts", content: "" },
        { path: "src/a.ts", content: "" },
      ],
    };
    const file = { path: "/ws/src/a.ts", status: "applied" };
    const droppedReceipt = makeToolCall("write_files", args, { details: { files: [null, file] } });
    const droppedArgs = makeToolCall(
      "write_files",
      { files: [null, args.files[0] ?? null] },
      { details: { files: [file] } },
    );
    for (const call of [droppedReceipt, droppedArgs]) {
      const parsed = parseBatchDetails(call.details);
      assert.ok(parsed);
      assert.deepEqual(fileDisplayPaths("write_files", call, parsed), [
        { path: file.path, moveTo: undefined },
      ]);
    }
    assert.equal(cardFile(droppedReceipt), undefined);
    assert.equal(cardFile(droppedArgs), file.path);
    assert.equal(
      cardFile(makeToolCall("write_files", { files: [null, ...args.files.slice(0, 1)] })),
      undefined,
    );
  },
);

nodeTest(
  "blank errors fall back to diagnostics, and a canceled applied receipt keeps its error (L12-HE-12–14)",
  () => {
    const call = makeToolCall(
      "write_files",
      {},
      {
        status: "error",
        output: "\n \t",
        details: { error: "\t\r ", files: [{ path: " ", status: "failed" }] },
        diagnostics: [{ severity: "error", code: "failed", message: "Write failed" }],
      },
    );
    const parsed = parseBatchDetails(call.details);
    assert.equal(callErrorText(call, undefined), "Write failed");
    assert.equal(parsed?.error, undefined);
    assert.equal(parsed?.files[0]?.path, " ");
    assert.equal(callErrorText(call, parsed), "Write failed");
    const canceled = makeToolCall(
      "write_files",
      {},
      {
        status: "cancelled",
        details: {
          error: "Stopped after publication",
          modifiedFiles: [],
          files: [{ path: "/ws/a.ts", status: "applied" }],
        },
      },
    );
    assert.equal(
      callErrorText(canceled, parseBatchDetails(canceled.details)),
      "Stopped after publication",
    );
  },
);

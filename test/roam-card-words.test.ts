import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { moveHeader } from "../roam/card-words.ts";
import { messages } from "../roam/contract.ts";
import { getWords, makeToolCall } from "./roam-plugin-support.ts";

nodeTest(
  "roam card words cover labels, summaries, and null-subject fallback across all tools",
  () => {
    const scenarios = [
      {
        tool: "apply_patch" as const,
        singleArgs: {
          input: "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch",
        },
        multiArgs: {
          input:
            "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Update File: src/b.ts\n@@\n-c\n+d\n*** End Patch",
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
        multiArgs: {
          files: [
            { path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
            { path: "src/b.ts", edits: [{ oldText: "c", newText: "d" }] },
          ],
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
        multiArgs: {
          files: [
            { path: "src/a.ts", content: "a", mode: "create" },
            { path: "src/b.ts", content: "b", mode: "create" },
          ],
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

    for (const scenario of scenarios) {
      const { describe, running, description, file, summary } = getWords(scenario.tool);
      const previewSingleArgs = { ...scenario.singleArgs, preview: true };
      const previewMultiArgs = { ...scenario.multiArgs, preview: true };

      const singleDoneCall = makeToolCall(scenario.tool, scenario.singleArgs);
      const singleLabel = describe(singleDoneCall);
      assert.equal(singleLabel.kind, "edit");
      assert.equal(singleLabel.verb.key, scenario.keys.done);
      assert.deepEqual(singleLabel.verb.params, ["app.ts"]);
      assert.equal(singleLabel.object, "app.ts");
      assert.equal(file(singleDoneCall), "src/app.ts");
      assert.equal(description(singleDoneCall), "src/app.ts");

      // Null subject must fall back to args for single, multi, and preview calls.
      const nullSingle = describe(
        makeToolCall(scenario.tool, scenario.singleArgs, { subject: null }),
      );
      assert.equal(nullSingle.verb.key, scenario.keys.done);
      assert.equal(nullSingle.object, "app.ts");
      const nullMulti = describe(
        makeToolCall(scenario.tool, scenario.multiArgs, { subject: null }),
      );
      assert.equal(nullMulti.verb.key, scenario.keys.multiDone);
      assert.deepEqual(nullMulti.verb.params, [2]);
      const nullPreview = describe(
        makeToolCall(scenario.tool, previewSingleArgs, { subject: null }),
      );
      assert.equal(nullPreview.verb.key, scenario.keys.previewDone);
      assert.equal(nullPreview.object, "app.ts");

      const singleRunning = running(
        makeToolCall(scenario.tool, scenario.singleArgs, { status: "running" }),
      );
      assert.equal(singleRunning.verb.key, scenario.keys.running);
      assert.deepEqual(singleRunning.verb.params, ["app.ts"]);

      assert.equal(
        describe(makeToolCall(scenario.tool, previewSingleArgs)).verb.key,
        scenario.keys.previewDone,
      );
      assert.equal(
        running(makeToolCall(scenario.tool, previewSingleArgs, { status: "running" })).verb.key,
        scenario.keys.previewRunning,
      );

      for (const status of ["error", "interrupted", "cancelled"] as const) {
        const neutral = describe(makeToolCall(scenario.tool, scenario.singleArgs, { status }));
        assert.equal(neutral.verb.key, scenario.keys.neutral, `${scenario.tool} ${status}`);
        assert.equal(/\bfailed\b/iu.test(messages.render(neutral.verb)), false);
        const neutralPreview = describe(makeToolCall(scenario.tool, previewSingleArgs, { status }));
        assert.equal(neutralPreview.verb.key, scenario.keys.neutralPreview);
      }

      const multiDoneCall = makeToolCall(scenario.tool, scenario.multiArgs);
      const multiLabel = describe(multiDoneCall);
      assert.equal(multiLabel.verb.key, scenario.keys.multiDone);
      assert.deepEqual(multiLabel.verb.params, [2]);
      assert.equal(multiLabel.object, undefined);
      assert.equal(file(multiDoneCall), undefined);
      assert.equal(description(multiDoneCall), "src/a.ts, src/b.ts");

      assert.equal(
        running(makeToolCall(scenario.tool, scenario.multiArgs, { status: "running" })).verb.key,
        scenario.keys.multiRunning,
      );
      const multiNeutral = describe(
        makeToolCall(scenario.tool, scenario.multiArgs, { status: "error" }),
      );
      assert.equal(multiNeutral.verb.key, scenario.keys.neutralMulti);
      assert.deepEqual(multiNeutral.verb.params, [2]);
      assert.equal(/\bfailed\b/iu.test(messages.render(multiNeutral.verb)), false);
      assert.equal(
        describe(makeToolCall(scenario.tool, previewMultiArgs)).verb.key,
        scenario.keys.previewMultiDone,
      );

      const emptyCall = makeToolCall(scenario.tool, {}, { subject: null });
      assert.equal(describe(emptyCall).verb.key, scenario.keys.emptyDone);
      assert.equal(file(emptyCall), undefined);

      const subjectTailLabel = describe(
        makeToolCall(scenario.tool, {}, { subject: { count: 1, pathTail: "deep/nested/tail.ts" } }),
      );
      assert.equal(subjectTailLabel.verb.key, scenario.keys.done);
      assert.equal(subjectTailLabel.object, "tail.ts");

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

nodeTest("roam card words resolve file(), description(), and moveHeader across outcomes", () => {
  const patch = getWords("apply_patch");
  const write = getWords("write_files");
  const moveInput =
    "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch";
  const deleteInput = "*** Begin Patch\n*** Delete File: src/gone.ts\n*** End Patch";

  const committedMove = makeToolCall(
    "apply_patch",
    { input: moveInput },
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
  assert.equal(patch.describe(committedMove).object, "old.ts");
  assert.equal(
    patch.describe(
      makeToolCall("apply_patch", {}, { subject: { count: 1, paths: ["src/old.ts"] } }),
    ).object,
    "old.ts",
  );
  assert.equal(patch.file(committedMove), "src/new.ts");
  assert.equal(patch.description(committedMove), "src/old.ts -> src/new.ts");

  const cases = [
    {
      words: patch,
      call: makeToolCall(
        "apply_patch",
        { input: deleteInput },
        {
          details: {
            preview: false,
            modifiedFiles: ["src/gone.ts"],
            files: [{ path: "src/gone.ts", operation: "delete", status: "applied" }],
          },
        },
      ),
      file: undefined,
      description: "src/gone.ts",
    },
    {
      words: patch,
      call: makeToolCall(
        "apply_patch",
        { input: deleteInput },
        {
          output: "Deleted src/gone.ts\nVerified removal",
          details: {
            preview: false,
            modifiedFiles: ["src/gone.ts"],
            files: [{ path: "src/gone.ts", operation: "delete", status: "applied" }],
          },
        },
      ),
      file: undefined,
      description: "Deleted src/gone.ts",
    },
    {
      words: patch,
      call: makeToolCall(
        "apply_patch",
        { input: moveInput, preview: true },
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
      ),
      file: "src/old.ts",
      description: "src/old.ts -> src/new.ts",
    },
    {
      words: patch,
      call: makeToolCall(
        "apply_patch",
        { input: "*** Begin Patch\n*** Delete File: src/keep.ts\n*** End Patch", preview: true },
        {
          details: {
            preview: true,
            modifiedFiles: [],
            files: [
              { path: "src/keep.ts", operation: "delete", status: "unattempted", preview: true },
            ],
          },
        },
      ),
      file: "src/keep.ts",
      description: "src/keep.ts",
    },
    {
      words: patch,
      call: makeToolCall("apply_patch", { input: moveInput }),
      file: "src/old.ts",
      description: "src/old.ts -> src/new.ts",
    },
    {
      words: patch,
      call: makeToolCall("apply_patch", { input: deleteInput }),
      file: "src/gone.ts",
      description: "src/gone.ts",
    },
    {
      words: write,
      call: makeToolCall("write_files", {
        files: [{ path: "src/new.ts", content: "hello", mode: "create" }],
        preview: true,
      }),
      file: undefined,
      description: "src/new.ts",
    },
    {
      words: write,
      call: makeToolCall("write_files", {
        files: [{ path: "src/new.ts", content: "hello", mode: "create" }],
      }),
      file: "src/new.ts",
      description: "src/new.ts",
    },
    {
      words: patch,
      call: makeToolCall(
        "apply_patch",
        {},
        { subject: { count: 1, paths: ["src/old.ts", "src/new.ts"] } },
      ),
      file: "src/old.ts",
      description: "src/old.ts -> src/new.ts",
    },
    {
      words: patch,
      call: makeToolCall(
        "apply_patch",
        {},
        { subject: { count: 1, preview: true, paths: ["src/old.ts", "src/new.ts"] } },
      ),
      file: "src/old.ts",
      description: "src/old.ts -> src/new.ts",
    },
    {
      words: patch,
      call: makeToolCall(
        "apply_patch",
        { input: moveInput },
        {
          details: {
            preview: false,
            modifiedFiles: [],
            files: [
              { path: "src/old.ts", operation: "move", status: "uncertain", moveTo: "src/new.ts" },
            ],
          },
        },
      ),
      file: "src/old.ts",
      description: "src/old.ts -> src/new.ts",
    },
    {
      words: write,
      call: makeToolCall(
        "write_files",
        { files: [{ path: "src/new.ts", content: "hello", mode: "create" }] },
        {
          details: {
            preview: false,
            modifiedFiles: [],
            files: [{ path: "src/new.ts", operation: "create", status: "uncertain" }],
          },
        },
      ),
      file: "src/new.ts",
      description: "src/new.ts",
    },
    {
      words: write,
      call: makeToolCall(
        "write_files",
        { files: [{ path: "src/new.ts", content: "hello", mode: "create" }] },
        {
          status: "error",
          details: {
            preview: false,
            modifiedFiles: [],
            files: [{ path: "src/new.ts", operation: "create", status: "failed" }],
          },
        },
      ),
      file: undefined,
      description: "src/new.ts",
    },
  ];
  for (const item of cases) {
    assert.equal(item.words.file(item.call), item.file);
    assert.equal(item.words.description(item.call), item.description);
  }

  const movedToLabel = messages.render(messages.message("movedTo"));
  assert.deepEqual(moveHeader({ moveTo: "src/new.ts" }, movedToLabel), {
    arrow: "→",
    arrowAriaHidden: true,
    hiddenLabel: "moved to ",
    target: "src/new.ts",
  });
  assert.equal(moveHeader({ moveTo: undefined }, movedToLabel), undefined);
  assert.equal(messages.render(messages.message("canceled")), "Canceled");
});

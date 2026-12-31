import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { fileDisplayPaths, parseBatchDetails } from "../roam/card-receipts.ts";
import {
  callErrorText,
  filePathRules,
  fileSectionLabelKey,
  fileStatusKey,
  visibleFileWarnings,
} from "../roam/card-words.ts";
import type { ApplyEditsTool } from "../roam/contract.ts";
import { getWords, makeToolCall } from "./roam-plugin-support.ts";

nodeTest(
  "callErrorText and error descriptions handle partial failures, cancellations, and blank errors",
  () => {
    const patch = getWords("apply_patch");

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
            { path: "src/old.ts", operation: "move", status: "failed", moveTo: "src/new.ts" },
          ],
        },
      },
    );
    assert.equal(patch.file(failedMove), "src/old.ts");
    assert.equal(patch.description(failedMove), "Destination already exists");
    assert.equal(
      callErrorText(failedMove, parseBatchDetails(failedMove.details)),
      "Destination already exists\nsecond line",
    );

    const partialFailure = makeToolCall(
      "apply_patch",
      {},
      {
        status: "error",
        details: {
          preview: false,
          modifiedFiles: ["src/a.ts", "src/b.ts"],
          error: "Match not found in src/c.ts\ndetails on next line",
          files: [
            { path: "src/a.ts", operation: "patch", status: "applied" },
            { path: "src/b.ts", operation: "patch", status: "applied" },
            { path: "src/c.ts", operation: "patch", status: "failed" },
          ],
        },
      },
    );
    assert.equal(
      patch.description(partialFailure),
      "Partial failure (2 files verified): Match not found in src/c.ts",
    );

    const diagnosticOnly = makeToolCall(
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
    assert.equal(callErrorText(diagnosticOnly, undefined), "Malformed patch header");
    assert.equal(patch.description(diagnosticOnly), "Malformed patch header");

    const blankError = makeToolCall(
      "write_files",
      {},
      {
        status: "error",
        output: "\n \t",
        details: { error: "\t\r ", files: [{ path: " ", status: "failed" }] },
        diagnostics: [{ severity: "error", code: "failed", message: "Write failed" }],
      },
    );
    const blankParsed = parseBatchDetails(blankError.details);
    assert.equal(callErrorText(blankError, undefined), "Write failed");
    assert.equal(callErrorText(blankError, blankParsed), "Write failed");

    const cancelCases: readonly {
      readonly name: string;
      readonly tool: ApplyEditsTool;
      readonly call: ReturnType<typeof makeToolCall>;
      readonly error: string | undefined;
      readonly description: string;
    }[] = [
      {
        name: "committed with modifiedFiles",
        tool: "apply_patch",
        call: makeToolCall(
          "apply_patch",
          {},
          {
            status: "cancelled",
            details: {
              modifiedFiles: ["src/a.ts"],
              error: "Canceled after updating src/a.ts",
              files: [
                { path: "src/a.ts", operation: "patch", status: "applied" },
                { path: "src/b.ts", operation: "patch", status: "unattempted" },
              ],
            },
          },
        ),
        error: "Canceled after updating src/a.ts",
        description: "Partial failure (1 file verified): Canceled after updating src/a.ts",
      },
      {
        name: "committed with empty modifiedFiles",
        tool: "write_files",
        call: makeToolCall(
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
        ),
        error: "Stopped after publication",
        description: "Stopped after publication",
      },
      {
        name: "uncertain file",
        tool: "apply_patch",
        call: makeToolCall(
          "apply_patch",
          {},
          {
            status: "cancelled",
            details: {
              modifiedFiles: [],
              error: "Publish interrupted; inspect src/a.ts",
              files: [{ path: "src/a.ts", operation: "patch", status: "uncertain" }],
            },
          },
        ),
        error: "Publish interrupted; inspect src/a.ts",
        description: "Publish interrupted; inspect src/a.ts",
      },
      {
        name: "failed file",
        tool: "apply_patch",
        call: makeToolCall(
          "apply_patch",
          {},
          {
            status: "cancelled",
            details: {
              modifiedFiles: [],
              error: "Failed before cancellation",
              files: [{ path: "src/a.ts", operation: "patch", status: "failed" }],
            },
          },
        ),
        error: "Failed before cancellation",
        description: "Failed before cancellation",
      },
      {
        name: "committed without error",
        tool: "apply_patch",
        call: makeToolCall(
          "apply_patch",
          {},
          {
            status: "cancelled",
            output: "Updated 1 file: src/a.ts.",
            details: {
              modifiedFiles: ["src/a.ts"],
              files: [{ path: "src/a.ts", operation: "patch", status: "applied" }],
            },
          },
        ),
        error: undefined,
        description: "Updated 1 file: src/a.ts.",
      },
      {
        name: "clean unattempted",
        tool: "apply_patch",
        call: makeToolCall(
          "apply_patch",
          {},
          {
            status: "cancelled",
            output: "canceled output",
            details: {
              modifiedFiles: [],
              error: "should stay hidden",
              files: [{ path: "src/gone.ts", operation: "delete", status: "unattempted" }],
            },
          },
        ),
        error: undefined,
        description: "canceled output",
      },
      {
        name: "clean unchanged",
        tool: "apply_patch",
        call: makeToolCall(
          "apply_patch",
          {},
          {
            status: "cancelled",
            details: {
              modifiedFiles: [],
              error: "should stay hidden on clean cancel",
              files: [{ path: "src/a.ts", operation: "patch", status: "unchanged" }],
            },
          },
        ),
        error: undefined,
        description: "src/a.ts",
      },
      {
        name: "no receipt details",
        tool: "replace_text",
        call: makeToolCall(
          "replace_text",
          { files: [{ path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] }] },
          { status: "cancelled", output: "canceled output" },
        ),
        error: undefined,
        description: "src/a.ts",
      },
    ];
    for (const item of cancelCases) {
      const parsed = parseBatchDetails(item.call.details);
      assert.equal(callErrorText(item.call, parsed), item.error, item.name);
      assert.equal(getWords(item.tool).description(item.call), item.description, item.name);
    }
  },
);

nodeTest("file outcomes, section labels, and path linking rules stay consistent", () => {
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
    const file = parseBatchDetails({
      preview,
      modifiedFiles: [],
      files: [
        { path: "src/a.ts", ...(operation === undefined ? {} : { operation }), status, preview },
      ],
    })?.files[0];
    assert.ok(file);
    assert.equal(fileStatusKey(file), key);
    assert.equal(fileSectionLabelKey(file), section);
  }

  // [path, operation, status, preview, moveTo, requested, primaryPath, linkSource, linkTarget]
  const pathRules = [
    ["a.ts", "edit", "applied", false, undefined, false, "a.ts", true, false],
    ["a.ts", "create", "applied", false, undefined, false, "a.ts", true, false],
    ["a.ts", "create", "unattempted", false, undefined, false, undefined, false, false],
    ["a.ts", "create", "failed", false, undefined, false, undefined, false, false],
    ["a.ts", "create", "uncertain", false, undefined, false, "a.ts", true, false],
    ["a.ts", "create", undefined, false, undefined, true, "a.ts", true, false],
    ["a.ts", "create", "unattempted", true, undefined, false, undefined, false, false],
    ["a.ts", "create", undefined, true, undefined, true, undefined, false, false],
    ["a.ts", "delete", "applied", false, undefined, false, undefined, false, false],
    ["a.ts", "delete", "failed", false, undefined, false, "a.ts", true, false],
    ["a.ts", "delete", "uncertain", false, undefined, false, "a.ts", true, false],
    ["a.ts", "delete", "unattempted", true, undefined, false, "a.ts", true, false],
    ["a.ts", "delete", undefined, false, undefined, true, "a.ts", true, false],
    ["old.ts", "move", "applied", false, "new.ts", false, "new.ts", false, true],
    ["old.ts", "move", "failed", false, "new.ts", false, "old.ts", true, false],
    ["old.ts", "move", "uncertain", false, "new.ts", false, "old.ts", true, true],
    ["old.ts", "move", "unattempted", true, "new.ts", false, "old.ts", true, false],
    ["old.ts", "move", undefined, false, "new.ts", true, "old.ts", true, true],
    ["old.ts", "move", undefined, true, "new.ts", true, "old.ts", true, false],
    ["a.ts", "edit", undefined, false, undefined, true, "a.ts", true, false],
  ] as const;
  for (const [
    path,
    operation,
    status,
    preview,
    moveTo,
    requested,
    primaryPath,
    linkSource,
    linkTarget,
  ] of pathRules) {
    assert.deepEqual(
      filePathRules({ path, operation, status, preview, moveTo, requested }),
      { primaryPath, linkSource, linkTarget },
      `${operation}/${String(status)}/preview=${String(preview)}`,
    );
  }
});

nodeTest(
  "warning stripping and deduplication handle tricky paths, multi-file sets, and severities",
  () => {
    const { description } = getWords("replace_text");
    const warn = (message: string) => ({
      severity: "warn" as const,
      code: "edit_warning",
      message,
    });

    const baseWarning = "edits[0] in src/a.ts made no change: oldText and newText are identical.";
    const trickyPath = "notes Warning: draft.txt";
    const trickyWarning = `edits[0] in ${trickyPath} made no change: oldText and newText are identical.`;
    const collisionPath = "notes Warning: warn a.txt";

    const warningCases = [
      {
        name: "strips surfaced warning",
        files: [{ path: "src/a.ts", status: "applied", warnings: [baseWarning] }],
        output: `Updated 1 file (+1/-1): src/a.ts. Warning: ${baseWarning}`,
        diagnostics: [warn(baseWarning)],
        expected: "Updated 1 file (+1/-1): src/a.ts.",
      },
      {
        name: "keeps unsurfaced warning",
        files: [{ path: "src/a.ts", status: "applied", warnings: [baseWarning] }],
        output: `Updated 1 file (+1/-1): src/a.ts. Warning: ${baseWarning}`,
        diagnostics: [],
        expected: `Updated 1 file (+1/-1): src/a.ts. Warning: ${baseWarning}`,
      },
      {
        name: "preserves filename containing Warning: when stripping trailing warning",
        files: [{ path: trickyPath, status: "applied", warnings: [trickyWarning] }],
        output: `Updated 1 file (+1/-1): ${trickyPath}. Warning: ${trickyWarning}`,
        diagnostics: [warn(trickyWarning)],
        expected: `Updated 1 file (+1/-1): ${trickyPath}.`,
      },
      {
        name: "preserves filename containing Warning: when output has no trailing warning",
        files: [{ path: trickyPath, status: "applied", warnings: ["Separate surfaced warning."] }],
        output: `Updated 1 file (+1/-1): ${trickyPath}.`,
        diagnostics: [warn("Separate surfaced warning.")],
        expected: `Updated 1 file (+1/-1): ${trickyPath}.`,
      },
      {
        name: "handles prefix collision with trailing warning",
        files: [{ path: collisionPath, status: "applied", warnings: ["warn a"] }],
        output: `Updated 1 file (+1/-1): ${collisionPath}. Warning: warn a.`,
        diagnostics: [warn("warn a")],
        expected: `Updated 1 file (+1/-1): ${collisionPath}.`,
      },
      {
        name: "handles prefix collision without trailing warning",
        files: [{ path: collisionPath, status: "applied", warnings: ["warn a"] }],
        output: `Updated 1 file (+1/-1): ${collisionPath}.`,
        diagnostics: [warn("warn a")],
        expected: `Updated 1 file (+1/-1): ${collisionPath}.`,
      },
      {
        name: "deduplicates shared multi-file warnings",
        files: [
          { path: "src/a.ts", status: "applied", warnings: ["Shared warning"] },
          {
            path: "src/b.ts",
            status: "applied",
            warnings: ["Shared warning", "Second file warning"],
          },
        ],
        output:
          "Updated 2 files (+2/-2): src/a.ts, src/b.ts. Warning: Shared warning. Second file warning.",
        diagnostics: [warn("Shared warning"), warn("Second file warning")],
        expected: "Updated 2 files (+2/-2): src/a.ts, src/b.ts.",
      },
    ];
    for (const item of warningCases) {
      const call = makeToolCall(
        "replace_text",
        {
          files: item.files.map(({ path }) => ({ path, edits: [{ oldText: "a", newText: "b" }] })),
        },
        { output: item.output, details: { files: item.files }, diagnostics: item.diagnostics },
      );
      assert.equal(description(call), item.expected, item.name);
    }

    // Only diagnostics with severity === "warn" hide matching warnings.
    const warnings = ["First warning", "Second warning"];
    const mixedOutput = "Updated x.ts. Warning: First warning. Second warning.";
    const mixedCall = makeToolCall(
      "replace_text",
      {},
      {
        output: mixedOutput,
        details: { files: [{ path: "x.ts", status: "applied", warnings }] },
        diagnostics: [
          warn("First warning"),
          { severity: "error", code: "edit_error", message: "Second warning" },
        ],
      },
    );
    assert.equal(description(mixedCall), mixedOutput);
    const parsedFile = parseBatchDetails(mixedCall.details)?.files[0];
    assert.ok(parsedFile);
    assert.deepEqual(visibleFileWarnings(parsedFile, []), warnings);
    assert.deepEqual(visibleFileWarnings(parsedFile, mixedCall.diagnostics), ["Second warning"]);
    assert.equal(description({ ...mixedCall, diagnostics: warnings.map(warn) }), "Updated x.ts.");
  },
);

nodeTest(
  "display paths shorten relative args by path style, Unicode boundaries, and alignment",
  () => {
    const write = getWords("write_files");
    const patch = getWords("apply_patch");

    const absoluteFile = "/private/var/folders/ab/T/workspace/src/app.ts";
    const absoluteOther = "/private/var/folders/ab/T/workspace/src/other.ts";
    const absoluteOld = "/private/var/folders/ab/T/workspace/src/old.ts";
    const absoluteNew = "/private/var/folders/ab/T/workspace/src/new.ts";

    const shorteningCases = [
      ["src/app.ts", absoluteFile, "src/app.ts"],
      ["other/app.ts", absoluteFile, absoluteFile],
      [absoluteFile, absoluteFile, absoluteFile],
      ["../workspace/src/app.ts", absoluteFile, absoluteFile],
      ["~backup.txt", "/ws/~backup.txt", "~backup.txt"],
      ["a:b.ts", "/ws/a:b.ts", "a:b.ts"],
      ["~/x.ts", "/ws/~/x.ts", "/ws/~/x.ts"],
      ["/src/x.ts", "/ws/src/x.ts", "/ws/src/x.ts"],
      ["C:a.ts", "C:\\ws\\C:a.ts", "C:\\ws\\C:a.ts"],
      ["~\\x.ts", "C:\\ws\\~\\x.ts", "C:\\ws\\~\\x.ts"],
      ["src/x.ts", "C:\\ws\\src\\x.ts", "src/x.ts"],
    ] as const;
    for (const [argPath, fullPath, expected] of shorteningCases) {
      const call = makeToolCall(
        "write_files",
        { files: [{ path: argPath, content: "next\n", mode: "replace" }] },
        { details: { files: [{ path: fullPath, operation: "rewrite", status: "applied" }] } },
      );
      const parsed = parseBatchDetails(call.details);
      assert.ok(parsed);
      assert.equal(fileDisplayPaths("write_files", call, parsed)[0]?.path, expected, argPath);
      assert.equal(write.file(call), expected, argPath);
    }

    // Output replacement respects suffix boundaries and Unicode word characters.
    const suffixCall = makeToolCall(
      "write_files",
      { files: [{ path: "src/app.ts", content: "next\n", mode: "replace" }] },
      {
        output: `Updated 1 file: ${absoluteFile} (backup ${absoluteFile}.bak).`,
        details: { files: [{ path: absoluteFile, operation: "rewrite", status: "applied" }] },
      },
    );
    assert.equal(
      write.description(suffixCall),
      `Updated 1 file: src/app.ts (backup ${absoluteFile}.bak).`,
    );

    const unicodeCall = makeToolCall(
      "write_files",
      { files: ["pkg/a", "a", "b", "b:more"].map((path) => ({ path, content: "" })) },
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
      write.description(unicodeCall),
      "Updated pkg/a, a, b:more, b, /ws/bé.ts, /ws/b\u0301.ts, and /ws/b.猫.",
    );

    // Move shortens both source and destination in display paths and description.
    const moveCall = makeToolCall(
      "apply_patch",
      {
        input:
          "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n*** End Patch",
      },
      {
        output: `Moved 1 file: ${absoluteOld} → ${absoluteNew}.`,
        details: {
          modifiedFiles: [absoluteOld, absoluteNew],
          files: [{ path: absoluteOld, operation: "move", status: "applied", moveTo: absoluteNew }],
        },
      },
    );
    const moveParsed = parseBatchDetails(moveCall.details);
    assert.ok(moveParsed);
    assert.deepEqual(fileDisplayPaths("apply_patch", moveCall, moveParsed), [
      { path: "src/old.ts", moveTo: "src/new.ts" },
    ]);
    assert.equal(patch.file(moveCall), "src/new.ts");
    assert.equal(patch.description(moveCall), "Moved 1 file: src/old.ts → src/new.ts.");

    // Misaligned indices and discarded null entries do not shift labels or collapse a batch.
    const misalignedCall = makeToolCall(
      "replace_text",
      {
        files: [
          { path: "src/old.ts", edits: [{ oldText: "a", newText: "b" }] },
          { path: "src/app.ts", edits: [{ oldText: "a", newText: "b" }] },
        ],
      },
      {
        details: {
          files: [
            { path: absoluteFile, operation: "edit", status: "applied" },
            { path: absoluteOther, operation: "edit", status: "applied" },
          ],
        },
      },
    );
    const misalignedParsed = parseBatchDetails(misalignedCall.details);
    assert.ok(misalignedParsed);
    assert.deepEqual(fileDisplayPaths("replace_text", misalignedCall, misalignedParsed), [
      { path: absoluteFile, moveTo: undefined },
      { path: absoluteOther, moveTo: undefined },
    ]);

    const twoArgFiles = [
      { path: "a.ts", content: "" },
      { path: "src/a.ts", content: "" },
    ];
    const appliedFile = { path: "/ws/src/a.ts", status: "applied" };
    const droppedReceipt = makeToolCall(
      "write_files",
      { files: twoArgFiles },
      { details: { files: [null, appliedFile] } },
    );
    const droppedArgs = makeToolCall(
      "write_files",
      { files: [null, twoArgFiles[0] ?? null] },
      { details: { files: [appliedFile] } },
    );
    for (const call of [droppedReceipt, droppedArgs]) {
      const parsed = parseBatchDetails(call.details);
      assert.ok(parsed);
      assert.deepEqual(fileDisplayPaths("write_files", call, parsed), [
        { path: appliedFile.path, moveTo: undefined },
      ]);
    }
    assert.equal(write.file(droppedReceipt), undefined);
    assert.equal(write.file(droppedArgs), appliedFile.path);
    assert.equal(
      write.file(makeToolCall("write_files", { files: [null, twoArgFiles[0] ?? null] })),
      undefined,
    );
  },
);

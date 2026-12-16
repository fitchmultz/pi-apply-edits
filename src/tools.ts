import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionContext, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, Text } from "@earendil-works/pi-tui";
import { Type, type Static, type TSchema } from "typebox";
import {
  applyPatchToFiles,
  replaceTextInFiles,
  writeFiles,
  resolveInputPath,
  MAX_BATCH_FILES,
  MAX_EDITS_PER_FILE,
  type ApplyEditsBatchDetails,
} from "./apply-edits.ts";
import { isRecord } from "./editing/contracts.ts";
import { bindPatchPaths, parsePatch, PATCH_GRAMMAR } from "./patch.ts";
import { editingResultRenderer } from "./tool-rendering.ts";
import { receiptSchema, toolResult } from "./tool-results.ts";

export { EDITING_TOOL_NAMES } from "./editing/contracts.ts";
const pathSchema = Type.String({
  minLength: 1,
  description: "Relative to cwd, absolute, or ~/.",
});
const previewSchema = Type.Optional(
  Type.Boolean({ description: "Read-only; no staging or publication probes." }),
);
export const patchSchema = Type.Object(
  {
    input: Type.String({
      description:
        "*** Begin Patch … *** End Patch. Headers: *** Add File:, *** Update File: (optional *** Move to:), *** Delete File:. Updates: original order; @@ or @@ <literal source line>, never line numbers. Prefix context/removals/additions with space/-/+. End an EOF append with *** End of File. Add File: + on every line, even blank; no @@.",
    }),
    preview: previewSchema,
  },
  { additionalProperties: false },
);
export const replaceTextSchema = Type.Object(
  {
    files: Type.Array(
      Type.Object(
        {
          path: pathSchema,
          edits: Type.Array(
            Type.Object(
              {
                oldText: Type.String({
                  minLength: 1,
                  description: "Text to replace, insertion anchor or inclusive start.",
                }),
                newText: Type.String({
                  description: "Replacement or insertion, including separators. Empty deletes.",
                }),
                endText: Type.Optional(
                  Type.String({
                    minLength: 1,
                    description:
                      "Unique inclusive end after oldText. Excludes all:true and insert.",
                  }),
                ),
                all: Type.Optional(
                  Type.Boolean({
                    description: "All non-overlapping matches (default false).",
                  }),
                ),
                insert: Type.Optional(
                  StringEnum(["before", "after"] as const, {
                    description: "Keep oldText; no implicit separator.",
                  }),
                ),
              },
              { additionalProperties: false },
            ),
            {
              minItems: 1,
              maxItems: MAX_EDITS_PER_FILE,
              description: "Each edit sees all preceding edits.",
            },
          ),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: MAX_BATCH_FILES },
    ),
    preview: previewSchema,
  },
  { additionalProperties: false },
);
export const writeFilesSchema = Type.Object(
  {
    files: Type.Array(
      Type.Object(
        {
          path: pathSchema,
          content: Type.String(),
          mode: StringEnum(["create", "replace"] as const, {
            description: "create refuses existing entries; replace requires an existing file.",
          }),
          preserveFormatting: Type.Optional(
            Type.Boolean({
              description:
                "Preserve BOM and dominant line ending on replace (default true). Creates always use exact content.",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: MAX_BATCH_FILES },
    ),
    preview: previewSchema,
  },
  { additionalProperties: false },
);

export type ReplaceTextParameters = Static<typeof replaceTextSchema>;
export type WriteFilesParameters = Static<typeof writeFilesSchema>;
type Details = ApplyEditsBatchDetails | undefined;

// Older hosts ignore the hook. Use the host's parameter type even when it supplies
// a different TypeBox release than this extension's development dependencies.
interface EditingTool<T extends TSchema> extends ToolDefinition<T, Details, unknown> {
  readonly getLocalEditTargets: (params: Parameters<ToolDefinition<T>["execute"]>[1]) => {
    paths: readonly string[];
    preview: boolean;
  };
}
type PatchTool = EditingTool<typeof patchSchema>;
type ReplaceTool = EditingTool<typeof replaceTextSchema>;
type WriteTool = EditingTool<typeof writeFilesSchema>;
export type EditingTools = [PatchTool, ReplaceTool, WriteTool];
export type EditingCwdResolver = (ctx?: ExtensionContext) => string;

export interface EditingCallTracker {
  readonly start: (toolCallId: string, rawArgs: unknown) => void;
  readonly end: (toolCallId: string) => void;
  readonly clear: () => void;
}

interface TrackerState {
  readonly pendingIds: WeakMap<object, string[]>;
  readonly callCwds: Map<string, string>;
}

interface CwdAdmission {
  readonly prepare: <T extends object>(
    raw: unknown,
    build: (resolveCwd: () => string | undefined) => T,
  ) => T;
  readonly resolve: (id: string, params: object, ctx: ExtensionContext) => string;
}

const trackerStates = new WeakMap<EditingCallTracker, TrackerState>();

export function createEditingCallTracker(): EditingCallTracker {
  const pendingIds = new WeakMap<object, string[]>();
  const callCwds = new Map<string, string>();
  const tracker: EditingCallTracker = {
    start(toolCallId, rawArgs) {
      if (!isRecord(rawArgs)) {
        return;
      }
      const queue = pendingIds.get(rawArgs);
      if (queue === undefined) {
        pendingIds.set(rawArgs, [toolCallId]);
      } else {
        queue.push(toolCallId);
      }
    },
    end(toolCallId) {
      callCwds.delete(toolCallId);
    },
    clear() {
      callCwds.clear();
    },
  };
  trackerStates.set(tracker, { pendingIds, callCwds });
  return tracker;
}

function shiftPendingId(state: TrackerState | undefined, raw: unknown): string | undefined {
  if (state === undefined || !isRecord(raw)) {
    return undefined;
  }
  const queue = state.pendingIds.get(raw);
  if (queue === undefined) {
    return undefined;
  }
  const id = queue.shift();
  if (queue.length === 0) {
    state.pendingIds.delete(raw);
  }
  return id;
}

function createCwdAdmission(
  getCwd: EditingCwdResolver | undefined,
  tracker: EditingCallTracker | undefined,
): CwdAdmission {
  const admittedCwds = new WeakMap<object, string>();
  const state = tracker === undefined ? undefined : trackerStates.get(tracker);
  return {
    prepare(raw, build) {
      const toolCallId = shiftPendingId(state, raw);
      let resolvedCwd: string | undefined;
      const prepared = build(() => {
        resolvedCwd ??= getCwd?.();
        return resolvedCwd;
      });
      if (resolvedCwd !== undefined) {
        admittedCwds.set(prepared, resolvedCwd);
        if (toolCallId !== undefined) {
          state?.callCwds.set(toolCallId, resolvedCwd);
        }
      }
      return prepared;
    },
    resolve(id, params, ctx) {
      const tracked = state?.callCwds.get(id);
      if (tracked !== undefined) {
        state?.callCwds.delete(id);
        return tracked;
      }
      return admittedCwds.get(params) ?? getCwd?.(ctx) ?? ctx.cwd;
    },
  };
}

const nestedReceiptGuideline =
  "Nested editing calls, such as codemode's, return full receipts (files[].diff). Emit summary and needed fields; on error include error, modifiedFiles, and each file's path and status.";
const shared: Pick<
  ToolDefinition<TSchema, Details, unknown>,
  "executionMode" | "outputSchema" | "promptGuidelines" | "renderResult"
> = {
  executionMode: "parallel",
  outputSchema: receiptSchema,
  promptGuidelines: [nestedReceiptGuideline],
  renderResult: editingResultRenderer,
};

export const DEFAULT_EDITING_GUIDELINE =
  "Use apply_patch for focused edits, replace_text for repeated replacements or large anchored ranges, and write_files for complete files. Preview only when needed.";

export function createEditingTools(
  getCwd?: EditingCwdResolver,
  tracker?: EditingCallTracker,
): EditingTools {
  const admission = createCwdAdmission(getCwd, tracker);
  return [createPatchTool(admission), createReplaceTool(admission), createWriteTool(admission)];
}

/**
 * OpenAI grammar sampling carries only the patch text, so `preview` exists only where the
 * provider sends JSON arguments.
 */
function createPatchTool(admission: CwdAdmission): PatchTool {
  return {
    ...shared,
    name: "apply_patch",
    label: "apply patch",
    description:
      "Apply a Codex patch. Add/move never overwrite. Each file is planned before writing; valid files still apply on other files’ match failures. Every chunk, including chunk 2+, must match uniquely in the remaining original source. Never rely on closing lines (`}`, `});`) alone: include 2–3 distinctive lines or use `@@ <unique line>`. Preserves BOM, local line endings and unchanged bytes; added indentation is literal.",
    promptSnippet: "Focused multi-file patches, creates, deletes, and moves.",
    promptGuidelines: [
      DEFAULT_EDITING_GUIDELINE,
      "Check each file’s status after editing errors. Retry only failed or unattempted files, never applied or uncertain ones.",
      nestedReceiptGuideline,
    ],
    parameters: patchSchema,
    constrainedSampling: { type: "grammar", variants: { openai_lark: PATCH_GRAMMAR } },
    prepareArguments(raw) {
      return admission.prepare(raw, (resolveCwd) => {
        if (!isRecord(raw) || typeof raw.input !== "string") {
          throw new Error("input must be a patch string");
        }
        optionalType(raw, "preview", "boolean");
        const cwd = resolveCwd();
        const input = cwd === undefined ? raw.input : bindPatchPaths(raw.input, cwd);
        return { ...raw, input };
      });
    },
    getLocalEditTargets(params) {
      return {
        paths: parsePatch(params.input).paths.map(({ path }) => path),
        preview: params.preview === true,
      };
    },
    async execute(id, params, signal, onUpdate, ctx) {
      const cwd = admission.resolve(id, params, ctx);
      return toolResult(
        await applyPatchToFiles(params.input, cwd, params.preview === true, signal, (summary) => {
          onUpdate?.({ content: [{ type: "text", text: summary }], details: undefined });
        }),
      );
    },
    renderCall(args, theme, context) {
      let paths = "patch";
      let parsed = false;
      const rawArgs: unknown = args;
      if (isRecord(rawArgs) && typeof rawArgs.input === "string") {
        try {
          const operations = parsePatch(rawArgs.input).operations;
          if (operations.length > 0) {
            paths = operations
              .map((operation) => replaceControlCharacters(operation.path))
              .join(", ");
            parsed = true;
          }
        } catch {
          // Streaming input can be incomplete.
        }
      }
      const previewPrefix = isRecord(rawArgs) && rawArgs.preview === true ? "preview; " : "";
      const color = parsed || context.argsComplete ? "accent" : "muted";
      return new Text(
        theme.fg("toolTitle", theme.bold("apply_patch ")) +
          theme.fg(color, `${previewPrefix}${paths}`),
        0,
        0,
      );
    },
  };
}

function structuredEditTargets(params: ReplaceTextParameters | WriteFilesParameters) {
  return { paths: params.files.map(({ path }) => path), preview: params.preview === true };
}

function createReplaceTool(admission: CwdAdmission): ReplaceTool {
  return {
    ...shared,
    name: "replace_text",
    label: "replace text",
    description:
      "Replace text or inclusive ranges, or insert at anchors. Matches must be unique unless all:true. Exact first, then unambiguous whole-line typography, trailing-space or uniform-indent correction. A match failure skips that file’s edits; valid files still apply.",
    promptSnippet: "Compact repeated replacements, anchored ranges, and inserts.",
    parameters: replaceTextSchema,
    getLocalEditTargets: structuredEditTargets,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    prepareArguments(raw) {
      return admission.prepare(raw, (resolveCwd) => {
        const input = structuredInput(raw);
        const cwd = resolveCwd();
        return {
          ...input,
          files: input.files.map((file: unknown) => prepareReplaceFile(file, cwd)),
        };
      });
    },
    async execute(id, params, signal, onUpdate, ctx) {
      const cwd = admission.resolve(id, params, ctx);
      return toolResult(
        await replaceTextInFiles(params, cwd, signal, (summary) => {
          onUpdate?.({ content: [{ type: "text", text: summary }], details: undefined });
        }),
      );
    },
    renderCall(args, theme, context) {
      return renderStructuredCall("replace_text", args, theme, context);
    },
  };
}

function createWriteTool(admission: CwdAdmission): WriteTool {
  return {
    ...shared,
    name: "write_files",
    label: "write files",
    description:
      "Write complete UTF-8 files. Valid files still apply if another fails existence checks.",
    promptSnippet: "Complete file writes with explicit create/replace modes.",
    parameters: writeFilesSchema,
    getLocalEditTargets: structuredEditTargets,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    prepareArguments(raw) {
      return admission.prepare(raw, (resolveCwd) => {
        const input = structuredInput(raw);
        const cwd = resolveCwd();
        return {
          ...input,
          files: input.files.map((file: unknown) => prepareWriteFile(file, cwd)),
        };
      });
    },
    async execute(id, params, signal, onUpdate, ctx) {
      const cwd = admission.resolve(id, params, ctx);
      return toolResult(
        await writeFiles(params, cwd, signal, (summary) => {
          onUpdate?.({ content: [{ type: "text", text: summary }], details: undefined });
        }),
      );
    },
    renderCall(args, theme, context) {
      return renderStructuredCall("write_files", args, theme, context);
    },
  };
}

function structuredInput(
  raw: unknown,
): Readonly<Record<string, unknown>> & { readonly files: readonly unknown[] } {
  if (!isRecord(raw) || !Array.isArray(raw.files)) {
    throw new Error("files must be an array");
  }
  optionalType(raw, "preview", "boolean");
  return { ...raw, files: raw.files };
}

function preparePath(
  file: unknown,
  cwd: string | undefined,
): Readonly<Record<string, unknown>> & { readonly path: string } {
  if (!isRecord(file) || typeof file.path !== "string") {
    throw new Error("Each file needs a string path");
  }
  return { ...file, path: cwd === undefined ? file.path : resolveInputPath(file.path, cwd) };
}

function prepareWriteFile(
  raw: unknown,
  cwd: string | undefined,
): WriteFilesParameters["files"][number] {
  const file = preparePath(raw, cwd);
  if (typeof file.content !== "string") {
    throw new Error("content must be a string");
  }
  if (file.mode !== "create" && file.mode !== "replace") {
    throw new Error('mode must be "create" or "replace"');
  }
  optionalType(file, "preserveFormatting", "boolean");
  return { ...file, content: file.content, mode: file.mode };
}

function prepareReplaceFile(
  raw: unknown,
  cwd: string | undefined,
): ReplaceTextParameters["files"][number] {
  const file = preparePath(raw, cwd);
  if (!Array.isArray(file.edits)) {
    throw new Error("edits must be an array");
  }
  return { ...file, edits: file.edits.map((edit: unknown) => prepareEdit(edit)) };
}

function prepareEdit(edit: unknown): ReplaceTextParameters["files"][number]["edits"][number] {
  if (!isRecord(edit) || typeof edit.oldText !== "string" || typeof edit.newText !== "string") {
    throw new Error("Each edit needs string oldText and newText fields");
  }
  optionalType(edit, "all", "boolean");
  optionalType(edit, "endText", "string");
  optionalType(edit, "insert", "string");
  return { ...edit, oldText: edit.oldText, newText: edit.newText };
}

function optionalType(
  value: Readonly<Record<string, unknown>>,
  key: string,
  type: "string" | "boolean",
): void {
  // Pi normalizes optional nulls, then coerces primitives. Keep our text/control types literal.
  if (value[key] !== null && value[key] !== undefined && typeof value[key] !== type) {
    throw new Error(`${key} must be a ${type}`);
  }
}

/**
 * Pi draws the header from the arguments as the model sent them, including a call that
 * `prepareArguments` then refuses: `files` can be missing, incomplete, or the array as a JSON string.
 */
function structuredCallLabel(args: unknown): {
  readonly label: string;
  readonly hasPaths: boolean;
} {
  if (!isRecord(args)) {
    return { label: "", hasPaths: false };
  }
  const files = Array.isArray(args.files) ? args.files : [];
  const previewPrefix = args.preview === true ? "preview; " : "";
  if (files.length === 0) {
    return { label: previewPrefix, hasPaths: false };
  }
  let hasPaths = false;
  const paths = files
    .slice(0, 3)
    .map((file) => {
      if (isRecord(file) && typeof file.path === "string" && file.path.length > 0) {
        hasPaths = true;
        return replaceControlCharacters(file.path);
      }
      return "…";
    })
    .join(", ");
  const overflow = files.length > 3 ? `, … ${files.length - 3} more` : "";
  return { label: `${previewPrefix}${paths}${overflow}`, hasPaths };
}

function renderStructuredCall(
  toolName: string,
  args: unknown,
  theme: Theme,
  context: { readonly argsComplete: boolean },
): Text {
  const title = theme.fg("toolTitle", theme.bold(`${toolName} `));
  const { label, hasPaths } = structuredCallLabel(args);
  if (!hasPaths) {
    const fallback = context.argsComplete || label.endsWith("…") ? label : `${label}…`;
    return new Text(fallback.length > 0 ? `${title}${theme.fg("muted", fallback)}` : title, 0, 0);
  }
  return new Text(`${title}${theme.fg("accent", label)}`, 0, 0);
}

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionContext, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, type Component, type Text } from "@earendil-works/pi-tui";
import { Type, type Static, type TSchema } from "typebox";
import type * as Editing from "./apply-edits.ts";
import { isRecord, MAX_BATCH_FILES, MAX_EDITS_PER_FILE } from "./editing/contracts.ts";
import { resolveInputPath } from "./native-path.ts";
import { bindPatchPaths, readPatch, PATCH_GRAMMAR } from "./patch/parser.ts";
import { editingResultRenderer, updateText } from "./tool-rendering.ts";
import { receiptSchema, toolResult } from "./tool-results.ts";

export { EDITING_TOOL_NAMES } from "./editing/contracts.ts";

// Share one load so concurrent first calls enter the mutation queue in invocation order.
let engine: Promise<typeof Editing> | undefined;
function loadEngine() {
  engine ??= import("./apply-edits.ts");
  return engine;
}

const pathSchema = Type.String({
  minLength: 1,
  description: "Relative to cwd, absolute, or ~/.",
});
const previewSchema = Type.Optional(
  Type.Boolean({ description: "Read-only; no staging or probes." }),
);
export const patchSchema = Type.Object(
  {
    input: Type.String({
      description:
        "Wrap even moves/deletes in one *** Begin Patch … *** End Patch. *** Add File: (+ every line incl blanks, no @@), *** Delete File:, *** Update File: [then *** Move to:]. Source order; @@ or @@ <literal line>, no numbers; space/-/+ context/remove/add; *** End of File pins EOF.",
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
                  description: "Literal, anchor or range start.",
                }),
                newText: Type.String({
                  description: "Include separators; empty deletes.",
                }),
                endText: Type.Optional(
                  Type.String({
                    minLength: 1,
                    description:
                      "Unique inclusive end after oldText, not just `}` (no all/insert).",
                  }),
                ),
                all: Type.Optional(
                  Type.Boolean({
                    description: "All non-overlapping matches.",
                  }),
                ),
                insert: Type.Optional(
                  StringEnum(["before", "after"] as const, {
                    description: "Keep oldText; no added separator.",
                  }),
                ),
              },
              { additionalProperties: false },
            ),
            {
              minItems: 1,
              maxItems: MAX_EDITS_PER_FILE,
              description: "Group all edits per path; each sees prior edits.",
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
            description: "create: absent path; replace: existing file.",
          }),
          preserveFormatting: Type.Optional(
            Type.Boolean({
              description:
                "Keep BOM and dominant line ending on replace (default true); create is exact.",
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
type Details = Editing.ApplyEditsBatchDetails | undefined;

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

const shared: Pick<
  ToolDefinition<TSchema, Details, unknown>,
  "executionMode" | "outputSchema" | "promptGuidelines" | "renderResult"
> = {
  executionMode: "parallel",
  outputSchema: receiptSchema,
  promptGuidelines: [
    "Check file status after errors. Retry failed or unattempted files only, never applied or uncertain.",
    "Nested edits: check receipt.error, not just .catch(). Emit summary and needed fields, not files[].diff; on error include error, modifiedFiles and each file's path and status.",
  ],
  renderResult: editingResultRenderer,
};

export function createEditingTools(
  getCwd?: EditingCwdResolver,
  tracker?: EditingCallTracker,
): EditingTools {
  const admission = createCwdAdmission(getCwd, tracker);
  return [createPatchTool(admission), createReplaceTool(admission), createWriteTool(admission)];
}

// Nested calls can mirror the freeform patch tool. Keep all other fields for Pi's validation.
function normalizePatchArguments(raw: unknown): unknown {
  if (typeof raw === "string") {
    return { input: raw };
  }
  if (!isRecord(raw) || !Object.hasOwn(raw, "patch")) {
    return raw;
  }
  if (Object.hasOwn(raw, "input")) {
    throw new Error("Send only input, not both input and patch");
  }
  const { patch, ...args } = raw;
  return { ...args, input: patch };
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
      "Codex patch; one section per path. Add/move never overwrite. Atomic per file; matching files apply. Give EACH @@ unique remaining source context, never just `}` or `});`. Insert +lines BEFORE the next unique context line. Append: bare @@ then +lines only. Keeps BOM, EOLs and untouched bytes; added indent is literal.",
    promptSnippet: "Patch, create, move or delete files",
    parameters: patchSchema,
    constrainedSampling: { type: "grammar", variants: { openai_lark: PATCH_GRAMMAR } },
    prepareArguments(raw) {
      return admission.prepare(raw, (resolveCwd) => {
        const args = normalizePatchArguments(raw);
        if (!isRecord(args) || typeof args.input !== "string") {
          throw new Error("input must be a patch string");
        }
        optionalType(args, "preview", "boolean");
        const cwd = resolveCwd();
        const input = cwd === undefined ? args.input : bindPatchPaths(args.input, cwd);
        return { ...args, input };
      });
    },
    getLocalEditTargets(params) {
      return {
        paths: readPatch(params.input).paths.map(({ path }) => path),
        preview: params.preview === true,
      };
    },
    async execute(id, params, signal, onUpdate, ctx) {
      const cwd = admission.resolve(id, params, ctx);
      const { applyPatchToFiles } = await loadEngine();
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
          const operations = readPatch(rawArgs.input).operations;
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
      return updateText(
        context.lastComponent,
        theme.fg("toolTitle", theme.bold("apply_patch ")) +
          theme.fg(color, `${previewPrefix}${paths}`),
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
      "Use short unique literals; insert or endText avoids copying blocks, all:true replaces every match. Exact first, then unambiguous whole-line typography, trailing-space or uniform-indent correction. Match failures skip only that file's edits.",
    promptSnippet: "Replace text or ranges and insert at anchors",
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
      const { replaceTextInFiles } = await loadEngine();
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
      "Write UTF-8 files; create makes parents. Existence errors skip that file. Wait before dependent commands.",
    promptSnippet: "Create or replace whole files",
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
      const { writeFiles } = await loadEngine();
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
  context: { readonly argsComplete: boolean; readonly lastComponent: Component | undefined },
): Text {
  const title = theme.fg("toolTitle", theme.bold(`${toolName} `));
  const { label, hasPaths } = structuredCallLabel(args);
  if (!hasPaths) {
    const fallback = context.argsComplete || label.endsWith("…") ? label : `${label}…`;
    return updateText(
      context.lastComponent,
      fallback.length > 0 ? `${title}${theme.fg("muted", fallback)}` : title,
    );
  }
  return updateText(context.lastComponent, `${title}${theme.fg("accent", label)}`);
}

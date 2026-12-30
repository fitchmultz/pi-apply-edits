import { accessSync, constants, statSync } from "node:fs";
import type { ExtensionContext, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Component, Text } from "@earendil-works/pi-tui";
import type { Static, TSchema } from "typebox";
import {
  applyPatchToFiles,
  replaceTextInFiles,
  resolveInputPath,
  writeFiles,
  type ApplyEditsBatchDetails,
} from "./apply-edits.ts";
import { errorMessage, isRecord } from "./editing/contracts.ts";
import {
  patchSchema,
  normalizePatchArguments,
  normalizeStructuredArray,
  preparePatchArguments,
  prepareReplaceTextArguments,
  prepareWriteFilesArguments,
  previewRequested,
  replaceTextSchema,
  writeFilesSchema,
} from "./editing/schemas.ts";
import { bindPatchPaths, readPatch, PATCH_GRAMMAR } from "./patch/parser.ts";
import {
  displayToolPath,
  editingResultRenderer,
  sanitizeTerminalText,
  updateText,
} from "./tool-rendering.ts";
import { receiptSchema, toolResult } from "./tool-results.ts";

export { EDITING_TOOL_NAMES } from "./editing/contracts.ts";

export { patchSchema, replaceTextSchema, writeFilesSchema };
type ReplaceTextParameters = Static<typeof replaceTextSchema>;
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
type EditingTools = [PatchTool, ReplaceTool, WriteTool];
type EditingCwdResolver = (ctx?: ExtensionContext) => string;

export interface EditingCallTracker {
  readonly start: (toolCallId: string, rawArgs: unknown) => void;
  readonly end: (toolCallId: string) => void;
  readonly clear: () => void;
}

const MAX_FALLBACK_ADMISSIONS = 64;

interface FallbackAdmission {
  readonly key: string;
  readonly cwd: string;
  readonly ownerId: string | undefined;
  readonly siblingIds: Set<string>;
}

interface TrackerState {
  pendingIds: WeakMap<object, string[]>;
  readonly pendingRawIds: Map<string, string[]>;
  readonly rawById: Map<string, string>;
  readonly objById: Map<string, WeakRef<object>>;
  readonly callCwds: Map<string, string>;
  readonly fallbackCwds: Map<string, FallbackAdmission[]>;
  readonly fallbackOrder: FallbackAdmission[];
  readonly fallbacksById: Map<string, Set<FallbackAdmission>>;
  readonly fallbackByOwnerId: Map<string, FallbackAdmission>;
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
  const state: TrackerState = {
    pendingIds: new WeakMap(),
    pendingRawIds: new Map(),
    rawById: new Map(),
    objById: new Map(),
    callCwds: new Map(),
    fallbackCwds: new Map(),
    fallbackOrder: [],
    fallbacksById: new Map(),
    fallbackByOwnerId: new Map(),
  };
  const {
    pendingRawIds,
    rawById,
    objById,
    callCwds,
    fallbackCwds,
    fallbackOrder,
    fallbacksById,
    fallbackByOwnerId,
  } = state;
  const tracker: EditingCallTracker = {
    start(toolCallId, rawArgs) {
      tracker.end(toolCallId);
      if (typeof rawArgs === "string") {
        const queue = pendingRawIds.get(rawArgs) ?? [];
        queue.push(toolCallId);
        pendingRawIds.set(rawArgs, queue);
        rawById.set(toolCallId, rawArgs);
      } else if (isRecord(rawArgs)) {
        const queue = state.pendingIds.get(rawArgs) ?? [];
        queue.push(toolCallId);
        state.pendingIds.set(rawArgs, queue);
        objById.set(toolCallId, new WeakRef(rawArgs));
      }
    },
    end(toolCallId) {
      callCwds.delete(toolCallId);
      fallbackByOwnerId.delete(toolCallId);
      releaseFallbackSibling(state, toolCallId);
      const raw = rawById.get(toolCallId);
      if (raw !== undefined) {
        rawById.delete(toolCallId);
        removePendingId(pendingRawIds, raw, toolCallId);
      }
      const obj = objById.get(toolCallId)?.deref();
      objById.delete(toolCallId);
      if (obj !== undefined) {
        removePendingId(state.pendingIds, obj, toolCallId);
      }
    },
    clear() {
      state.pendingIds = new WeakMap();
      pendingRawIds.clear();
      rawById.clear();
      objById.clear();
      callCwds.clear();
      fallbackCwds.clear();
      fallbackOrder.length = 0;
      fallbacksById.clear();
      fallbackByOwnerId.clear();
    },
  };
  trackerStates.set(tracker, state);
  return tracker;
}

function removePendingId<Key>(
  pending: {
    readonly get: (key: Key) => string[] | undefined;
    readonly set: (key: Key, value: string[]) => unknown;
    readonly delete: (key: Key) => boolean;
  },
  key: Key,
  id: string,
): void {
  const remaining = pending.get(key)?.filter((pendingId) => pendingId !== id);
  if (remaining === undefined || remaining.length === 0) {
    pending.delete(key);
  } else {
    pending.set(key, remaining);
  }
}

function shiftPendingId(
  state: TrackerState | undefined,
  raw: unknown,
): { readonly id: string | undefined; readonly siblingIds: readonly string[] | undefined } {
  if (state === undefined || !(typeof raw === "string" || isRecord(raw))) {
    return { id: undefined, siblingIds: undefined };
  }
  const queue = typeof raw === "string" ? state.pendingRawIds.get(raw) : state.pendingIds.get(raw);
  if (queue === undefined) {
    return { id: undefined, siblingIds: undefined };
  }
  const siblingIds = queue.length > 1 ? [...queue] : undefined;
  const id = queue.shift();
  if (id !== undefined) {
    if (typeof raw === "string") {
      state.rawById.delete(id);
    } else {
      state.objById.delete(id);
    }
  }
  if (queue.length === 0) {
    if (typeof raw === "string") {
      state.pendingRawIds.delete(raw);
    } else {
      state.pendingIds.delete(raw);
    }
  }
  return { id, siblingIds };
}

function canonicalizePreparedValue(value: unknown, active: WeakSet<object>): unknown {
  const array = Array.isArray(value);
  if (!array && !isRecord(value)) {
    return value;
  }
  if (active.has(value)) {
    throw new TypeError("Converting circular structure to JSON");
  }
  active.add(value);
  try {
    if (array) {
      return value.map((item) => canonicalizePreparedValue(item, active));
    }
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== null && entry !== undefined) {
        normalized[key] = canonicalizePreparedValue(entry, active);
      }
    }
    return normalized;
  } finally {
    active.delete(value);
  }
}

function serializePrepared(value: object): string | undefined {
  try {
    return JSON.stringify(canonicalizePreparedValue(value, new WeakSet()));
  } catch {
    return undefined;
  }
}

function removeFallbackEntry(state: TrackerState, entry: FallbackAdmission): void {
  const bucket = state.fallbackCwds.get(entry.key);
  if (bucket !== undefined) {
    const index = bucket.indexOf(entry);
    if (index !== -1) {
      bucket.splice(index, 1);
    }
    if (bucket.length === 0) {
      state.fallbackCwds.delete(entry.key);
    }
  }
  const orderIndex = state.fallbackOrder.indexOf(entry);
  if (orderIndex !== -1) {
    state.fallbackOrder.splice(orderIndex, 1);
  }
  if (entry.ownerId !== undefined && state.fallbackByOwnerId.get(entry.ownerId) === entry) {
    state.fallbackByOwnerId.delete(entry.ownerId);
  }
  for (const siblingId of entry.siblingIds) {
    const set = state.fallbacksById.get(siblingId);
    if (set !== undefined) {
      set.delete(entry);
      if (set.size === 0) {
        state.fallbacksById.delete(siblingId);
      }
    }
  }
  entry.siblingIds.clear();
}

function releaseFallbackSibling(state: TrackerState, toolCallId: string): void {
  const entries = state.fallbacksById.get(toolCallId);
  if (entries === undefined) {
    return;
  }
  state.fallbacksById.delete(toolCallId);
  for (const entry of entries) {
    entry.siblingIds.delete(toolCallId);
    if (entry.siblingIds.size === 0) {
      removeFallbackEntry(state, entry);
    }
  }
}

function recordFallbackAdmission(
  state: TrackerState,
  prepared: object,
  cwd: string,
  ownerId: string | undefined,
  siblingIds: readonly string[],
): FallbackAdmission | undefined {
  const key = serializePrepared(prepared);
  if (key === undefined) {
    return undefined;
  }
  const entry: FallbackAdmission = { key, cwd, ownerId, siblingIds: new Set(siblingIds) };
  const bucket = state.fallbackCwds.get(key) ?? [];
  bucket.push(entry);
  state.fallbackCwds.set(key, bucket);
  state.fallbackOrder.push(entry);
  if (ownerId !== undefined) {
    state.fallbackByOwnerId.set(ownerId, entry);
  }
  for (const siblingId of entry.siblingIds) {
    const set = state.fallbacksById.get(siblingId) ?? new Set();
    set.add(entry);
    state.fallbacksById.set(siblingId, set);
  }
  while (state.fallbackOrder.length > MAX_FALLBACK_ADMISSIONS) {
    const evicted = state.fallbackOrder.shift();
    if (evicted !== undefined) {
      removeFallbackEntry(state, evicted);
    }
  }
  return entry;
}

function discardFallbackByOwnerId(state: TrackerState, id: string): void {
  const entry = state.fallbackByOwnerId.get(id);
  if (entry !== undefined) {
    removeFallbackEntry(state, entry);
  }
}

function consumeFallbackAdmission(
  state: TrackerState,
  id: string,
  params: object,
): string | undefined {
  if (state.fallbackCwds.size === 0 || !state.fallbacksById.has(id)) {
    return undefined;
  }
  const key = serializePrepared(params);
  if (key === undefined) {
    return undefined;
  }
  const bucket = state.fallbackCwds.get(key);
  const entry = bucket?.find((candidate) => candidate.siblingIds.has(id));
  if (entry === undefined) {
    return undefined;
  }
  removeFallbackEntry(state, entry);
  return entry.cwd;
}

function createCwdAdmission(
  getCwd: EditingCwdResolver | undefined,
  tracker: EditingCallTracker | undefined,
): CwdAdmission {
  const admittedCwds = new WeakMap<object, string>();
  const fallbackByPrepared = new WeakMap<object, FallbackAdmission>();
  const state = tracker === undefined ? undefined : trackerStates.get(tracker);
  return {
    prepare(raw, build) {
      const { id: toolCallId, siblingIds } = shiftPendingId(state, raw);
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
        if (siblingIds !== undefined && state !== undefined) {
          const entry = recordFallbackAdmission(
            state,
            prepared,
            resolvedCwd,
            toolCallId,
            siblingIds,
          );
          if (entry !== undefined) {
            fallbackByPrepared.set(prepared, entry);
          }
        }
      }
      return prepared;
    },
    resolve(id, params, ctx) {
      const tracked = state?.callCwds.get(id);
      if (tracked !== undefined) {
        state?.callCwds.delete(id);
        if (state !== undefined) {
          discardFallbackByOwnerId(state, id);
        }
        return tracked;
      }
      const admitted = admittedCwds.get(params);
      if (admitted !== undefined) {
        const entry = fallbackByPrepared.get(params);
        if (entry !== undefined && state !== undefined) {
          fallbackByPrepared.delete(params);
          removeFallbackEntry(state, entry);
        }
        return admitted;
      }
      if (state !== undefined) {
        const fallback = consumeFallbackAdmission(state, id, params);
        if (fallback !== undefined) {
          return fallback;
        }
      }
      return getCwd?.(ctx) ?? ctx.cwd;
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

function validateExecutionDirectory(cwd: string): string {
  try {
    if (!statSync(cwd).isDirectory()) {
      throw new Error("not a directory");
    }
    accessSync(cwd, constants.X_OK);
  } catch (cause) {
    throw new Error(`Working directory unavailable: ${cwd}`, { cause });
  }
  return cwd;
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
      "Codex patch; one section per path. Add/move never overwrite. Atomic per file; matching files apply. Give EACH @@ unique remaining source context, never just `}` or `});`. Insert +lines BEFORE the next unique context line. Append: bare @@ then +lines only. Keeps BOM, EOLs and untouched bytes; added indent is literal. Raw patch text always applies immediately without preview.",
    promptSnippet: "Patch, create, move or delete files",
    parameters: patchSchema,
    constrainedSampling: { type: "grammar", variants: { openai_lark: PATCH_GRAMMAR } },
    prepareArguments(raw) {
      return admission.prepare(raw, (resolveCwd) => {
        const args = preparePatchArguments(raw);
        const cwd = resolveCwd();
        // Pi drops optional nulls during validation, after this hook returns.
        const fields: Record<string, unknown> = args;
        const prepared = { ...fields, input: args.input };
        if (cwd === undefined) {
          return prepared;
        }
        try {
          readPatch(args.input);
        } catch {
          // Execute reports parser errors in a structured receipt. Binding errors still fail here.
          return prepared;
        }
        prepared.input = bindPatchPaths(args.input, cwd, resolveInputPath);
        return prepared;
      });
    },
    getLocalEditTargets(params) {
      const preview = params.preview === true;
      try {
        return { paths: readPatch(params.input).paths.map(({ path }) => path), preview };
      } catch {
        // A malformed patch has no targets and must reach execute for its error receipt.
        return { paths: [], preview };
      }
    },
    async execute(id, params, signal, onUpdate, ctx) {
      const cwd = validateExecutionDirectory(admission.resolve(id, params, ctx));
      return toolResult(
        await applyPatchToFiles(params.input, cwd, params.preview === true, signal, (summary) => {
          onUpdate?.({ content: [{ type: "text", text: summary }], details: undefined });
        }),
      );
    },
    renderCall(args, theme, context) {
      let paths = "patch";
      let parsed = false;
      let rawArgs: unknown = args;
      try {
        rawArgs = normalizePatchArguments(args);
        if (isRecord(rawArgs) && typeof rawArgs["input"] === "string") {
          const operations = readPatch(rawArgs["input"]).operations;
          if (operations.length > 0) {
            const shown = operations.slice(0, 3).map((operation) => {
              const source = sanitizeTerminalText(displayToolPath(operation.path, context.cwd));
              if (operation.kind === "update" && operation.moveTo !== undefined) {
                const destination = sanitizeTerminalText(
                  displayToolPath(operation.moveTo, context.cwd),
                );
                return `${source} → ${destination}`;
              }
              return source;
            });
            const overflow = operations.length > 3 ? `, … ${operations.length - 3} more` : "";
            paths = `${shown.join(", ")}${overflow}`;
            parsed = true;
          }
        }
      } catch {
        // Streaming input can be incomplete.
      }
      const previewPrefix =
        isRecord(rawArgs) && previewRequested(rawArgs["preview"]) ? "preview; " : "";
      const color = parsed ? "accent" : "muted";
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
        return bindFilePaths(prepareReplaceTextArguments(raw), resolveCwd());
      });
    },
    async execute(id, params, signal, onUpdate, ctx) {
      const cwd = validateExecutionDirectory(admission.resolve(id, params, ctx));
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
        return bindFilePaths(prepareWriteFilesArguments(raw), resolveCwd());
      });
    },
    async execute(id, params, signal, onUpdate, ctx) {
      const cwd = validateExecutionDirectory(admission.resolve(id, params, ctx));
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

function bindFilePaths<File extends { path: string }>(
  input: Record<string, unknown> & { files: File[] },
  cwd: string | undefined,
) {
  return {
    ...input,
    files:
      cwd === undefined
        ? input.files
        : input.files.map((file, index) => {
            let path: string;
            try {
              path = resolveInputPath(file.path, cwd);
            } catch (error) {
              throw new Error(`files[${index}]: ${errorMessage(error)}`, { cause: error });
            }
            return { ...file, path };
          }),
  };
}

/**
 * Pi draws the header from the arguments as the model sent them, including a call that
 * `prepareArguments` then refuses: `files` can be missing, incomplete, or the array as a JSON string.
 */
function structuredCallLabel(
  args: unknown,
  cwd: string,
  argsComplete: boolean,
): {
  readonly label: string;
  readonly hasPaths: boolean;
} {
  if (!isRecord(args)) {
    return { label: argsComplete ? "" : "…", hasPaths: false };
  }
  const files = normalizeStructuredArray(args["files"], isRecord) ?? [];
  const preview = previewRequested(args["preview"]);
  if (files.length === 0) {
    if (argsComplete) {
      return { label: preview ? "preview" : "", hasPaths: false };
    }
    return { label: preview ? "preview; …" : "…", hasPaths: false };
  }
  let hasPaths = false;
  const paths = files
    .slice(0, 3)
    .map((file) => {
      if (isRecord(file) && typeof file["path"] === "string" && file["path"].length > 0) {
        hasPaths = true;
        return sanitizeTerminalText(displayToolPath(file["path"], cwd));
      }
      return "…";
    })
    .join(", ");
  const overflow = files.length > 3 ? `, … ${files.length - 3} more` : "";
  const previewPrefix = preview ? "preview; " : "";
  return { label: `${previewPrefix}${paths}${overflow}`, hasPaths };
}

function renderStructuredCall(
  toolName: string,
  args: unknown,
  theme: Theme,
  context: {
    readonly argsComplete: boolean;
    readonly lastComponent: Component | undefined;
    readonly cwd: string;
  },
): Text {
  const { label, hasPaths } = structuredCallLabel(args, context.cwd, context.argsComplete);
  if (label.length === 0) {
    return updateText(context.lastComponent, theme.fg("toolTitle", theme.bold(toolName)));
  }
  const title = theme.fg("toolTitle", theme.bold(`${toolName} `));
  const color = hasPaths ? "accent" : "muted";
  return updateText(context.lastComponent, `${title}${theme.fg(color, label)}`);
}

import { EDITING_TOOL_NAMES, isRecord, type EditingExecution } from "../editing/contracts.ts";
import { failedExecution } from "../editing/receipts.ts";
import {
  editingGuideline,
  formatEditingReceipt,
  normalizePatchArguments,
  type EditingDiagnostic,
  type StructuredBatchDetails,
  type StructuredReceipt,
} from "../editing/schemas.ts";
import { PATCH_GRAMMAR } from "../patch/parser.ts";
import {
  applyPatchInEnv,
  executeRawReplaceTextInEnv,
  executeRawWriteFilesInEnv,
} from "./apply-edits.ts";
import type { EnvContext, EnvExecutionEnv, HostFileMutationQueues } from "./types.ts";

export type EditingToolName = (typeof EDITING_TOOL_NAMES)[number];

export const EDITING_TOOL_DESCRIPTIONS: Readonly<Record<EditingToolName, string>> = {
  apply_patch:
    "Codex patch; one section per path. Add/move never overwrite. Commits per file; matching files apply. Give EACH @@ unique remaining source context, never just `}` or `});`. Insert +lines BEFORE the next unique context line. Append: bare @@ then +lines only. Keeps BOM, EOLs and untouched bytes; added indent is literal. Raw patch text applies immediately without preview.",
  replace_text:
    "Use short unique literals; insert or endText avoids copying blocks, all:true replaces every match. Exact first, then unambiguous whole-line typography, trailing-space or uniform-indent correction. Match failures skip only that file's edits.",
  write_files:
    "Write UTF-8 files; create makes parents. Existence errors skip that file. Wait before dependent commands.",
};

export const APPLY_PATCH_CONSTRAINED_SAMPLING = {
  type: "grammar",
  variants: { openai_lark: PATCH_GRAMMAR },
} as const;

export const JSON_SCHEMA_CONSTRAINED_SAMPLING = {
  type: "json_schema",
  strict: "prefer",
} as const;

function isHostFileMutationQueues(value: unknown): value is HostFileMutationQueues {
  return typeof value === "function";
}

export function getHostFileMutationQueues(
  moduleExports: Readonly<Record<string, unknown>>,
): HostFileMutationQueues | undefined {
  const queue = moduleExports["withFileMutationQueues"];
  return isHostFileMutationQueues(queue) ? queue : undefined;
}

interface EnvToolExecutionApi<TEnv extends EnvExecutionEnv = EnvExecutionEnv> {
  readonly env?: TEnv | undefined;
  readonly hostFileMutationQueues?: HostFileMutationQueues<TEnv> | undefined;
  readonly output?: ((text: string) => void) | undefined;
}

interface EnvToolExecutionOutput {
  readonly output: Array<{ readonly type: "text"; readonly text: string }>;
  readonly details: StructuredBatchDetails;
  readonly structuredOutput: StructuredReceipt;
  readonly diagnostics?: EditingDiagnostic[];
  readonly isError: boolean;
}

function formatExecution(execution: EditingExecution): EnvToolExecutionOutput {
  const formatted = formatEditingReceipt(execution);
  const output: Array<{ readonly type: "text"; readonly text: string }> = [
    { type: "text", text: formatted.text },
  ];
  if (formatted.previewDiff !== undefined) {
    output.push({ type: "text", text: formatted.previewDiff });
  }
  return {
    output,
    details: formatted.details,
    structuredOutput: formatted.structuredReceipt,
    ...(formatted.diagnostics.length === 0 ? {} : { diagnostics: formatted.diagnostics }),
    isError: formatted.isError,
  };
}

/** Project a tool-runner outcome into the tool-result fields Durable and Roam hosts return. */
export function projectEnvToolExecution(result: EnvToolExecutionOutput): EnvToolExecutionOutput {
  return {
    output: result.output,
    details: result.details,
    structuredOutput: result.structuredOutput,
    isError: result.isError,
    ...(result.diagnostics === undefined ? {} : { diagnostics: result.diagnostics }),
  };
}

/** Return whether the last extension registering `name` matches the caller's own tool. */
export function ownsToolInExtensions<TTool extends { readonly name: string }>(
  extensions: readonly { readonly tools?: readonly TTool[] | undefined }[],
  name: string,
  isOwn: (provider: TTool) => boolean,
): boolean {
  let lastProvider: TTool | undefined;
  for (const extension of extensions) {
    for (const tool of extension.tools ?? []) {
      if (tool.name === name) {
        lastProvider = tool;
      }
    }
  }
  return lastProvider !== undefined && isOwn(lastProvider);
}

export async function runEnvToolExecution<TEnv extends EnvExecutionEnv>(
  toolName: EditingToolName,
  args: unknown,
  api: EnvToolExecutionApi<TEnv>,
  context?: EnvContext,
): Promise<EnvToolExecutionOutput> {
  if (api.env === undefined) {
    throw new Error("No execution environment is configured");
  }
  const env = api.env;
  const options = {
    context,
    hostFileMutationQueues: api.hostFileMutationQueues,
    onProgress: api.output === undefined ? undefined : (summary: string) => api.output?.(summary),
  };
  let execution: EditingExecution;
  switch (toolName) {
    case "apply_patch": {
      const rawPreview = isRecord(args) && args.preview === true;
      try {
        const normalized = normalizePatchArguments(args);
        const preview = isRecord(normalized) && normalized.preview === true;
        if (!isRecord(normalized) || typeof normalized.input !== "string") {
          execution = failedExecution(new Error("input must be a patch string"), preview);
          break;
        }
        execution = await applyPatchInEnv(env, normalized.input, preview, options);
      } catch (error) {
        execution = failedExecution(error, rawPreview);
      }
      break;
    }
    case "replace_text":
      execution = await executeRawReplaceTextInEnv(env, args, options);
      break;
    case "write_files":
      execution = await executeRawWriteFilesInEnv(env, args, options);
      break;
  }
  return formatExecution(execution);
}

/**
 * Render the shared, cache-stable editing guidance section for Durable and Roam hosts.
 * Returns `undefined` when none of this extension's editing tools are currently offered.
 */
export function renderEditingPromptSection(
  tools: readonly string[],
  modelId: string,
  ownsTool: (name: string) => boolean,
): string | undefined {
  const writers = EDITING_TOOL_NAMES.filter((name) => tools.includes(name) && ownsTool(name));
  if (writers.length === 0) {
    return undefined;
  }
  return [
    editingGuideline(writers, modelId, tools.includes("grep")),
    "Check file status after errors. Retry failed or unattempted files only, never applied or uncertain.",
    "Nested edits: check receipt.error, not just .catch(). Emit summary and needed fields, not files[].diff; on error include error, modifiedFiles and each file's path and status.",
  ].join("\n");
}

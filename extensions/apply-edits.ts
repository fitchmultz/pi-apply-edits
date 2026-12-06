import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  SourceInfo,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { onUnsupportedFilesystem, supportsExistingFileReplacement } from "../src/file-system.ts";
import { isRecord } from "../src/editing/contracts.ts";
import {
  createEditingCallTracker,
  createEditingTools,
  DEFAULT_EDITING_GUIDELINE,
  type EditingCallTracker,
} from "../src/tools.ts";

export default function editingExtension(pi: ExtensionAPI): void {
  let nativeContext: ExtensionContext | undefined;
  const tracker = createEditingCallTracker();
  pi.registerFlag("apply-edits-with-builtins", {
    type: "boolean",
    default: false,
    description: "Keep Pi's built-in edit and write tools active alongside the editing tools",
  });
  const tools = createEditingTools((ctx) => {
    const current = ctx ?? nativeContext;
    if (current === undefined) {
      throw new Error(
        "Editing session context is not initialized. Start a session or prompt first.",
      );
    }
    return resolveExecutionCwd(pi, current);
  }, tracker);
  const [apply, replace, write] = tools;
  pi.registerTool(apply);
  pi.registerTool(replace);
  pi.registerTool(write);
  const ownsTool = (name: string) =>
    tools.some(
      (tool) =>
        tool.name === name &&
        pi.getAllTools().find((registered) => registered.name === name)?.parameters ===
          tool.parameters,
    );
  registerCallTracking(pi, ownsTool, tracker);

  const replaceBuiltins = builtinWriterReplacement(pi, ownsTool);
  const start = async (ctx: ExtensionContext) => {
    nativeContext = ctx;
    await replaceBuiltins();
  };
  pi.on("session_start", async (_event, ctx) => {
    await start(ctx);
  });
  pi.on("before_agent_start", async (event, ctx) => {
    // Bare SDK prompts do not emit session_start.
    if (nativeContext === undefined) {
      await start(ctx);
    } else {
      nativeContext = ctx;
    }
    const { selectedTools, toolGuidelines } = event.systemPromptOptions;
    if (
      /^(?:.*\/)?gemini(?:-live)?-4(?:$|[.-])/i.test(ctx.model?.id ?? "") &&
      selectedTools.includes("replace_text") &&
      selectedTools.includes("apply_patch")
    ) {
      const writeClause = selectedTools.includes("write_files")
        ? " and write_files for new or complete files"
        : "";
      const geminiGuideline = `Prefer replace_text for targeted edits in existing files${writeClause}. Use apply_patch for deletes, moves, or multi-file diffs when appropriate. Preview only when needed.`;
      toolGuidelines.apply_patch = (toolGuidelines.apply_patch ?? []).map((guideline) =>
        guideline === DEFAULT_EDITING_GUIDELINE ? geminiGuideline : guideline,
      );
    }
  });
  pi.on("session_before_compact", (event) => {
    for (const message of [
      ...event.preparation.messagesToSummarize,
      ...event.preparation.turnPrefixMessages,
    ]) {
      if (message.role !== "toolResult" || !tools.some((tool) => tool.name === message.toolName)) {
        continue;
      }
      const details = message.details;
      if (!isRecord(details) || details.preview === true || !Array.isArray(details.modifiedFiles)) {
        continue;
      }
      // Partial-error receipts still contain completed mutations.
      for (const path of details.modifiedFiles) {
        if (typeof path === "string" && isAbsolute(path)) {
          event.preparation.fileOps.edited.add(path);
        }
      }
    }
  });
}

function registerCallTracking(
  pi: ExtensionAPI,
  ownsTool: (name: string) => boolean,
  tracker: EditingCallTracker,
): void {
  pi.on("tool_execution_start", (event) => {
    if (ownsTool(event.toolName)) {
      tracker.start(event.toolCallId, event.args);
    }
  });
  pi.on("tool_execution_end", (event) => {
    tracker.end(event.toolCallId);
  });
  pi.on("session_shutdown", () => {
    tracker.clear();
  });
}

/**
 * Replace Pi's built-in writers while the editing tools are active. They return when a filesystem
 * cannot support verified publication, because they write files in place.
 */
type WriterSuppression =
  | { readonly kind: "none" }
  | { readonly kind: "suppressed"; readonly names: readonly string[] };

function builtinWriterReplacement(
  pi: ExtensionAPI,
  ownsTool: (name: string) => boolean,
): () => Promise<void> {
  let suppression: WriterSuppression = { kind: "none" };
  let stopWatching: (() => void) | undefined;
  const restore = () => {
    if (suppression.kind === "none") {
      return;
    }
    const { names } = suppression;
    const active = pi.getActiveTools();
    const eligible = new Set(
      pi
        .getAllTools()
        .filter(isReplaceableWriter)
        .map((tool) => tool.name),
    );
    const restored = names.filter((name) => !active.includes(name) && eligible.has(name));
    if (restored.length > 0) {
      pi.setActiveTools([...active, ...restored]);
    }
    // Forget the names only after the restore is published; a rejected restore stays retryable.
    suppression = { kind: "none" };
  };
  pi.on("session_shutdown", () => {
    stopWatching?.();
    stopWatching = undefined;
    suppression = { kind: "none" };
  });
  return async () => {
    stopWatching ??= onUnsupportedFilesystem(restore);
    const active = pi.getActiveTools();
    if (!active.some((name) => ownsTool(name)) || keepBuiltins(pi)) {
      return;
    }
    if (!(await supportsExistingFileReplacement())) {
      return;
    }
    const replaceable = new Set(
      pi
        .getAllTools()
        .filter(isReplaceableWriter)
        .map((tool) => tool.name),
    );
    const names = active.filter((name) => replaceable.has(name));
    if (names.length === 0) {
      return;
    }
    pi.setActiveTools(active.filter((name) => !replaceable.has(name)));
    const retained = suppression.kind === "suppressed" ? suppression.names : [];
    suppression = { kind: "suppressed", names: [...new Set([...retained, ...names])] };
  };
}

function isReplaceableWriter(tool: Readonly<ToolInfo>): boolean {
  return (
    (tool.name === "edit" || tool.name === "write") &&
    (tool.sourceInfo.source === "builtin" || isDirectoryOwner(tool.sourceInfo))
  );
}

function resolveExecutionCwd(pi: ExtensionAPI, ctx: ExtensionContext): string {
  const request: { sessionManager: ExtensionContext["sessionManager"]; result?: unknown } = {
    sessionManager: ctx.sessionManager,
  };
  pi.events.emit("pi-change-working-dir:resolve-execution-cwd", request);
  const result = request.result;
  if (result !== undefined) {
    return directoryReply(result);
  }
  if (
    pi
      .getAllTools()
      .some((tool) => tool.name === "change_dir" && isDirectoryOwner(tool.sourceInfo)) ||
    pi
      .getCommands()
      .some(
        (command) => /^cwd(?::\d+)?$/.test(command.name) && isDirectoryOwner(command.sourceInfo),
      )
  ) {
    throw new Error(
      "Update pi-change-working-dir and restart Pi before using editing tools; the loaded owner cannot resolve its execution directory.",
    );
  }
  return ctx.cwd;
}

function directoryReply(result: unknown): string {
  const invalid =
    "pi-change-working-dir returned an invalid execution directory. Update the extension and restart Pi.";
  if (!isRecord(result)) {
    throw new Error(invalid);
  }
  if (result.error !== undefined) {
    throw new Error(
      typeof result.error === "string" && result.error.length > 0 ? result.error : invalid,
    );
  }
  if (typeof result.cwd !== "string" || !isAbsolute(result.cwd) || result.cwd.includes("\0")) {
    throw new Error(invalid);
  }
  return result.cwd;
}

const DIRECTORY_OWNER_PACKAGE_NAMES = new Set([
  "pi-change-working-dir",
  "@fitchmultz/pi-change-working-dir",
]);

function isDirectoryOwner(source: Readonly<SourceInfo>): boolean {
  if (
    /^(?:npm:(?:@fitchmultz\/)?pi-change-working-dir|git:github\.com\/fitchmultz\/pi-change-working-dir(?:\.git)?)(?:@.+)?$/.test(
      source.source,
    )
  ) {
    return true;
  }
  const directories = [source.baseDir, isAbsolute(source.path) ? dirname(source.path) : undefined];
  return directories.some((directory) => {
    if (directory === undefined || !isAbsolute(directory)) {
      return false;
    }
    try {
      const manifest: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
      return (
        isRecord(manifest) &&
        typeof manifest.name === "string" &&
        DIRECTORY_OWNER_PACKAGE_NAMES.has(manifest.name)
      );
    } catch {
      return false;
    }
  });
}

function keepBuiltins(pi: ExtensionAPI): boolean {
  return (
    pi.getFlag("apply-edits-with-builtins") === true ||
    new Set(["1", "true", "yes", "on"]).has(
      (process.env.PI_APPLY_EDITS_KEEP_BUILTINS ?? "").trim().toLowerCase(),
    )
  );
}

import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import * as host from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  SourceInfo,
  ToolDefinition,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import {
  maySupportExistingFileReplacement,
  runWithUnsupportedFilesystemHandler,
} from "../src/fs/support.ts";
import { isRecord } from "../src/editing/contracts.ts";
import { installDefaultMutationQueueAdapter } from "../src/editing/queue.ts";
import { editingGuideline } from "../src/editing/schemas.ts";
import {
  createEditingCallTracker,
  createEditingTools,
  EDITING_TOOL_NAMES,
  type EditingCallTracker,
} from "../src/tools.ts";

export default function editingExtension(pi: ExtensionAPI): void {
  installDefaultMutationQueueAdapter(host);
  let nativeContext: ExtensionContext | undefined;
  let writerReplacement: ReturnType<typeof builtinWriterReplacement> | undefined;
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
  function register<T extends TSchema, D, S>(tool: ToolDefinition<T, D, S>): void {
    pi.registerTool({
      ...tool,
      execute(...args) {
        const session = writerReplacement;
        return runWithUnsupportedFilesystemHandler(
          () => {
            if (session === writerReplacement) {
              session?.restore();
            }
          },
          () => tool.execute(...args),
        );
      },
    });
  }
  const [apply, replace, write] = tools;
  register(apply);
  register(replace);
  register(write);
  const ownsTool = (name: string, catalog?: readonly ToolInfo[]) =>
    tools.some(
      (tool) =>
        tool.name === name &&
        (catalog ?? pi.getAllTools()).find((registered) => registered.name === name)?.parameters ===
          tool.parameters,
    );
  registerCallTracking(pi, ownsTool, tracker);

  let allowPersistedAdoption = true;
  const start = (ctx: ExtensionContext, adoptPersisted: boolean) => {
    nativeContext = ctx;
    if (writerReplacement === undefined) {
      writerReplacement = builtinWriterReplacement(
        pi,
        ownsTool,
        adoptPersisted ? persistedSuppressedWriters(pi, ctx) : [],
      );
      allowPersistedAdoption = false;
    }
    writerReplacement.suppress();
  };
  pi.on("session_start", (_event, ctx) => {
    start(ctx, true);
  });
  pi.on("session_shutdown", (event) => {
    if (event.reason === "reload") {
      writerReplacement?.restore(false);
    }
    writerReplacement = undefined;
    allowPersistedAdoption = false;
  });
  pi.on("before_agent_start", (event, ctx) => {
    // Bare SDK prompts omit session_start, and later tool changes can re-activate built-in writers.
    // Editing the prompt's selectedTools would override even a later peer's setActiveTools.
    start(ctx, allowPersistedAdoption);
    const active = pi.getActiveTools();
    const { hiddenTools, toolGuidelines } = event.systemPromptOptions;
    const visible = (name: string) => active.includes(name) && !hiddenTools.includes(name);
    const catalog = pi.getAllTools();
    const writers = EDITING_TOOL_NAMES.filter((name) => visible(name) && ownsTool(name, catalog));
    const [first] = writers;
    if (first !== undefined) {
      toolGuidelines[first] = [
        editingGuideline(writers, ctx.model?.id ?? "", visible("grep")),
        ...(toolGuidelines[first] ?? []),
      ];
    }
  });
  pi.on("tool_call", (event) => {
    const isWriter = event.toolName === "edit" || event.toolName === "write";
    const catalog =
      isWriter &&
      maySupportExistingFileReplacement() &&
      !keepBuiltins(pi) &&
      writerReplacement?.isRestored() !== true
        ? pi.getAllTools()
        : undefined;
    const block =
      catalog !== undefined &&
      pi.getActiveTools().some((name) => ownsTool(name, catalog)) &&
      replaceableWriterNames(catalog).has(event.toolName);
    return block
      ? {
          block: true,
          reason: `Use the active Apply Edits tools instead of Pi's built-in ${event.toolName}.`,
        }
      : undefined;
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
  | { readonly kind: "suppressed"; readonly names: readonly string[] }
  | { readonly kind: "restored" };

const SUPPRESSED_WRITERS_ENTRY = "apply-edits-suppressed-writers";

interface EntryRecorder {
  readonly appendEntry?: (customType: string, data?: unknown) => void;
}

function recordSuppressedWriters(pi: EntryRecorder, names: readonly string[]): boolean {
  try {
    if (pi.appendEntry !== undefined) {
      pi.appendEntry(SUPPRESSED_WRITERS_ENTRY, { names });
      return true;
    }
  } catch {
    // Older hosts or unbound sessions cannot persist entries; suppression still works in memory.
  }
  return false;
}

function sameNames(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

interface BranchReader {
  readonly getBranch?: (
    fromId?: string,
    options?: { readonly images: "defer" },
  ) => readonly SessionEntry[];
}

function readSuppressedWritersEntry(ctx: ExtensionContext): readonly string[] {
  const manager: BranchReader = ctx.sessionManager;
  // Defer disk-backed image materialization on Fitch Pi; 1-arg hosts ignore the options argument.
  const entries = manager.getBranch?.(undefined, { images: "defer" }) ?? [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.type !== "custom" || entry.customType !== SUPPRESSED_WRITERS_ENTRY) {
      continue;
    }
    const data: unknown = entry.data;
    if (!isRecord(data) || !Array.isArray(data.names)) {
      return [];
    }
    return data.names.filter((name: unknown): name is string => typeof name === "string");
  }
  return [];
}

function persistedSuppressedWriters(pi: ExtensionAPI, ctx: ExtensionContext): readonly string[] {
  const names = readSuppressedWritersEntry(ctx);
  if (names.length === 0) {
    return [];
  }
  const replaceable = replaceableWriterNames(pi.getAllTools());
  return names.filter((name) => replaceable.has(name));
}

function builtinWriterReplacement(
  pi: ExtensionAPI,
  ownsTool: (name: string, catalog: readonly ToolInfo[]) => boolean,
  initialNames: readonly string[] = [],
) {
  let suppression: WriterSuppression =
    initialNames.length === 0 ? { kind: "none" } : { kind: "suppressed", names: [...initialNames] };
  let persistedNames = [...initialNames];
  const persist = (names: readonly string[]): void => {
    if (!sameNames(names, persistedNames) && recordSuppressedWriters(pi, names)) {
      persistedNames = [...names];
    }
  };
  const restore = (persistClear = true) => {
    if (suppression.kind === "suppressed") {
      const { names } = suppression;
      const active = pi.getActiveTools();
      const catalog = pi.getAllTools();
      if (!persistClear && !active.some((name) => ownsTool(name, catalog))) {
        suppression = { kind: "restored" };
        return;
      }
      const eligible = replaceableWriterNames(catalog);
      const restored = names.filter((name) => !active.includes(name) && eligible.has(name));
      if (restored.length > 0) {
        pi.setActiveTools([...active, ...restored]);
      }
    }
    // Remember the refusal even when no built-ins needed restoring; a rejected restore stays retryable.
    suppression = { kind: "restored" };
    if (persistClear) {
      persist([]);
    }
  };
  const suppress = () => {
    if (suppression.kind === "restored") {
      return;
    }
    const active = pi.getActiveTools();
    const catalog = pi.getAllTools();
    const replaceable = replaceableWriterNames(catalog);
    const editing = active.some((name) => ownsTool(name, catalog));
    const previous = suppression.kind === "suppressed" ? suppression.names : [];
    // A late registration inherits the inactive slot of the writer we suppressed.
    // Forget that slot even if a peer has since switched to a read-only selection.
    const custom = previous.filter(
      (name) =>
        editing &&
        !replaceable.has(name) &&
        !active.includes(name) &&
        catalog.some((tool) => tool.name === name && isDeclarableExposure(tool)),
    );
    const suppressBuiltins = editing && !keepBuiltins(pi) && maySupportExistingFileReplacement();
    if (editing && !suppressBuiltins && previous.length > 0) {
      const restored = previous.filter((name) => replaceable.has(name) && !active.includes(name));
      if (restored.length > 0 || custom.length > 0) {
        pi.setActiveTools([...active, ...restored, ...custom]);
      }
      suppression = { kind: "none" };
      persist([]);
      return;
    }
    const removed = suppressBuiltins ? active.filter((name) => replaceable.has(name)) : [];
    if (removed.length > 0 || custom.length > 0) {
      pi.setActiveTools([...active.filter((name) => !removed.includes(name)), ...custom]);
    }
    const names = [...replaceable].filter(
      (name) => previous.includes(name) || removed.includes(name),
    );
    suppression = names.length === 0 ? { kind: "none" } : { kind: "suppressed", names };
    persist(names);
  };
  return { suppress, restore, isRestored: () => suppression.kind === "restored" };
}

function isDeclarableExposure(tool: Readonly<ToolInfo>): boolean {
  const exposure: unknown = tool.exposure;
  return exposure === undefined || exposure === "direct" || exposure === "model-only";
}

function replaceableWriterNames(catalog: readonly ToolInfo[]): ReadonlySet<string> {
  return new Set(catalog.filter(isReplaceableWriter).map((tool) => tool.name));
}

function isReplaceableWriter(tool: Readonly<ToolInfo>): boolean {
  return (
    (tool.name === "edit" || tool.name === "write") &&
    (tool.sourceInfo.source === "builtin" || isDirectoryOwner(tool.sourceInfo))
  );
}

function resolveExecutionCwd(pi: ExtensionAPI, ctx: ExtensionContext): string {
  const request: {
    cwd: string;
    sessionManager: ExtensionContext["sessionManager"];
    result?: unknown;
  } = {
    cwd: ctx.cwd,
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

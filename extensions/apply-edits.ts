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
  let sessionShutdown = false;
  let writerReplacement: ReturnType<typeof builtinWriterReplacement> | undefined;
  const tracker = createEditingCallTracker();
  pi.registerFlag("apply-edits-with-builtins", {
    type: "boolean",
    default: false,
    description: "Keep Pi's built-in edit and write tools active alongside the editing tools",
  });
  const isDirectoryOwner = createDirectoryOwnerChecker();
  const replaceableWriters = (catalog: readonly ToolInfo[]) =>
    replaceableWriterNames(catalog, isDirectoryOwner);
  const tools = createEditingTools((ctx) => {
    const current = ctx ?? nativeContext;
    if (current === undefined) {
      throw new Error(
        sessionShutdown
          ? "Editing session context is stale after session shutdown. Start a session or prompt first."
          : "Editing session context is not initialized. Start a session or prompt first.",
      );
    }
    return resolveExecutionCwd(pi, current, isDirectoryOwner);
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
    sessionShutdown = false;
    if (writerReplacement === undefined) {
      writerReplacement = builtinWriterReplacement(
        pi,
        ownsTool,
        replaceableWriters,
        adoptPersisted
          ? persistedSuppressedWriters(pi, ctx, replaceableWriters)
          : { names: [], restorePending: false },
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
    nativeContext = undefined;
    sessionShutdown = true;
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
    const grepVisible =
      visible("grep") ||
      (visible("codemode") &&
        !hiddenTools.includes("grep") &&
        catalog.some((tool) => tool.name === "grep" && isCodemodeCallable(tool)));
    const [first] = writers;
    if (first !== undefined) {
      toolGuidelines[first] = [
        editingGuideline(writers, ctx.model?.id ?? "", grepVisible),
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
      replaceableWriters(catalog).has(event.toolName);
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
      if (
        !isRecord(details) ||
        details["preview"] === true ||
        !Array.isArray(details["modifiedFiles"])
      ) {
        continue;
      }
      // Partial-error receipts still contain completed mutations.
      for (const path of details["modifiedFiles"]) {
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
  | { readonly kind: "restored"; readonly deferredNames: readonly string[] };

const SUPPRESSED_WRITERS_ENTRY = "apply-edits-suppressed-writers";

interface EntryRecorder {
  readonly appendEntry?: (customType: string, data?: unknown) => void;
}

interface PersistedWriterState {
  readonly names: readonly string[];
  readonly restorePending: boolean;
}

function recordSuppressedWriters(
  pi: EntryRecorder,
  names: readonly string[],
  restorePending = false,
): boolean {
  try {
    if (pi.appendEntry !== undefined) {
      pi.appendEntry(
        SUPPRESSED_WRITERS_ENTRY,
        restorePending ? { names, restorePending: true } : { names },
      );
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

function readSuppressedWritersEntry(ctx: ExtensionContext): PersistedWriterState {
  const manager: BranchReader = ctx.sessionManager;
  // Defer disk-backed image materialization on Fitch Pi; 1-arg hosts ignore the options argument.
  const entries = manager.getBranch?.(undefined, { images: "defer" }) ?? [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.type !== "custom" || entry.customType !== SUPPRESSED_WRITERS_ENTRY) {
      continue;
    }
    const data: unknown = entry.data;
    if (!isRecord(data) || !Array.isArray(data["names"])) {
      return { names: [], restorePending: false };
    }
    return {
      names: data["names"].filter((name: unknown): name is string => typeof name === "string"),
      restorePending: data["restorePending"] === true,
    };
  }
  return { names: [], restorePending: false };
}

function inheritedCustomWriters(
  names: readonly string[],
  active: readonly string[],
  catalog: readonly ToolInfo[],
  replaceable: ReadonlySet<string>,
): string[] {
  return names.filter(
    (name) =>
      !replaceable.has(name) &&
      !active.includes(name) &&
      catalog.some((tool) => tool.name === name && isDeclarableExposure(tool)),
  );
}

function persistedSuppressedWriters(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  replaceableWriters: (catalog: readonly ToolInfo[]) => ReadonlySet<string>,
): PersistedWriterState {
  const entry = readSuppressedWritersEntry(ctx);
  if (entry.names.length === 0) {
    return { names: [], restorePending: false };
  }
  const replaceable = replaceableWriters(pi.getAllTools());
  const names = entry.names.filter((name) => replaceable.has(name));
  return { names, restorePending: entry.restorePending && names.length > 0 };
}

function builtinWriterReplacement(
  pi: ExtensionAPI,
  ownsTool: (name: string, catalog: readonly ToolInfo[]) => boolean,
  replaceableWriters: (catalog: readonly ToolInfo[]) => ReadonlySet<string>,
  initial: PersistedWriterState = { names: [], restorePending: false },
) {
  let suppression: WriterSuppression;
  if (initial.names.length === 0) {
    suppression = { kind: "none" };
  } else if (initial.restorePending) {
    suppression = { kind: "restored", deferredNames: [...initial.names] };
  } else {
    suppression = { kind: "suppressed", names: [...initial.names] };
  }
  let persistedNames = [...initial.names];
  let persistedRestorePending = initial.restorePending;
  let pendingPersistClear = false;
  const persist = (names: readonly string[], restorePending = false): void => {
    if (
      (!sameNames(names, persistedNames) || restorePending !== persistedRestorePending) &&
      recordSuppressedWriters(pi, names, restorePending)
    ) {
      persistedNames = [...names];
      persistedRestorePending = restorePending;
    }
  };
  const restoreEligible = (names: readonly string[]): boolean => {
    const active = pi.getActiveTools();
    const catalog = pi.getAllTools();
    if (!active.some((name) => ownsTool(name, catalog))) {
      return false;
    }
    const eligible = replaceableWriters(catalog);
    const restored = names.filter((name) => !active.includes(name) && eligible.has(name));
    if (restored.length > 0) {
      pi.setActiveTools([...active, ...restored]);
    }
    return true;
  };
  const restore = (persistClear = true) => {
    let pendingNames: readonly string[] = [];
    if (suppression.kind === "suppressed") {
      pendingNames = suppression.names;
    } else if (suppression.kind === "restored") {
      pendingNames = suppression.deferredNames;
    }
    const deferredNames =
      pendingNames.length > 0 && !restoreEligible(pendingNames) && persistClear ? pendingNames : [];
    // Remember the refusal even when no built-ins needed restoring; a rejected restore stays retryable.
    suppression = { kind: "restored", deferredNames };
    if (persistClear) {
      if (deferredNames.length > 0) {
        persist(deferredNames, true);
        pendingPersistClear = false;
      } else {
        persist([], false);
        pendingPersistClear = persistedNames.length > 0 || persistedRestorePending;
      }
    }
  };
  const retryRestored = (deferredNames: readonly string[]): void => {
    if (deferredNames.length > 0) {
      if (restoreEligible(deferredNames)) {
        suppression = { kind: "restored", deferredNames: [] };
        persist([], false);
        pendingPersistClear = persistedNames.length > 0 || persistedRestorePending;
      } else {
        persist(deferredNames, true);
      }
      return;
    }
    if (pendingPersistClear) {
      persist([], false);
      pendingPersistClear = persistedNames.length > 0 || persistedRestorePending;
    }
  };
  const suppress = () => {
    if (suppression.kind === "restored") {
      retryRestored(suppression.deferredNames);
      return;
    }
    const active = pi.getActiveTools();
    const catalog = pi.getAllTools();
    const replaceable = replaceableWriters(catalog);
    const editing = active.some((name) => ownsTool(name, catalog));
    const previous = suppression.kind === "suppressed" ? suppression.names : [];
    // A late registration inherits the inactive slot of the writer we suppressed.
    // Forget that slot even if a peer has since switched to a read-only selection.
    const custom = editing ? inheritedCustomWriters(previous, active, catalog, replaceable) : [];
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

function isCodemodeCallable(tool: Readonly<ToolInfo>): boolean {
  const exposure: unknown = tool.exposure;
  if (exposure === "hidden" || exposure === "model-only") {
    return false;
  }
  const callers: unknown = "callers" in tool ? tool.callers : undefined;
  if (Array.isArray(callers)) {
    return callers.includes("tools");
  }
  return exposure === "codemode";
}

function isDeclarableExposure(tool: Readonly<ToolInfo>): boolean {
  const exposure: unknown = tool.exposure;
  return exposure === undefined || exposure === "direct" || exposure === "model-only";
}

function replaceableWriterNames(
  catalog: readonly ToolInfo[],
  isDirectoryOwner: (source: Readonly<SourceInfo>) => boolean,
): ReadonlySet<string> {
  return new Set(
    catalog.filter((tool) => isReplaceableWriter(tool, isDirectoryOwner)).map((tool) => tool.name),
  );
}

function isReplaceableWriter(
  tool: Readonly<ToolInfo>,
  isDirectoryOwner: (source: Readonly<SourceInfo>) => boolean,
): boolean {
  return (
    (tool.name === "edit" || tool.name === "write") &&
    (tool.sourceInfo.source === "builtin" || isDirectoryOwner(tool.sourceInfo))
  );
}

function resolveExecutionCwd(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  isDirectoryOwner: (source: Readonly<SourceInfo>) => boolean,
): string {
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
  if (result["error"] !== undefined) {
    throw new Error(
      typeof result["error"] === "string" && result["error"].length > 0 ? result["error"] : invalid,
    );
  }
  if (
    typeof result["cwd"] !== "string" ||
    !isAbsolute(result["cwd"]) ||
    result["cwd"].includes("\0")
  ) {
    throw new Error(invalid);
  }
  return result["cwd"];
}

const DIRECTORY_OWNER_PACKAGE_NAMES = new Set([
  "pi-change-working-dir",
  "@fitchmultz/pi-change-working-dir",
]);

function ownsDirectoryManifest(path: string): boolean {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error) {
      return false;
    }
    throw error;
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return false;
    }
    throw error;
  }
  return (
    isRecord(manifest) &&
    typeof manifest["name"] === "string" &&
    DIRECTORY_OWNER_PACKAGE_NAMES.has(manifest["name"])
  );
}

function createDirectoryOwnerChecker(): (source: Readonly<SourceInfo>) => boolean {
  const manifestCache = new Map<string, boolean>();
  return (source) => {
    if (
      /^(?:npm:(?:@fitchmultz\/)?pi-change-working-dir|git:github\.com\/fitchmultz\/pi-change-working-dir(?:\.git)?)(?:@.+)?$/.test(
        source.source,
      )
    ) {
      return true;
    }
    const candidates = new Set<string>();
    if (source.baseDir !== undefined && isAbsolute(source.baseDir)) {
      candidates.add(source.baseDir);
    }
    if (isAbsolute(source.path)) {
      candidates.add(dirname(source.path));
    }
    for (const directory of candidates) {
      let owned = manifestCache.get(directory);
      if (owned === undefined) {
        owned = ownsDirectoryManifest(join(directory, "package.json"));
        manifestCache.set(directory, owned);
      }
      if (owned) {
        return true;
      }
    }
    return false;
  };
}

function keepBuiltins(pi: ExtensionAPI): boolean {
  return (
    pi.getFlag("apply-edits-with-builtins") === true ||
    new Set(["1", "true", "yes", "on"]).has(
      (process.env["PI_APPLY_EDITS_KEEP_BUILTINS"] ?? "").trim().toLowerCase(),
    )
  );
}

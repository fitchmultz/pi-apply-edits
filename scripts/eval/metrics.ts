import { resolve } from "node:path";
import { EDITING_TOOL_NAMES, isRecord } from "../../src/editing/contracts.ts";
import type { RunMetrics } from "./types.ts";

type Event = Readonly<Record<string, unknown>>;
interface EditAttempt {
  readonly firstTry: boolean;
  readonly targets: readonly string[];
}

const editTools = new Set(["edit", "write", ...EDITING_TOOL_NAMES]);
const errorPatterns: ReadonlyArray<readonly [string, RegExp]> = [
  ["ambiguity", /ambiguous|not unique|matches at lines|multiple matches|matches exactly once/iu],
  ["budget", /budget|too (?:large|many)|exceeds? (?:the )?(?:maximum|limit)|token limit/iu],
  ["missing-match", /could not find|not found|no (?:exact )?match/iu],
  ["missing-file", /does not exist|no such file|\bENOENT\b/iu],
  ["conflict", /already exists|changed on disk|changed since|overlap|same file/iu],
  ["invalid-input", /invalid|must (?:be|contain)|malformed|required|unexpected/iu],
  ["permission", /permission|denied|\b(?:EPERM|EACCES)\b/iu],
];

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function increment(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function parseLine(line: string): Event | undefined {
  if (line.trim() === "") {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((item: unknown) =>
      isRecord(item) && item.type === "text" && typeof item.text === "string" ? [item.text] : [],
    )
    .join("\n");
}

function editErrorCategory(result: unknown): string {
  if (!isRecord(result)) {
    return "other";
  }
  const details = result.details;
  const message =
    isRecord(details) && typeof details.error === "string"
      ? details.error
      : contentText(result.content);
  return errorPatterns.find(([, pattern]) => pattern.test(message))?.[0] ?? "other";
}

function patchTargets(input: string): readonly string[] {
  return Array.from(
    input.matchAll(/^\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+)$/gmu),
    (match) => match[1] ?? "",
  );
}

function editTargets(args: Event | undefined, cwd: string): readonly string[] {
  if (args === undefined) {
    return [];
  }
  const files: readonly unknown[] = Array.isArray(args.files) ? args.files : [args];
  const paths = files.flatMap((file) =>
    isRecord(file) && typeof file.path === "string" ? [file.path] : [],
  );
  const targets = typeof args.input === "string" ? patchTargets(args.input) : paths;
  return targets.map((target) => resolve(cwd, target.trim()));
}

/** Recognizes common shell edit fallbacks without treating reads or test commands as edits. */
function isBashEdit(command: string): boolean {
  const inplace =
    /(?:^|[;&|\n(])\s*(?:sed\b[^\n;&|]*\s(?:--in-place\b|-[a-z]*i\w*)|perl\b[^\n;&|]*\s-[a-z]*i\w*)/iu;
  const fileCommands = /(?:^|[;&|\n(])\s*(?:rm|mv|cp)\s/u;
  const heredoc = /(?:^|[;&|\n(])\s*cat\b(?=[^\n]*<<)[^\n]*>{1,2}\s*[^\s&|;]/u;
  const runtime = /(?:^|[;&|\n(])\s*(?:python(?:[23](?:\.\d+)?)?|node)\s/u;
  const writes =
    /\b(?:write_text|write_bytes|writeFile(?:Sync)?|appendFile(?:Sync)?|rename(?:Sync)?|unlink(?:Sync)?|createWriteStream)\s*\(|\bopen\s*\([^\n]*,\s*["'][wax][+bt]*["']/u;
  return (
    inplace.test(command) ||
    fileCommands.test(command) ||
    heredoc.test(command) ||
    (runtime.test(command) && writes.test(command))
  );
}

function assistantError(message: Event): string | undefined {
  const reason = message.stopReason;
  if (reason !== "error" && reason !== "aborted") {
    return undefined;
  }
  return typeof message.errorMessage === "string" ? message.errorMessage : `Assistant ${reason}`;
}

export class PiMetrics {
  readonly #cwd: string;
  readonly #activeEdits = new Map<string, EditAttempt>();
  readonly #failedTargets = new Set<string>();
  readonly #tools = new Map<string, number>();
  readonly #errors = new Map<string, number>();
  #editCalls = 0;
  #editFailures = 0;
  #firstTryEditCalls = 0;
  #firstTryEditSuccesses = 0;
  #retryCount = 0;
  #postErrorReads = 0;
  #bashEditFallbacks = 0;
  #turns = 0;
  #inputTokens = 0;
  #outputTokens = 0;
  #cacheReadTokens = 0;
  #totalTokens = 0;
  #costUsd = 0;
  #assistantError: string | undefined;
  #partialLine = "";

  constructor(cwd = process.cwd()) {
    this.#cwd = cwd;
  }

  /** Pi JSON uses LF framing, even when its text contains Unicode line separators. */
  write(chunk: string): void {
    const lines = (this.#partialLine + chunk).split("\n");
    this.#partialLine = lines.pop() ?? "";
    for (const line of lines) {
      this.#accept(line);
    }
  }

  finish(): RunMetrics {
    this.#accept(this.#partialLine);
    this.#partialLine = "";
    return {
      editCalls: this.#editCalls,
      editFailures: this.#editFailures,
      firstTryEditCalls: this.#firstTryEditCalls,
      firstTryEditSuccesses: this.#firstTryEditSuccesses,
      retryCount: this.#retryCount,
      postErrorReads: this.#postErrorReads,
      bashEditFallbacks: this.#bashEditFallbacks,
      turns: this.#turns,
      inputTokens: this.#inputTokens,
      outputTokens: this.#outputTokens,
      cacheReadTokens: this.#cacheReadTokens,
      totalTokens: this.#totalTokens,
      costUsd: this.#costUsd,
      toolBreakdown: Object.fromEntries(this.#tools),
      errorCategories: Object.fromEntries(this.#errors),
      ...(this.#assistantError === undefined ? {} : { assistantError: this.#assistantError }),
    };
  }

  #accept(line: string): void {
    const event = parseLine(line);
    switch (event?.type) {
      case "turn_start":
        this.#turns++;
        break;
      case "message_end":
        this.#recordMessage(event.message);
        break;
      case "tool_execution_start":
        this.#startTool(event);
        break;
      case "tool_execution_end":
        this.#endTool(event);
        break;
    }
  }

  #recordMessage(message: unknown): void {
    if (!isRecord(message) || message.role !== "assistant") {
      return;
    }
    this.#assistantError = assistantError(message);
    const usage = message.usage;
    if (!isRecord(usage)) {
      return;
    }
    this.#inputTokens += number(usage.input);
    this.#outputTokens += number(usage.output);
    this.#cacheReadTokens += number(usage.cacheRead);
    this.#totalTokens +=
      typeof usage.totalTokens === "number"
        ? number(usage.totalTokens)
        : number(usage.input) +
          number(usage.output) +
          number(usage.cacheRead) +
          number(usage.cacheWrite);
    this.#costUsd += isRecord(usage.cost) ? number(usage.cost.total) : 0;
  }

  #startTool(event: Event): void {
    const { toolName, toolCallId } = event;
    if (typeof toolName !== "string" || typeof toolCallId !== "string") {
      return;
    }
    increment(this.#tools, toolName);
    const args = isRecord(event.args) ? event.args : undefined;
    if (editTools.has(toolName) && args?.preview !== true) {
      this.#startEdit(toolCallId, editTargets(args, this.#cwd));
    } else {
      this.#recordOtherTool(toolName, args);
    }
  }

  #recordOtherTool(toolName: string, args: Event | undefined): void {
    if (toolName === "read" && this.#isRecoveryRead(args?.path)) {
      this.#postErrorReads++;
    }
    if (toolName === "bash" && typeof args?.command === "string" && isBashEdit(args.command)) {
      this.#bashEditFallbacks++;
    }
  }

  #isRecoveryRead(path: unknown): boolean {
    if (typeof path !== "string" || path.trim() === "") {
      return this.#failedTargets.size > 0;
    }
    return this.#failedTargets.has(resolve(this.#cwd, path.trim())) || this.#failedTargets.has("");
  }

  #startEdit(id: string, targets: readonly string[]): void {
    // Retry detection survives a tool change and unrelated successful edits. When Pi
    // cannot identify a target (e.g. invalid args), use the open recovery window.
    const retry =
      targets.some((path) => this.#failedTargets.has(path)) ||
      (targets.length === 0 && this.#failedTargets.size > 0) ||
      this.#failedTargets.has("");
    this.#editCalls++;
    if (retry) {
      this.#retryCount++;
    } else {
      this.#firstTryEditCalls++;
    }
    this.#activeEdits.set(id, { targets, firstTry: !retry });
  }

  #endTool(event: Event): void {
    if (typeof event.toolCallId !== "string" || typeof event.isError !== "boolean") {
      return;
    }
    const edit = this.#activeEdits.get(event.toolCallId);
    if (edit === undefined) {
      return;
    }
    this.#activeEdits.delete(event.toolCallId);
    if (event.isError) {
      this.#recordEditFailure(edit, event.result);
    } else {
      for (const path of edit.targets) {
        this.#failedTargets.delete(path);
      }
      if (edit.firstTry) {
        this.#firstTryEditSuccesses++;
      } else {
        this.#failedTargets.delete("");
      }
    }
  }

  #recordEditFailure(edit: EditAttempt, result: unknown): void {
    this.#editFailures++;
    increment(this.#errors, editErrorCategory(result));
    const receipt = receiptTargetOutcomes(result, this.#cwd);
    if (receipt !== undefined) {
      for (const path of receipt.succeeded) {
        this.#failedTargets.delete(path);
      }
      for (const path of receipt.failed.length > 0 ? receipt.failed : [""]) {
        this.#failedTargets.add(path);
      }
      return;
    }
    for (const path of edit.targets.length > 0 ? edit.targets : [""]) {
      this.#failedTargets.add(path);
    }
  }
}

interface ReceiptTargetOutcomes {
  readonly succeeded: readonly string[];
  readonly failed: readonly string[];
}

function receiptFiles(result: unknown): readonly unknown[] | undefined {
  if (!isRecord(result) || !isRecord(result.details) || !Array.isArray(result.details.files)) {
    return undefined;
  }
  return Array.from<unknown>(result.details.files);
}

const succeededStatuses = new Set(["applied", "unchanged"]);

function entryPaths(entry: Event, cwd: string): readonly string[] {
  if (typeof entry.path !== "string") {
    return [];
  }
  return typeof entry.moveTo === "string"
    ? [resolve(cwd, entry.path), resolve(cwd, entry.moveTo)]
    : [resolve(cwd, entry.path)];
}

function receiptTargetOutcomes(result: unknown, cwd: string): ReceiptTargetOutcomes | undefined {
  const files = receiptFiles(result);
  if (files === undefined) {
    return undefined;
  }
  const succeeded: string[] = [];
  const failed: string[] = [];
  for (const entry of files) {
    if (isRecord(entry) && typeof entry.status === "string") {
      const bucket = succeededStatuses.has(entry.status) ? succeeded : failed;
      bucket.push(...entryPaths(entry, cwd));
    }
  }
  return succeeded.length > 0 || failed.length > 0 ? { succeeded, failed } : undefined;
}

export function parseMetrics(ndjson: string): RunMetrics {
  const parser = new PiMetrics();
  parser.write(ndjson);
  return parser.finish();
}

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isRecord } from "../../src/editing/contracts.ts";
import { normalizeStructuredArray } from "../../src/editing/schemas.ts";
import { isMutationAttempt } from "./environment.ts";
import type { RunMetrics } from "./types.ts";

type Event = Readonly<Record<string, unknown>>;
interface EditAttempt {
  readonly firstTry: boolean;
  readonly targets: readonly string[];
}

const errorPatterns: ReadonlyArray<readonly [string, RegExp]> = [
  [
    "ambiguity",
    /ambiguous|not unique|matched (?:more than )?[\d,]+ locations\b|matches at lines|multiple matches|matches exactly once/iu,
  ],
  [
    "budget",
    /budget|too (?:large|many)|exceeds? (?:(?:the )?[^\n.]*\b(?:maximum|limits?)|its size limit)|token limit|would expand (?:the )?(?:file|result) by more than|beyond the supported|\bPATH_MAX\b|maximum path length|cannot contain more than [\d,]+ (?:entries|file operations|chunks)/iu,
  ],
  ["missing-file", /missing file|does not exist|no such file|\bENOENT\b/iu],
  [
    "conflict",
    /now exists|existing target|already exists|changed (?:on disk|since|before|during)|appeared before|overlap|same file/iu,
  ],
  ["tool-not-found", /\btool\b[^.\n]*\bnot found\b|unknown tool|no such tool/iu],
  ["missing-match", /could not find|not found|no (?:exact )?match/iu],
  [
    "invalid-input",
    /invalid|must (?:not |be|contain)|malformed|required|unexpected|cannot be combined with|\bNUL bytes?\b|\bU\+FEFF\b|\bBOM\b|line[- ]break/iu,
  ],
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
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((item: unknown) =>
      isRecord(item) && item["type"] === "text" && typeof item["text"] === "string"
        ? [item["text"]]
        : [],
    )
    .join("\n");
}

function editErrorCategory(result: unknown): string {
  if (!isRecord(result)) {
    return "other";
  }
  const details = result["details"];
  const message =
    isRecord(details) && typeof details["error"] === "string"
      ? details["error"]
      : contentText(result["content"]);
  for (const line of message.split("\n")) {
    const match = errorPatterns.find(([, pattern]) => pattern.test(line));
    if (match !== undefined) {
      return match[0];
    }
  }
  return "other";
}

function patchTargets(input: string): readonly string[] {
  return Array.from(
    input.matchAll(/^\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+)$/gmu),
    (match) => match[1] ?? "",
  );
}

function metricPath(cwd: string, target: string): string {
  const trimmed = target.trim();
  if (trimmed === "~") {
    return resolve(cwd, homedir());
  }
  if (trimmed.startsWith("~/")) {
    return resolve(cwd, join(homedir(), trimmed.slice(2)));
  }
  return resolve(cwd, trimmed);
}

function metricPaths(cwd: string, targets: readonly unknown[]): readonly string[] {
  return targets.flatMap((target) =>
    typeof target === "string" && target.trim() !== "" ? [metricPath(cwd, target)] : [],
  );
}

function editTargets(args: Event | undefined, cwd: string): readonly string[] {
  if (args === undefined) {
    return [];
  }
  const patch = args["input"] ?? args["patch"];
  if (typeof patch === "string") {
    return metricPaths(cwd, patchTargets(patch));
  }
  const files = normalizeStructuredArray(args["files"], isRecord) ?? [args];
  return metricPaths(
    cwd,
    files.map((file) => (isRecord(file) ? file["path"] : undefined)),
  );
}

const shellRedirectPairs = new Set([">&", ">|", "<&", "&>"]);

function shellLine(command: string, offset: number): { headers: string[]; next: number } {
  const headers: string[] = [];
  let quote: string | undefined;
  let start = offset;
  let wordStart = true;
  for (let index = offset; index < command.length; index++) {
    const char = command.charAt(index);
    if (char === "\\" && quote !== "'") {
      index++;
      if (command.charAt(index) !== "\n") {
        wordStart = false;
      }
    } else if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      }
    } else if (char === "#" && wordStart) {
      headers.push(command.slice(start, index));
      const newline = command.indexOf("\n", index);
      return { headers, next: newline === -1 ? command.length : newline + 1 };
    } else if (char === '"' || char === "'") {
      quote = char;
      wordStart = false;
    } else if (shellRedirectPairs.has(command.slice(index, index + 2))) {
      index++; // Part of a redirection, not a command boundary.
      wordStart = true;
    } else if (char === "\n") {
      headers.push(command.slice(start, index));
      return { headers, next: index + 1 };
    } else if (/[;&|()]/u.test(char)) {
      headers.push(command.slice(start, index));
      start = index + 1;
      wordStart = true;
    } else {
      wordStart = /[ \t<>]/u.test(char);
    }
  }
  headers.push(command.slice(start));
  return { headers, next: command.length };
}

function unquoteShellWord(word: string): string {
  return word.replace(
    /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/gu,
    (_match, single: string | undefined, double: string | undefined, escaped: string | undefined) =>
      single ??
      double?.replace(/\\([$`"\\])|\\\n/gu, "$1") ??
      (escaped === "\n" ? "" : (escaped ?? "")),
  );
}

function readHeredoc(
  command: string,
  start: number,
  delimiter: string,
  stripTabs: boolean,
): { body: string; next: number } {
  for (let offset = start; offset < command.length;) {
    const newline = command.indexOf("\n", offset);
    const end = newline === -1 ? command.length : newline;
    const line = command.slice(offset, end);
    const next = newline === -1 ? end : newline + 1;
    if ((stripTabs ? line.replace(/^\t+/u, "") : line) === delimiter) {
      return { body: command.slice(start, offset), next };
    }
    offset = next;
  }
  return { body: command.slice(start), next: command.length };
}

function* shellSegments(
  command: string,
): Generator<{ header: string; body: string; stdinHeredoc: string | undefined }> {
  for (let offset = 0; offset < command.length;) {
    const line = shellLine(command, offset);
    offset = line.next;
    // Bash reads pending heredocs in operator order after the whole command line.
    for (const header of line.headers) {
      let body = "";
      let stdinHeredoc: string | undefined;
      const tokens = header.includes("<<") ? tokenizeCommandTail(header) : [];
      for (let index = 0; index + 1 < tokens.length; index++) {
        const redirect = redirectOutcome(tokens, index);
        if (redirect === undefined) {
          continue;
        }
        const token = tokens[index] ?? "";
        const operator = /^\d*<<(-?)$/u.exec(token);
        const word = tokens[redirect.nextIndex];
        let docBody: string | undefined;
        if (
          operator !== null &&
          word !== undefined &&
          redirectOutcome(tokens, redirect.nextIndex) === undefined
        ) {
          const stripTabs = operator[1] === "-";
          const doc = readHeredoc(command, offset, unquoteShellWord(word), stripTabs);
          offset = doc.next;
          docBody = stripTabs ? doc.body.replace(/^\t+/gmu, "") : doc.body;
          body += docBody;
        }
        if (/^(?:0*<|0+>)/u.test(token)) {
          stdinHeredoc = docBody;
        }
        index = redirect.nextIndex;
      }
      yield { header, body, stdinHeredoc };
    }
  }
}

function isDevNull(token: string): boolean {
  const unquoted =
    (token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))
      ? token.slice(1, -1)
      : token;
  return unquoted === "/dev/null";
}

function tokenizeCommandTail(tail: string): readonly string[] {
  return (
    tail.match(
      /&>>?|\d*(?:>&|<&|<<<|<<-|<<|>>|>\||[<>])|(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]|[^\s<>&"'\\])+/gu,
    ) ?? []
  );
}

function redirectOutcome(
  tokens: readonly string[],
  index: number,
): { readonly nextIndex: number; readonly writes: boolean } | undefined {
  const token = tokens[index] ?? "";
  if (/^\d*(?:<<<|<<-|<<|<&|<)$/u.test(token) || /^\d+>&$/u.test(token)) {
    return { nextIndex: index + 1, writes: false };
  }
  if (token === ">&") {
    const target = tokens[index + 1];
    return {
      nextIndex: index + 1,
      writes: target !== undefined && !/^(?:\d+|-)$/u.test(target) && !isDevNull(target),
    };
  }
  if (/^(?:&>>?|\d*(?:>>|>\||>))$/u.test(token)) {
    const target = tokens[index + 1];
    return { nextIndex: index + 1, writes: target !== undefined && !isDevNull(target) };
  }
  return undefined;
}

function hasRedirectWrite(tokens: readonly string[]): boolean {
  for (let index = 0; index < tokens.length; index++) {
    const redirect = redirectOutcome(tokens, index);
    if (redirect !== undefined) {
      if (redirect.writes) {
        return true;
      }
      index = redirect.nextIndex;
    }
  }
  return false;
}

function teeWritesFile(tokens: readonly string[]): boolean {
  let afterDoubleDash = false;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] ?? "";
    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }
    const redirect = redirectOutcome(tokens, index);
    if (redirect !== undefined) {
      if (redirect.writes) {
        return true;
      }
      index = redirect.nextIndex;
      continue;
    }
    if ((afterDoubleDash || !token.startsWith("-")) && !isDevNull(token)) {
      return true;
    }
  }
  return false;
}

function* shellArguments(tail: string): Generator<string, void> {
  const tokens = tokenizeCommandTail(tail);
  for (let index = 0; index < tokens.length; index++) {
    const redirect = redirectOutcome(tokens, index);
    if (redirect !== undefined) {
      index = redirect.nextIndex;
    } else {
      yield unquoteShellWord(tokens[index] ?? "");
    }
  }
}

function shellReadsStdin(tail: string): boolean {
  const args = shellArguments(tail);
  let stdin = false;
  let noexec = false;
  for (const arg of args) {
    if (/^--?$/u.test(arg)) {
      return !noexec && (stdin || args.next().done === true);
    }
    if (arg === "--noexec") {
      noexec = true;
      continue;
    }
    if (!/^[-+][a-zA-Z]+$/u.test(arg)) {
      return stdin && !noexec;
    }
    const enable = arg.startsWith("-");
    if (enable && arg.includes("c")) {
      return false;
    }
    if (arg.includes("s")) {
      stdin = enable;
    }
    if (arg.includes("n")) {
      noexec = enable;
    }
    if (/[oO]$/u.test(arg)) {
      const option = args.next().value;
      if (arg.endsWith("o") && option === "noexec") {
        noexec = enable;
      }
    }
  }
  return !noexec;
}

function isSegmentEdit(name: string, tail: string, body: string): boolean {
  const writes =
    /\b(?:write_text|write_bytes|writeFile(?:Sync)?|appendFile(?:Sync)?|rename(?:Sync)?|unlink(?:Sync)?|createWriteStream)\s*\(|\bopen\s*\([^\n]*,\s*["'][wax][+bt]*["']/u;
  switch (name) {
    case "rm":
    case "mv":
    case "cp":
      return true;
    case "sed":
    case "perl": {
      const inPlace = name === "sed" ? /^(?:-[a-zEH]*i|--in-place(?:=|$))/u : /^-[a-zSTUWX]*i/u;
      return tokenizeCommandTail(tail).some((token) => inPlace.test(token));
    }
    case "cat": {
      const tokens = tokenizeCommandTail(tail);
      return tokens.some((token) => /^\d*(?:<<-?|<<<)$/u.test(token)) && hasRedirectWrite(tokens);
    }
    case "echo":
    case "printf":
      return hasRedirectWrite(tokenizeCommandTail(tail));
    case "tee":
      return teeWritesFile(tokenizeCommandTail(tail));
    default:
      return (
        /^(?:python(?:[23](?:\.\d+)?)?|node)$/u.test(name) &&
        [tail, body].some((source) => writes.test(source))
      );
  }
}

const stdinShells = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const maxShellNesting = 16;

/** Recognizes common shell edit fallbacks without treating reads or test commands as edits. */
function isBashEdit(command: string, depth = 0): boolean {
  if (depth >= maxShellNesting) {
    return false;
  }
  for (const { header, body, stdinHeredoc } of shellSegments(command)) {
    const [, name, tail] = /^\s*([^\s<>&]+)([\s\S]*)$/u.exec(header) ?? [];
    if (name === undefined || tail === undefined || tail === "") {
      continue;
    }
    if (stdinShells.has(name)) {
      if (
        stdinHeredoc !== undefined &&
        shellReadsStdin(tail) &&
        isBashEdit(stdinHeredoc, depth + 1)
      ) {
        return true;
      }
    } else if (isSegmentEdit(name, tail, body)) {
      return true;
    }
  }
  return false;
}

function usageTokens(usage: Event | undefined): number {
  const reported = number(usage?.["totalTokens"]);
  return reported > 0
    ? reported
    : number(usage?.["input"]) +
        number(usage?.["output"]) +
        number(usage?.["cacheRead"]) +
        number(usage?.["cacheWrite"]);
}

function usageCost(usage: Event | undefined): number {
  return isRecord(usage?.["cost"]) ? number(usage["cost"]["total"]) : 0;
}

function assistantError(message: Event): string | undefined {
  const reason = message["stopReason"];
  if (reason !== "error" && reason !== "aborted" && reason !== "length") {
    return undefined;
  }
  return typeof message["errorMessage"] === "string"
    ? message["errorMessage"]
    : `Assistant ${reason}`;
}

export class PiMetrics {
  readonly #cwd: string;
  readonly #activeEdits = new Map<string, EditAttempt>();
  readonly #failedTargets = new Set<string>();
  readonly #turnFailures = new Set<string>();
  readonly #turnSuccesses = new Set<string>();
  readonly #tools = new Map<string, number>();
  readonly #errors = new Map<string, number>();
  #editCalls = 0;
  #editFailures = 0;
  readonly #models = new Set<string>();
  readonly #responseModels = new Set<string>();
  #firstEditTurn: number | undefined;
  #firstEditFailures = 0;
  #partialFailures = 0;
  #unfinishedEdits = 0;
  #toolFailures = 0;
  #assistantMessages = 0;
  #assistantErrors = 0;
  #missingUsage = 0;
  #streamUsage: Event | undefined;
  #awaitingAssistant = false;
  #cacheWriteTokens = 0;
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
    this.#closeTurn();
    this.#partialLine = "";
    return {
      editCalls: this.#editCalls,
      editFailures: this.#editFailures,
      partialFailures: this.#partialFailures,
      unfinishedEdits: this.#unfinishedEdits,
      toolFailures: this.#toolFailures,
      firstEditFailures: this.#firstEditFailures,
      ...(this.#firstEditTurn === undefined ? {} : { firstEditTurn: this.#firstEditTurn }),
      assistantMessages: this.#assistantMessages,
      assistantErrors: this.#assistantErrors,
      models: [...this.#models],
      responseModels: [...this.#responseModels],
      missingUsage: this.#missingUsage,
      usageComplete: this.#missingUsage === 0 && this.#assistantMessages > 0,
      cacheWriteTokens: this.#cacheWriteTokens,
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
    switch (event?.["type"]) {
      case "turn_start":
        this.#closeTurn();
        this.#awaitingAssistant = true;
        this.#turns++;
        break;
      case "turn_end":
        this.#closeTurn();
        break;
      case "message_update":
        if (isRecord(event["usage"])) {
          this.#streamUsage = event["usage"];
        }
        break;
      case "message_end":
        this.#recordMessage(event["message"]);
        break;
      case "tool_execution_start":
        this.#startTool(event);
        break;
      case "tool_execution_end":
        this.#endTool(event);
        break;
    }
  }

  #closeTurn(): void {
    if (this.#awaitingAssistant) {
      this.#missingUsage++;
      this.#recordUsage(this.#streamUsage);
      this.#awaitingAssistant = false;
    }
    this.#streamUsage = undefined;
    for (const edit of this.#activeEdits.values()) {
      this.#unfinishedEdits++;
      this.#recordEditFailure(edit, undefined);
    }
    this.#activeEdits.clear();
    // Sibling calls all respond to the same prior failures. A failure this turn
    // stays open even if another sibling succeeded on that path.
    for (const target of this.#turnSuccesses) {
      this.#failedTargets.delete(target);
    }
    this.#turnSuccesses.clear();
    for (const target of this.#turnFailures) {
      this.#failedTargets.add(target);
    }
    this.#turnFailures.clear();
  }

  #recordMessage(message: unknown): void {
    if (!isRecord(message) || message["role"] !== "assistant") {
      return;
    }
    this.#awaitingAssistant = false;
    this.#assistantMessages++;
    if (typeof message["provider"] === "string" && typeof message["model"] === "string") {
      this.#models.add(`${message["provider"]}/${message["model"]}`);
    }
    if (typeof message["responseModel"] === "string") {
      this.#responseModels.add(message["responseModel"]);
    }
    this.#assistantError = assistantError(message);
    if (this.#assistantError !== undefined) {
      this.#assistantErrors++;
    }
    const usage = isRecord(message["usage"]) ? message["usage"] : undefined;
    if (usageTokens(usage) === 0) {
      this.#missingUsage++;
      const cost = usageCost(usage);
      this.#recordUsage(this.#streamUsage, cost > 0 ? cost : usageCost(this.#streamUsage));
    } else {
      this.#recordUsage(usage);
    }
    this.#streamUsage = undefined;
  }

  #recordUsage(usage: Event | undefined, cost = usageCost(usage)): void {
    this.#inputTokens += number(usage?.["input"]);
    this.#outputTokens += number(usage?.["output"]);
    this.#cacheReadTokens += number(usage?.["cacheRead"]);
    this.#cacheWriteTokens += number(usage?.["cacheWrite"]);
    this.#totalTokens += usageTokens(usage);
    this.#costUsd += cost;
  }

  #startTool(event: Event): void {
    const { toolName, toolCallId } = event;
    if (typeof toolName !== "string" || typeof toolCallId !== "string") {
      return;
    }
    increment(this.#tools, toolName);
    const args = isRecord(event["args"]) ? event["args"] : undefined;
    if (isMutationAttempt(toolName, args)) {
      this.#startEdit(toolCallId, editTargets(args, this.#cwd));
    } else {
      this.#recordOtherTool(toolName, args);
    }
  }

  #recordOtherTool(toolName: string, args: Event | undefined): void {
    if (toolName === "read" && this.#isRecoveryRead(args?.["path"])) {
      this.#postErrorReads++;
    }
    if (
      toolName === "bash" &&
      typeof args?.["command"] === "string" &&
      isBashEdit(args["command"])
    ) {
      this.#bashEditFallbacks++;
    }
  }

  #isRecoveryRead(path: unknown): boolean {
    if (typeof path !== "string" || path.trim() === "") {
      return this.#failedTargets.size > 0;
    }
    return this.#failedTargets.has(metricPath(this.#cwd, path)) || this.#failedTargets.has("");
  }

  #startEdit(id: string, targets: readonly string[]): void {
    // Retry detection survives a tool change and unrelated successful edits. When Pi
    // cannot identify a target (e.g. invalid args), use the open recovery window.
    const retry =
      targets.some((path) => this.#failedTargets.has(path)) ||
      (targets.length === 0 && this.#failedTargets.size > 0) ||
      this.#failedTargets.has("");
    this.#editCalls++;
    this.#firstEditTurn ??= this.#turns;
    if (retry) {
      this.#retryCount++;
    } else {
      this.#firstTryEditCalls++;
    }
    this.#activeEdits.set(id, { targets, firstTry: !retry });
  }

  #endTool(event: Event): void {
    if (typeof event["toolCallId"] !== "string" || typeof event["isError"] !== "boolean") {
      return;
    }
    if (event["isError"]) {
      this.#toolFailures++;
    }
    const edit = this.#activeEdits.get(event["toolCallId"]);
    if (edit === undefined) {
      return;
    }
    this.#activeEdits.delete(event["toolCallId"]);
    const receipt = receiptTargetOutcomes(event["result"], this.#cwd);
    if (event["isError"] || hasReceiptFailure(event["result"], receipt)) {
      this.#recordEditFailure(edit, event["result"], receipt);
    } else if (edit.firstTry) {
      this.#firstTryEditSuccesses++;
    } else {
      for (const target of edit.targets) {
        this.#turnSuccesses.add(target);
      }
      this.#turnSuccesses.add("");
    }
  }

  #recordEditFailure(edit: EditAttempt, result: unknown, receipt?: ReceiptTargetOutcomes): void {
    this.#editFailures++;
    if (this.#turns === this.#firstEditTurn) {
      this.#firstEditFailures++;
    }
    increment(this.#errors, editErrorCategory(result));
    if (receipt !== undefined) {
      if (receipt.applied && receipt.failed.length > 0) {
        this.#partialFailures++;
      }
      for (const path of receipt.succeeded) {
        this.#turnSuccesses.add(path);
      }
      for (const path of receipt.failed.length > 0 ? receipt.failed : [""]) {
        this.#turnFailures.add(path);
      }
      return;
    }
    for (const path of edit.targets.length > 0 ? edit.targets : [""]) {
      this.#turnFailures.add(path);
    }
  }
}

function hasReceiptFailure(result: unknown, receipt: ReceiptTargetOutcomes | undefined): boolean {
  return (
    (receipt?.failed.length ?? 0) > 0 ||
    (isRecord(result) &&
      isRecord(result["details"]) &&
      typeof result["details"]["error"] === "string")
  );
}

interface ReceiptTargetOutcomes {
  readonly applied: boolean;
  readonly succeeded: readonly string[];
  readonly failed: readonly string[];
}

function receiptFiles(result: unknown): readonly unknown[] | undefined {
  if (
    !isRecord(result) ||
    !isRecord(result["details"]) ||
    !Array.isArray(result["details"]["files"])
  ) {
    return undefined;
  }
  return Array.from<unknown>(result["details"]["files"]);
}

const succeededStatuses = new Set(["applied", "unchanged"]);

function entryPaths(entry: Event, cwd: string): readonly string[] {
  return metricPaths(cwd, [entry["path"], entry["moveTo"]]);
}

function receiptTargetOutcomes(result: unknown, cwd: string): ReceiptTargetOutcomes | undefined {
  const files = receiptFiles(result);
  if (files === undefined) {
    return undefined;
  }
  const succeeded: string[] = [];
  const failed: string[] = [];
  let applied = false;
  for (const entry of files) {
    if (isRecord(entry) && typeof entry["status"] === "string") {
      applied ||= entry["status"] === "applied";
      const bucket = succeededStatuses.has(entry["status"]) ? succeeded : failed;
      bucket.push(...entryPaths(entry, cwd));
    }
  }
  return succeeded.length > 0 || failed.length > 0 ? { applied, succeeded, failed } : undefined;
}

export function parseMetrics(ndjson: string): RunMetrics {
  const parser = new PiMetrics();
  parser.write(ndjson);
  return parser.finish();
}

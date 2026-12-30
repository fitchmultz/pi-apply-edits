import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, Text, type Component } from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";
import type { ApplyEditsBatchDetails } from "./apply-edits.ts";
import { diffTotals, isRecord, type DiffTotals } from "./editing/contracts.ts";
import { displayPathFor } from "./native-path.ts";

const UNSAFE_TERMINAL_UNICODE = /[\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g;

export function sanitizeTerminalText(text: string): string {
  return replaceControlCharacters(text).replace(UNSAFE_TERMINAL_UNICODE, "");
}

/**
 * `details` as Pi hands it to the result renderer. Only a result returned by `execute` carries a
 * receipt. Pi builds every other result itself: `details: {}` when it refuses, blocks, or aborts
 * a call, and no `details` when the model's response failed before the call ran.
 */
type RenderedDetails = ApplyEditsBatchDetails | { readonly files?: undefined } | undefined;

interface SummaryFile {
  readonly status: string;
  readonly addedLines: number | undefined;
  readonly deletedLines: number | undefined;
  readonly preview: true | undefined;
  readonly hasWarnings: boolean;
}

/** What a card shows of a result. A result that Pi built has no file outcomes. */
interface RenderedFile extends SummaryFile {
  readonly path: string;
  readonly moveTo: string | undefined;
  readonly operation: string;
  readonly diff: string;
  readonly warnings: readonly string[];
}

interface SummaryReceipt<File extends SummaryFile = SummaryFile> {
  readonly files: readonly File[];
  readonly preview: true | undefined;
  readonly error: string | undefined;
}

type CardReceipt = SummaryReceipt<RenderedFile>;
type CollapsedCardReceipt = SummaryReceipt;

function lineCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function fileWarnings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((warning: unknown): warning is string => typeof warning === "string")
    : [];
}

function normalizeCollapsedFile(file: Readonly<Record<string, unknown>>): SummaryFile {
  return {
    status: typeof file["status"] === "string" ? file["status"] : "unknown",
    addedLines: lineCount(file["addedLines"]),
    deletedLines: lineCount(file["deletedLines"]),
    preview: file["preview"] === true ? true : undefined,
    hasWarnings:
      Array.isArray(file["warnings"]) &&
      file["warnings"].some((warning: unknown) => typeof warning === "string"),
  };
}

function normalizeRenderedFile(file: Readonly<Record<string, unknown>>): RenderedFile {
  const warnings = fileWarnings(file["warnings"]);
  const diff = file["diff"];
  return {
    path:
      typeof file["path"] === "string" && file["path"].length > 0 ? file["path"] : "unknown path",
    moveTo: typeof file["moveTo"] === "string" ? file["moveTo"] : undefined,
    operation: typeof file["operation"] === "string" ? file["operation"] : "edit",
    status: typeof file["status"] === "string" ? file["status"] : "unknown",
    diff: typeof diff === "string" ? diff : "",
    addedLines: lineCount(file["addedLines"]),
    deletedLines: lineCount(file["deletedLines"]),
    preview: file["preview"] === true ? true : undefined,
    hasWarnings: warnings.length > 0,
    warnings,
  };
}

function cardReceipt(details: unknown): CardReceipt {
  if (!isRecord(details)) {
    return { files: [], preview: undefined, error: undefined };
  }
  const files = Array.isArray(details["files"])
    ? details["files"].filter(isRecord).map(normalizeRenderedFile)
    : [];
  return {
    files,
    preview: details["preview"] === true ? true : undefined,
    error: typeof details["error"] === "string" ? details["error"] : undefined,
  };
}

function collapsedCardReceipt(details: unknown): CollapsedCardReceipt {
  if (!isRecord(details)) {
    return { files: [], preview: undefined, error: undefined };
  }
  const files = Array.isArray(details["files"])
    ? details["files"].filter(isRecord).map(normalizeCollapsedFile)
    : [];
  return {
    files,
    preview: details["preview"] === true ? true : undefined,
    error: typeof details["error"] === "string" ? details["error"] : undefined,
  };
}

function isFailedReceipt(receipt: SummaryReceipt, isError: boolean): boolean {
  return (
    isError || receipt.error !== undefined || receipt.files.some((file) => file.status === "failed")
  );
}

function outcomeStyle(
  receipt: SummaryReceipt,
  failed: boolean,
): {
  readonly color: "error" | "warning" | "accent" | "success";
  readonly symbol: string;
} {
  if (failed) {
    return { color: "error", symbol: "✗" };
  }
  if (receipt.files.some((file) => file.status === "uncertain" || file.hasWarnings)) {
    return { color: "warning", symbol: "⚠" };
  }
  if (receipt.preview === true) {
    return { color: "accent", symbol: "◇" };
  }
  return { color: "success", symbol: "✓" };
}

function renderDiff(diff: string, theme: Theme): string {
  let inHunk = false;
  const lines: string[] = [];
  for (const line of diff.replace(/\r?\n$/, "").split(/\r?\n/)) {
    if (line.length === 0) {
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
    }
    let color: "toolDiffAdded" | "toolDiffRemoved" | "toolDiffContext" = "toolDiffContext";
    if (inHunk && line.startsWith("+")) {
      color = "toolDiffAdded";
    } else if (inHunk && line.startsWith("-")) {
      color = "toolDiffRemoved";
    }
    lines.push(theme.fg(color, sanitizeTerminalText(line.replaceAll("\t", "   "))));
  }
  return lines.length === 0 ? "" : `\n${lines.join("\n")}`;
}

function renderFileStatus(file: RenderedFile, preview: boolean): string {
  if (!preview || file.status === "unchanged") {
    return file.status;
  }
  if (file.status === "unattempted" && file.preview === true) {
    return "planned preview";
  }
  return `${file.status} preview`;
}

function renderCounts({ added, deleted }: DiffTotals, theme: Theme, muted = false): string {
  if (muted) {
    return theme.fg("muted", `+${added} -${deleted}`);
  }
  return `${theme.fg("toolDiffAdded", `+${added}`)} ${theme.fg("toolDiffRemoved", `-${deleted}`)}`;
}

function isUnsettledFile(file: RenderedFile, preview: boolean): boolean {
  return (
    !preview &&
    file.preview !== true &&
    (file.status === "failed" || file.status === "unattempted" || file.status === "uncertain")
  );
}

function batchCounts(receipt: SummaryReceipt, failed: boolean): DiffTotals | undefined {
  if (failed) {
    return;
  }
  if (receipt.preview === true) {
    return diffTotals(
      receipt.files.filter((file) => file.preview === true && file.status === "unattempted"),
    );
  }
  return diffTotals(receipt.files.filter((file) => file.status === "applied"));
}

function trimTrailingSeparators(path: string, minLength: number, windows: boolean): string {
  let end = path.length;
  while (end > minLength) {
    const ch = path[end - 1];
    if (ch !== "/" && (!windows || ch !== "\\")) {
      break;
    }
    end--;
  }
  return path.slice(0, end);
}

function abbreviateWindowsHome(display: string, home: string): string {
  const normalizedDisplay = display.replaceAll("/", "\\");
  const normalizedHome = home.replaceAll("/", "\\");
  if (normalizedDisplay.toLowerCase() === normalizedHome.toLowerCase()) {
    return "~";
  }
  const prefix = normalizedHome.endsWith("\\") ? normalizedHome : `${normalizedHome}\\`;
  if (
    normalizedDisplay.length >= prefix.length &&
    normalizedDisplay.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
  ) {
    return `~\\${display.slice(prefix.length)}`;
  }
  return display;
}

export function abbreviateHomePath(
  display: string,
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const windows = platform === "win32";
  const pathApi = windows ? win32 : posix;
  if (!pathApi.isAbsolute(display) || homeDir.length === 0 || !pathApi.isAbsolute(homeDir)) {
    return display;
  }
  const { root } = pathApi.parse(homeDir);
  const home = trimTrailingSeparators(homeDir, root.length, windows);
  if (home === root) {
    return display;
  }
  if (windows) {
    return abbreviateWindowsHome(display, home);
  }
  if (display === home) {
    return "~";
  }
  const prefix = home.endsWith("/") ? home : `${home}/`;
  return display.startsWith(prefix) ? `~/${display.slice(prefix.length)}` : display;
}

export function displayToolPath(path: string, cwd: string): string {
  return abbreviateHomePath(displayPathFor(path, cwd), homedir());
}

function renderFileWarnings(file: RenderedFile, theme: Theme): string {
  return file.warnings
    .map((warning) => `\n${theme.fg("warning", `Warning: ${sanitizeMultiline(warning)}`)}`)
    .join("");
}

function renderFile(file: RenderedFile, preview: boolean, theme: Theme, cwd: string): string {
  const path = sanitizeTerminalText(displayToolPath(file.path, cwd));
  const destination =
    file.moveTo === undefined
      ? ""
      : ` → ${sanitizeTerminalText(displayToolPath(file.moveTo, cwd))}`;
  const operation = sanitizeTerminalText(file.operation);
  const status = sanitizeTerminalText(renderFileStatus(file, preview));
  let text = `\n${theme.fg("muted", `${path}${destination} (${operation}; ${status})`)}`;
  const counts = diffTotals([file]);
  if (counts !== undefined) {
    text += ` ${renderCounts(counts, theme, isUnsettledFile(file, preview))}`;
  }
  text += renderFileWarnings(file, theme);
  const renderedDiff = renderDiff(file.diff, theme);
  // Failed/unattempted diffs are plans, never evidence that those bytes were published.
  if (
    !preview &&
    file.status !== "applied" &&
    file.status !== "unchanged" &&
    renderedDiff.length > 0
  ) {
    text += `\n${theme.fg("warning", "Planned diff (not verified applied):")}`;
  }
  return text + renderedDiff;
}

function sanitizeMultiline(text: string): string {
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => sanitizeTerminalText(line.replaceAll("\t", "   ")))
    .join("\n")
    .replace(/\n+$/, "");
}

function extractTextMessage(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }
  for (const item of content) {
    if (isRecord(item) && item["type"] === "text" && typeof item["text"] === "string") {
      const sanitized = sanitizeMultiline(item["text"]);
      if (sanitized.trim().length > 0) {
        return sanitized;
      }
    }
  }
  return "";
}

type CardView =
  | {
      readonly expanded: true;
      readonly receipt: CardReceipt;
      readonly message: string;
      readonly isError: boolean;
      readonly cwd: string;
      readonly hint: undefined;
    }
  | {
      readonly expanded: false;
      readonly receipt: CollapsedCardReceipt;
      readonly message: string;
      readonly isError: boolean;
      readonly hint: string | undefined;
    };

interface Card {
  readonly view: CardView;
  readonly theme: Theme;
  readonly colors: Theme["colors"];
}

const cards = new WeakMap<Text, Card>();

function matchesCard(previous: Text, card: Card): boolean {
  const cached = cards.get(previous);
  // Hooks can edit details in place, and Pi's theme proxy survives theme changes.
  return (
    cached !== undefined &&
    cached.theme === card.theme &&
    cached.colors === card.colors &&
    isDeepStrictEqual(cached.view, card.view)
  );
}

export function updateText(previous: Component | undefined, text: string): Text {
  if (previous instanceof Text) {
    previous.setText(text);
    cards.delete(previous);
    return previous;
  }
  return new Text(text, 0, 0);
}

const BATCH_SUMMARY_HEADER =
  /^(?:Would (?:create|delete|move|rewrite|update)|Created|Deleted|Moved|Rewrote|Updated) \d+ files?$/;

function findBatchCountsIndex(text: string, label: string): number {
  const firstLineEnd = text.indexOf("\n");
  const firstLine = firstLineEnd === -1 ? text : text.slice(0, firstLineEnd);
  const colon = firstLine.indexOf(": ");
  if (colon === -1) {
    return -1;
  }
  const header = firstLine.slice(0, colon);
  const suffix = ` ${label}`;
  if (
    header.endsWith(suffix) &&
    BATCH_SUMMARY_HEADER.test(header.slice(0, header.length - suffix.length))
  ) {
    return header.length - label.length;
  }
  return -1;
}

function formatCard({ view, theme }: Card): string {
  const { message, receipt, isError } = view;
  const failed = isFailedReceipt(receipt, isError);
  const style = outcomeStyle(receipt, failed);
  const summary = (text: string, counts?: DiffTotals): string => {
    const prefix = `${style.symbol} `;
    if (counts === undefined) {
      return theme.fg(style.color, prefix + text);
    }
    // Keep the summary's cwd-relative paths and warnings. Partial failures lack a total.
    const index = failed ? -1 : findBatchCountsIndex(text, counts.label);
    if (index === -1) {
      return theme.fg(style.color, prefix + text);
    }
    const before = text.slice(0, index);
    const after = text.slice(index + counts.label.length);
    return (
      theme.fg(style.color, prefix + before) +
      renderCounts(counts, theme) +
      theme.fg(style.color, after)
    );
  };
  if (view.expanded) {
    const preview = view.receipt.preview === true;
    return (
      summary(message, batchCounts(view.receipt, failed)) +
      view.receipt.files.map((file) => renderFile(file, preview, theme, view.cwd)).join("")
    );
  }
  const visibleLines = message
    .split("\n")
    .slice(0, failed ? 10 : 1)
    .join("\n");
  if (view.hint === undefined) {
    return summary(visibleLines);
  }
  const headline = summary(visibleLines, batchCounts(receipt, failed));
  // The expanded card adds the rest of the message and every file's outcome and diff. The hint
  // has its own row, as in Pi's own cards: appended to a long summary, it breaks across rows.
  return `${headline}\n${theme.fg("muted", "(")}${view.hint}${theme.fg("muted", ")")}`;
}

function resolveCardMessage(
  message: string,
  failed: boolean,
  receiptError: string | undefined,
): string {
  if (!failed || message.trim().length > 0) {
    return message;
  }
  const error = sanitizeMultiline(receiptError ?? "");
  return error.trim().length > 0 ? error : "Editing failed";
}

export const editingResultRenderer: NonNullable<
  ToolDefinition<TSchema, RenderedDetails, unknown>["renderResult"]
> = (result, options, theme, context) => {
  const previous = context.lastComponent;
  const rawMessage = extractTextMessage(result.content);
  if (options.isPartial) {
    return updateText(
      previous,
      theme.fg("muted", rawMessage.trim().length > 0 ? rawMessage : "Planning changes…"),
    );
  }
  let view: CardView;
  if (options.expanded) {
    const receipt = cardReceipt(result.details);
    const failed = isFailedReceipt(receipt, context.isError);
    view = {
      expanded: true,
      receipt,
      message: resolveCardMessage(rawMessage, failed, receipt.error),
      isError: context.isError,
      cwd: context.cwd,
      hint: undefined,
    };
  } else {
    const receipt = collapsedCardReceipt(result.details);
    const failed = isFailedReceipt(receipt, context.isError);
    const message = resolveCardMessage(rawMessage, failed, receipt.error);
    const messageLines = message.split("\n").length;
    view = {
      expanded: false,
      receipt,
      message,
      isError: context.isError,
      hint:
        messageLines > (failed ? 10 : 1) || receipt.files.length > 0
          ? context.keyHint("app.tools.expand", "to expand")
          : undefined,
    };
  }
  const card: Card = { view, theme, colors: theme.colors };
  if (previous instanceof Text && matchesCard(previous, card)) {
    return previous;
  }
  const component = updateText(previous, formatCard(card));
  cards.set(component, card);
  return component;
};

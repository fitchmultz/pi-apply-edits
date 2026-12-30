import { homedir } from "node:os";
import { isAbsolute, parse, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, Text, type Component } from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";
import type { ApplyEditsBatchDetails } from "./apply-edits.ts";
import { diffTotals, isRecord, type DiffTotals } from "./editing/contracts.ts";
import { displayPathFor } from "./native-path.ts";

/**
 * `details` as Pi hands it to the result renderer. Only a result returned by `execute` carries a
 * receipt. Pi builds every other result itself: `details: {}` when it refuses, blocks, or aborts
 * a call, and no `details` when the model's response failed before the call ran.
 */
type RenderedDetails = ApplyEditsBatchDetails | { readonly files?: undefined } | undefined;

/** What a card shows of a result. A result that Pi built has no file outcomes. */
interface RenderedFile {
  readonly path: string;
  readonly moveTo: string | undefined;
  readonly operation: string;
  readonly status: string;
  readonly diff: string;
  readonly addedLines: number | undefined;
  readonly deletedLines: number | undefined;
  readonly preview: true | undefined;
  readonly warnings: readonly string[];
}

interface CardReceipt {
  readonly files: readonly RenderedFile[];
  readonly preview: true | undefined;
  readonly error: string | undefined;
}

function lineCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function normalizeRenderedFile(file: Readonly<Record<string, unknown>>): RenderedFile {
  return {
    path: typeof file.path === "string" ? file.path : "unknown path",
    moveTo: typeof file.moveTo === "string" ? file.moveTo : undefined,
    operation: typeof file.operation === "string" ? file.operation : "edit",
    status: typeof file.status === "string" ? file.status : "unknown",
    diff: typeof file.diff === "string" ? file.diff : "",
    addedLines: lineCount(file.addedLines),
    deletedLines: lineCount(file.deletedLines),
    preview: file.preview === true ? true : undefined,
    warnings: Array.isArray(file.warnings)
      ? file.warnings.filter((warning: unknown): warning is string => typeof warning === "string")
      : [],
  };
}

function cardReceipt(details: unknown): CardReceipt {
  if (!isRecord(details)) {
    return { files: [], preview: undefined, error: undefined };
  }
  const files = Array.isArray(details.files)
    ? details.files.filter(isRecord).map(normalizeRenderedFile)
    : [];
  return {
    files,
    preview: details.preview === true ? true : undefined,
    error: typeof details.error === "string" ? details.error : undefined,
  };
}

function outcomeStyle(
  receipt: CardReceipt,
  isError: boolean,
): {
  readonly color: "error" | "warning" | "accent" | "success";
  readonly symbol: string;
} {
  if (isError) {
    return { color: "error", symbol: "✗" };
  }
  if (receipt.files.some((file) => file.warnings.length > 0)) {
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
    lines.push(theme.fg(color, replaceControlCharacters(line.replaceAll("\t", "   "))));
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

function renderCounts({ added, deleted }: DiffTotals, theme: Theme): string {
  return `${theme.fg("toolDiffAdded", `+${added}`)} ${theme.fg("toolDiffRemoved", `-${deleted}`)}`;
}

function batchCounts(receipt: CardReceipt, failed: boolean): DiffTotals | undefined {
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

export function displayToolPath(path: string, cwd: string): string {
  const display = displayPathFor(path, cwd);
  if (!isAbsolute(display)) {
    return display;
  }
  const homeDir = homedir();
  if (homeDir.length === 0 || !isAbsolute(homeDir)) {
    return display;
  }
  const { root } = parse(homeDir);
  let end = homeDir.length;
  while (end > root.length && homeDir[end - 1] === sep) {
    end--;
  }
  const home = homeDir.slice(0, end);
  if (home === root) {
    return display;
  }
  const prefix = home.endsWith(sep) ? home : `${home}${sep}`;
  if (display === home) {
    return "~";
  }
  return display.startsWith(prefix) ? `~${sep}${display.slice(prefix.length)}` : display;
}

function renderFileWarnings(file: RenderedFile, theme: Theme): string {
  return file.warnings
    .map((warning) => `\n${theme.fg("warning", `Warning: ${sanitizeMultiline(warning)}`)}`)
    .join("");
}

function renderFile(file: RenderedFile, preview: boolean, theme: Theme, cwd: string): string {
  const path = replaceControlCharacters(displayToolPath(file.path, cwd));
  const destination =
    file.moveTo === undefined
      ? ""
      : ` → ${replaceControlCharacters(displayToolPath(file.moveTo, cwd))}`;
  const operation = replaceControlCharacters(file.operation);
  const status = replaceControlCharacters(renderFileStatus(file, preview));
  let text = `\n${theme.fg("muted", `${path}${destination} (${operation}; ${status})`)}`;
  const counts = diffTotals([file]);
  if (counts !== undefined) {
    text += ` ${renderCounts(counts, theme)}`;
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
    .map((line) => replaceControlCharacters(line.replaceAll("\t", "   ")))
    .join("\n")
    .replace(/\n+$/, "");
}

function extractTextMessage(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }
  for (const item of content) {
    if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
      return sanitizeMultiline(item.text);
    }
  }
  return "";
}

interface Card {
  readonly receipt: CardReceipt;
  readonly message: string;
  readonly expanded: boolean;
  readonly isError: boolean;
  readonly cwd: string;
  readonly hint: string | undefined;
  readonly theme: Theme;
  readonly colors: Theme["colors"];
}

const cards = new WeakMap<Text, Card>();

function matchesCard(previous: Text, card: Card): boolean {
  const cached = cards.get(previous);
  // Hooks can edit details in place, and Pi's theme proxy survives theme changes.
  return (
    cached?.theme === card.theme && cached.colors === card.colors && isDeepStrictEqual(cached, card)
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

function formatCard({ message, receipt, isError, expanded, cwd, theme, hint }: Card): string {
  const failed = isError || receipt.error !== undefined;
  const style = outcomeStyle(receipt, failed);
  const summary = (text: string, counts?: DiffTotals): string => {
    const prefix = `${style.symbol} `;
    if (counts === undefined) {
      return theme.fg(style.color, prefix + text);
    }
    // Keep the summary's cwd-relative paths and warnings. Partial failures lack a total.
    const index = failed ? -1 : text.indexOf(counts.label);
    const before = index === -1 ? "" : text.slice(0, index);
    const after = index === -1 ? ` ${text}` : text.slice(index + counts.label.length);
    return (
      theme.fg(style.color, prefix + before) +
      renderCounts(counts, theme) +
      theme.fg(style.color, after)
    );
  };
  if (expanded) {
    const preview = receipt.preview === true;
    return (
      summary(message) + receipt.files.map((file) => renderFile(file, preview, theme, cwd)).join("")
    );
  }
  const visibleLines = message
    .split("\n")
    .slice(0, failed ? 10 : 1)
    .join("\n");
  if (hint === undefined) {
    return summary(visibleLines);
  }
  const headline = summary(visibleLines, batchCounts(receipt, failed));
  // The expanded card adds the rest of the message and every file's outcome and diff. The hint
  // has its own row, as in Pi's own cards: appended to a long summary, it breaks across rows.
  return `${headline}\n${theme.fg("muted", "(")}${hint}${theme.fg("muted", ")")}`;
}

export const editingResultRenderer: NonNullable<
  ToolDefinition<TSchema, RenderedDetails, unknown>["renderResult"]
> = (result, options, theme, context) => {
  const previous = context.lastComponent;
  let message = extractTextMessage(result.content);
  if (options.isPartial) {
    return updateText(
      previous,
      theme.fg("muted", message.length > 0 ? message : "Planning changes…"),
    );
  }
  const receipt = cardReceipt(result.details);
  const failed = context.isError || receipt.error !== undefined;
  if (failed && message.trim().length === 0) {
    const error = sanitizeMultiline(receipt.error ?? "");
    message = error.trim().length > 0 ? error : "Editing failed";
  }
  const messageLines = message.split("\n").length;
  const card: Card = {
    message,
    receipt,
    expanded: options.expanded,
    isError: context.isError,
    cwd: context.cwd,
    theme,
    colors: theme.colors,
    hint:
      !options.expanded && (messageLines > (failed ? 10 : 1) || receipt.files.length > 0)
        ? context.keyHint("app.tools.expand", "to expand")
        : undefined,
  };
  if (previous instanceof Text && matchesCard(previous, card)) {
    return previous;
  }
  const component = updateText(previous, formatCard(card));
  cards.set(component, card);
  return component;
};

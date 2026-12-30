import { isBlankLine, normalizeLine, splitLines, type TextLine } from "./text.ts";

export const REPLACEMENT_TEXT_UNAVAILABLE = Symbol("replacement text unavailable");

function leadingWhitespace(line: string): string {
  return line.match(/^[\t ]*/)?.[0] ?? "";
}
function indentationWidth(value: string): number {
  let width = 0;
  for (const char of value) {
    width += char === "\t" ? 4 - (width % 4) : 1;
  }
  return width;
}
function minimumIndentWidth(lines: readonly string[]): number {
  let minimum = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (isBlankLine(line)) {
      continue;
    }
    const width = indentationWidth(leadingWhitespace(line));
    if (width < minimum) {
      minimum = width;
    }
  }
  return Number.isFinite(minimum) ? minimum : 0;
}
export function relativeIndentation(lines: readonly string[]): (line: string) => string {
  const common = minimumIndentWidth(lines);
  return (line) => {
    if (isBlankLine(line)) {
      return "";
    }
    const leading = leadingWhitespace(line);
    const body = line.slice(leading.length);
    return `${indentationWidth(leading) - common}:${normalizeLine(body)}`;
  };
}
export interface PreparedIndentLine {
  readonly body: string;
  /** Non-negative indentation column width, or `-1` for blank/whitespace-only lines. */
  readonly width: number;
}

export function prepareIndentLine(line: string): PreparedIndentLine {
  return prepareCorrectionLine(line).indent;
}

export function prepareCorrectionLine(line: string): {
  readonly normalized: string;
  readonly indent: PreparedIndentLine;
} {
  const normalized = normalizeLine(line);
  if (normalized === "") {
    return { normalized, indent: { body: "", width: -1 } };
  }
  let leading = 0;
  let width = 0;
  // Only literal spaces and tabs in the original line are indentation.
  while (line[leading] === " " || line[leading] === "\t") {
    width += line[leading] === "\t" ? 4 - (width % 4) : 1;
    leading++;
  }
  return {
    normalized,
    indent: { body: normalized.slice(leading), width },
  };
}

function targetIndentation(lines: readonly string[]): {
  readonly indents: ReadonlyMap<number, string | null>;
  readonly usesTabs: boolean;
} {
  const indents = new Map<number, string | null>();
  let usesTabs = false;
  for (const line of lines) {
    if (isBlankLine(line)) {
      continue;
    }
    const indent = leadingWhitespace(line);
    usesTabs ||= indent.includes("\t");
    const width = indentationWidth(indent);
    const prior = indents.get(width);
    indents.set(width, prior === undefined || prior === indent ? indent : null);
  }
  return { indents, usesTabs };
}
interface Indentation {
  readonly delta: number;
  readonly usesTabs: boolean;
}
function shiftLine(
  line: TextLine,
  target: Indentation,
  indentAt: (width: number) => string | null | undefined,
): string {
  if (isBlankLine(line.body)) {
    return line.body + line.ending;
  }
  const indent = leadingWhitespace(line.body);
  const width = Math.max(0, indentationWidth(indent) + target.delta);
  const callerUsesTabs = indent.includes("\t");
  if (callerUsesTabs && width < 4) {
    throw new Error(
      "Cannot preserve tab indentation after this correction. Use exact oldText or write_files. No changes were written.",
    );
  }
  const targetIndent = callerUsesTabs ? undefined : indentAt(width);
  if (targetIndent === null) {
    throw new Error(
      "Matched lines mix tabs and spaces at the same depth. Use exact oldText or write_files. No changes were written.",
    );
  }
  // Recipe tabs are syntax. Otherwise reuse the target's known indentation.
  const fallback =
    target.usesTabs || callerUsesTabs
      ? "\t".repeat(Math.floor(width / 4)) + " ".repeat(width % 4)
      : " ".repeat(width);
  return `${targetIndent ?? fallback}${line.body.slice(indent.length)}${line.ending}`;
}
export function reindentReplacement(
  replacement: string,
  searchLines: readonly string[],
  candidateLines: readonly string[],
): string {
  const { indents, usesTabs } = targetIndentation(candidateLines);
  const target = {
    delta: minimumIndentWidth(candidateLines) - minimumIndentWidth(searchLines),
    usesTabs,
  };
  return splitLines(replacement)
    .map((line) => shiftLine(line, target, (width) => indents.get(width)))
    .join("");
}

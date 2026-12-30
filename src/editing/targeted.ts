import {
  FUZZY_PATTERN_LINES,
  MAX_EDITS_PER_FILE,
  MAX_EDIT_EXPANSION_CHARS,
  MAX_REPORTED_FAILURES,
  errorMessage,
  required,
  type ReadonlyTargetedEdit,
  type AppliedEditDetail,
  type TextEditResult,
  type MatchResult,
  type Replacement,
  type MatchStrategy,
  type InsertPosition,
} from "./contracts.ts";
import {
  MatchPlanningError,
  MatchingDocument,
  toReplacement,
  type MatchAttempt,
} from "./matching.ts";
import { missingEditMessage, orderedEditState } from "./diagnostics.ts";
import { targetedAmbiguity, type AmbiguityMode } from "./ambiguity.ts";
import {
  convertLineEndings,
  hasFinalLineEnding,
  lineNumbersAt,
  lineStartAt,
  splitLines,
  uniformLineEnding,
} from "./text.ts";
import { EditExpansionError, hasOverlaps, nonOverlapping } from "./replacements.ts";

function validateEditStrings(edit: ReadonlyTargetedEdit, index: number): void {
  if (typeof edit.oldText !== "string" || typeof edit.newText !== "string") {
    throw new Error(`edits[${index}] must contain string oldText and newText fields`);
  }
  if (edit.endText !== undefined && typeof edit.endText !== "string") {
    throw new Error(`edits[${index}].endText must be a string`);
  }
  if (edit.oldText.length === 0) {
    throw new Error(`edits[${index}].oldText must not be empty`);
  }
  if (edit.endText === "") {
    throw new Error(`edits[${index}].endText must not be empty`);
  }
  const texts = [edit.oldText, edit.newText, ...(edit.endText === undefined ? [] : [edit.endText])];
  if (texts.some((text) => text.includes("\0"))) {
    throw new Error(`edits[${index}] cannot read or write NUL bytes`);
  }
  if (texts.some((text) => !text.isWellFormed())) {
    throw new Error(`edits[${index}] must contain valid Unicode text`);
  }
}
export function validateEdit(edit: ReadonlyTargetedEdit, index: number): void {
  validateEditStrings(edit, index);
  validateEditOptions(edit, index);
}
function validateEditOptions(edit: ReadonlyTargetedEdit, index: number): void {
  if (edit.all !== undefined && typeof edit.all !== "boolean") {
    throw new Error(`edits[${index}].all must be a boolean`);
  }
  const insert: unknown = edit.insert;
  if (insert !== undefined) {
    if (insert !== "before" && insert !== "after") {
      throw new Error(`edits[${index}].insert must be "before" or "after"`);
    }
    if (edit.newText.length === 0) {
      throw new Error(`edits[${index}].newText must not be empty when insert is set`);
    }
  }
  if (edit.endText !== undefined) {
    if (edit.all === true) {
      throw new Error(`edits[${index}].all cannot be combined with endText`);
    }
    if (edit.insert !== undefined) {
      throw new Error(`edits[${index}].insert cannot be combined with endText`);
    }
  }
}
/** A plain replacement by the same text changes nothing wherever it matches. */
function isIdenticalPair(edit: ReadonlyTargetedEdit): boolean {
  return edit.insert === undefined && edit.endText === undefined && edit.oldText === edit.newText;
}
export const IDENTICAL_PAIR = "would make no change because oldText and newText are identical";
type EditMode =
  | { readonly kind: "replace"; readonly applyAll: boolean }
  | { readonly kind: "range"; readonly endText: string; readonly applyAll: false }
  | { readonly kind: "insert"; readonly direction: InsertPosition; readonly applyAll: boolean };

function editMode(edit: ReadonlyTargetedEdit): EditMode {
  if (edit.endText !== undefined) {
    return { kind: "range", endText: edit.endText, applyAll: false };
  }
  const applyAll = edit.all === true;
  if (edit.insert !== undefined) {
    return { kind: "insert", direction: edit.insert, applyAll };
  }
  return { kind: "replace", applyAll };
}
function combinedStrategy(start: MatchStrategy, end: MatchStrategy): MatchStrategy {
  if (start === "indent-normalized" || end === "indent-normalized") {
    return "indent-normalized";
  }
  return start === "normalized" || end === "normalized" ? "normalized" : "exact";
}
interface EditLocation {
  readonly path: string;
  readonly index: number;
  readonly report: boolean;
  readonly appliedEarlier: boolean;
}
/** The ordered loop still counts this failure, but will never display its evidence. */
function requireDiagnostic(location: EditLocation): void {
  if (!location.report) {
    throw new Error("Additional edit failure omitted");
  }
}
function ambiguityHeader(
  match: MatchResult,
  location: EditLocation,
  field: "oldText" | "endText",
): string {
  const lines: number[] = [];
  for (const item of match.replacements) {
    if (lines.at(-1) !== item.line) {
      lines.push(item.line);
    }
    if (lines.length > 8) {
      break;
    }
  }
  const suffix = lines.length > 8 ? ", …" : "";
  return `edits[${location.index}].${field} matched ${match.replacements.length} locations in ${location.path} (lines ${lines.slice(0, 8).join(", ")}${suffix}).`;
}
function assertUniqueRange(
  content: string,
  match: MatchResult,
  location: EditLocation,
  field: "oldText" | "endText",
  rangeStart?: Replacement,
): void {
  if (match.replacements.length <= 1) {
    return;
  }
  requireDiagnostic(location);
  const direction = field === "oldText" ? "start" : "end";
  const allNote = field === "oldText" ? "endText ranges do not support all: true. " : "";
  throw new Error(
    `${ambiguityHeader(match, location, field)} Add enough surrounding text to make the range ${direction} unique. ${allNote}No changes were written.` +
      orderedEditState(location.appliedEarlier) +
      targetedAmbiguity(
        content,
        match,
        rangeStart?.matchEnd ?? 0,
        field === "endText" ? "endText" : "range-start",
      ),
  );
}
function trailingLinesStart(text: string, lineCount: number): number {
  let cursor = text.length;
  if (text.endsWith("\r\n")) {
    cursor -= 2;
  } else if (text.endsWith("\n") || text.endsWith("\r")) {
    cursor -= 1;
  }
  let start = cursor;
  for (let remaining = lineCount; remaining > 0; remaining--) {
    start = lineStartAt(text, cursor, 0) ?? 0;
    if (start === 0 || remaining === 1) {
      return start;
    }
    cursor =
      start >= 2 && text[start - 1] === "\n" && text[start - 2] === "\r" ? start - 2 : start - 1;
  }
  return start;
}
function endTextSuffixLine(
  content: string,
  start: Replacement,
  endText: string,
): number | undefined {
  const offset = start.matchEnd;
  const startText = content.slice(start.matchStart, offset);
  let matched: string | undefined;
  if (startText.endsWith(endText)) {
    matched = endText;
  } else if (/[\r\n]/.test(endText)) {
    const ending = uniformLineEnding(content);
    const converted = ending === undefined ? endText : convertLineEndings(endText, ending);
    if (converted !== endText && startText.endsWith(converted)) {
      matched = converted;
    }
  }
  if (matched !== undefined) {
    return required(lineNumbersAt(content, [offset - matched.length])[0]);
  }
  const patternLines = splitLines(endText).length;
  if (patternLines === 0 || patternLines > FUZZY_PATTERN_LINES) {
    return undefined;
  }
  const tailStart = trailingLinesStart(startText, patternLines);
  const tail = startText.slice(tailStart);
  const contentOffset = start.matchStart + tailStart;
  let withinTail: MatchAttempt;
  try {
    withinTail = new MatchingDocument(tail).find({
      oldText: endText,
      newText: "",
      applyAll: false,
      maxResultLength: Number.MAX_SAFE_INTEGER,
      field: "endText",
      partialFirstLine: lineStartAt(content, contentOffset, contentOffset) === undefined,
    });
  } catch {
    return undefined;
  }
  if (withinTail.strategy === "missing") {
    return undefined;
  }
  const suffix = withinTail.replacements.find((item) => item.matchEnd === tail.length);
  if (suffix === undefined) {
    return undefined;
  }
  const lineOffset = required(lineNumbersAt(content, [contentOffset])[0]) - 1;
  return suffix.line + lineOffset;
}
function isIndentOnlyPartialOverlap(
  content: string,
  strategy: MatchStrategy,
  item: Replacement,
  offset: number,
): boolean {
  return (
    strategy === "indent-normalized" &&
    item.matchStart < offset &&
    item.matchEnd > offset &&
    /^[\t ]+$/.test(content.slice(item.matchStart, offset))
  );
}
function throwMissingEndText(
  document: MatchingDocument,
  start: Replacement,
  endText: string,
  endCorrectionSkipped: boolean,
  location: EditLocation,
): never {
  requireDiagnostic(location);
  const { text: content } = document;
  const offset = start.matchEnd;
  const suffixLine = endTextSuffixLine(content, start, endText);
  if (suffixLine !== undefined) {
    throw new Error(
      `edits[${location.index}].endText already matches the end of oldText in ${location.path} (oldText line ${start.line}, endText line ${suffixLine}), with no match after oldText. Omit endText to replace oldText alone, or use a distinct endText after it.${orderedEditState(location.appliedEarlier)} No changes were written.`,
    );
  }
  let earlier: MatchAttempt;
  try {
    earlier = document.find({
      oldText: endText,
      newText: "",
      applyAll: false,
      maxResultLength: Number.MAX_SAFE_INTEGER,
      field: "endText",
    });
  } catch {
    earlier = document.findPresence(endText);
  }
  if (earlier.strategy !== "missing") {
    const { strategy } = earlier;
    const blocking = earlier.replacements.find(
      (item) =>
        item.matchEnd <= offset ||
        (item.matchStart < offset &&
          item.matchEnd > offset &&
          !isIndentOnlyPartialOverlap(content, strategy, item, offset)),
    );
    if (blocking !== undefined) {
      throw new Error(
        `edits[${location.index}].endText must match after oldText in ${location.path} (oldText line ${start.line}, endText line ${blocking.line}).${orderedEditState(location.appliedEarlier)} No changes were written.`,
      );
    }
  }
  throw new Error(
    missingEditMessage(content, {
      ...location,
      oldText: endText,
      newText: "",
      field: "endText",
      mode: "range",
      correctionSkipped:
        endCorrectionSkipped || (earlier.strategy === "missing" && earlier.correctionSkipped),
      searchFromOffset: offset,
    }),
  );
}
/** Searches only after oldText, so earlier occurrences cannot make the range end ambiguous. */
function endMatchAfter(
  document: MatchingDocument,
  start: Replacement,
  endText: string,
  location: EditLocation,
): MatchResult {
  const search = {
    oldText: endText,
    newText: "",
    applyAll: false,
    maxResultLength: Number.MAX_SAFE_INTEGER,
    field: "endText" as const,
  };
  const { text: content } = document;
  const offset = start.matchEnd;
  const endMatch = new MatchingDocument(content.slice(offset)).find({
    ...search,
    // Exact matches may start mid-line, but correction is only for whole source lines.
    partialFirstLine: lineStartAt(content, offset, offset) === undefined,
  });
  if (endMatch.strategy === "missing") {
    throwMissingEndText(document, start, endText, endMatch.correctionSkipped, location);
  }
  const lineOffset = required(lineNumbersAt(content, [offset])[0]) - 1;
  return {
    ...endMatch,
    replacements: endMatch.replacements.map((item) => ({
      start: item.start + offset,
      end: item.end + offset,
      matchStart: item.matchStart + offset,
      matchEnd: item.matchEnd + offset,
      text: item.text,
      line: item.line + lineOffset,
    })),
  };
}
function rangeMatch(
  document: MatchingDocument,
  edit: ReadonlyTargetedEdit,
  endText: string,
  location: EditLocation,
): MatchAttempt {
  const { text: content } = document;
  const startMatch = document.find({
    oldText: edit.oldText,
    newText: edit.newText,
    applyAll: false,
    maxResultLength: Number.MAX_SAFE_INTEGER,
  });
  if (startMatch.strategy === "missing") {
    return startMatch;
  }
  assertUniqueRange(content, startMatch, location, "oldText");
  const start = required(startMatch.replacements[0]);
  const endMatch = endMatchAfter(document, start, endText, location);
  assertUniqueRange(content, endMatch, location, "endText", start);
  const end = required(endMatch.replacements[0]);
  return {
    strategy: combinedStrategy(startMatch.strategy, endMatch.strategy),
    replacements: [
      toReplacement({
        start: start.matchStart,
        end: end.matchEnd,
        text: start.text,
        line: start.line,
      }),
    ],
  };
}
function ambiguityMode(mode: EditMode): AmbiguityMode {
  if (mode.kind !== "insert") {
    return "replace";
  }
  return mode.direction === "before" ? "insert-before" : "insert-after";
}
function assertUnique(
  content: string,
  match: MatchResult,
  mode: EditMode,
  location: EditLocation,
): void {
  if (mode.applyAll || match.replacements.length <= 1) {
    return;
  }
  requireDiagnostic(location);
  throw new Error(
    `${ambiguityHeader(match, location, "oldText")} Add enough surrounding text to make it unique, or set all: true only when every match should change. No changes were written.` +
      orderedEditState(location.appliedEarlier) +
      targetedAmbiguity(content, match, 0, ambiguityMode(mode)),
  );
}
function preserveCrLf(content: string, item: Replacement, mode: EditMode): Replacement {
  const insert = mode.kind === "insert" ? mode.direction : undefined;
  // Consume an unmatched CRLF half only if replacement/insertion supplies a newline.
  const joinsStart = content[item.matchStart] === "\n" && content[item.matchStart - 1] === "\r";
  const joinsEnd = content[item.matchEnd - 1] === "\r" && content[item.matchEnd] === "\n";
  const start =
    joinsStart && (insert !== undefined || /^[\r\n]/.test(item.text))
      ? item.matchStart - 1
      : item.matchStart;
  const end =
    joinsEnd && (insert !== undefined || hasFinalLineEnding(item.text))
      ? item.matchEnd + 1
      : item.matchEnd;
  return toReplacement({ start, end, text: item.text, line: item.line }, insert);
}
function effectiveReplacements(
  content: string,
  match: MatchResult,
  mode: EditMode,
  location: EditLocation,
): readonly Replacement[] {
  assertUnique(content, match, mode, location);
  const candidates = mode.applyAll
    ? nonOverlapping(match.replacements)
    : match.replacements.slice(0, 1);
  const selected = candidates.map((item) => preserveCrLf(content, item, mode));
  const overlaps =
    mode.kind === "insert"
      ? selected.some((item, index) => item.start === selected[index - 1]?.start)
      : hasOverlaps(selected);
  if (overlaps) {
    throw new MatchPlanningError(
      `edits[${location.index}] has overlapping matches in ${location.path}. Add more surrounding text so matches do not overlap. No changes were written.`,
    );
  }
  const effective =
    mode.kind === "insert"
      ? selected
      : selected.filter((item) => content.slice(item.start, item.end) !== item.text);
  if (effective.length === 0) {
    throw new MatchPlanningError(
      `edits[${location.index}] already produces the requested text at its matched location in ${location.path}. No changes were written.`,
    );
  }
  return effective;
}
function editDetail(
  index: number,
  strategy: MatchStrategy,
  replaced: readonly Replacement[],
): AppliedEditDetail {
  return {
    index,
    strategy,
    replacements: replaced.length,
    lines: replaced.slice(0, 32).map((item) => item.line),
    ...(replaced.length > 32 ? { linesTruncated: true } : {}),
  };
}
/**
 * An identical pair replaces nothing, so its detail records where the text was found with
 * zero replacements. Text that is not there is refused: the caller believes otherwise.
 */
function identicalPairDetail(
  document: MatchingDocument,
  edit: ReadonlyTargetedEdit,
  location: EditLocation,
): AppliedEditDetail {
  const match = document.findPresence(edit.oldText);
  if (match.strategy === "missing") {
    const state = location.appliedEarlier ? " after the preceding edits" : "";
    throw new Error(
      `edits[${location.index}] ${IDENTICAL_PAIR}, and its oldText was not found in ${location.path}${state}. No changes were written.`,
    );
  }
  return { ...editDetail(location.index, match.strategy, match.replacements), replacements: 0 };
}
function applyEdit(
  document: MatchingDocument,
  edit: ReadonlyTargetedEdit,
  location: EditLocation,
  maxResultLength: number,
): AppliedEditDetail {
  const mode = editMode(edit);
  const match =
    mode.kind === "range"
      ? rangeMatch(document, edit, mode.endText, location)
      : document.find({
          oldText: edit.oldText,
          newText: edit.newText,
          insert: mode.kind === "insert" ? mode.direction : undefined,
          applyAll: mode.applyAll,
          maxResultLength,
        });
  if (match.strategy === "missing") {
    requireDiagnostic(location);
    throw new Error(
      missingEditMessage(document.text, {
        ...location,
        oldText: edit.oldText,
        newText: edit.newText,
        mode: mode.kind,
        correctionSkipped: match.correctionSkipped,
      }),
    );
  }
  const effective = effectiveReplacements(document.text, match, mode, location);
  document.apply(effective, maxResultLength);
  return editDetail(location.index, match.strategy, effective);
}
interface EditFailure {
  readonly index: number;
  readonly message: string;
}
function formatEditFailures(
  failures: readonly EditFailure[],
  total: number,
  displayPath: string,
): string {
  const formatted = failures.map(({ index, message }) =>
    message.includes(`edits[${index}]`) ? message : `edits[${index}] in ${displayPath}: ${message}`,
  );
  const first = formatted[0];
  if (total === 1 && first !== undefined) {
    return first;
  }
  const rest = formatted.slice(1);
  const extra = total - failures.length;
  const suffix =
    extra > 0 ? `\n\n(${extra} additional edit failure${extra === 1 ? "" : "s"} omitted.)` : "";
  return (
    `${first ?? ""}\n\n` +
    `Additional edit issues (checked without applying earlier failed edits):\n\n` +
    `${rest.join("\n\n")}${suffix}`
  );
}

/**
 * Applies the ordered edits in memory. An identical pair found in the text is reported with
 * zero replacements; when every edit is one, the text is returned as is.
 */
function runEditStep(
  document: MatchingDocument,
  edit: ReadonlyTargetedEdit,
  location: EditLocation,
  maxResultLength: number,
): AppliedEditDetail {
  validateEdit(edit, location.index);
  if (isIdenticalPair(edit)) {
    return identicalPairDetail(document, edit, location);
  }
  return applyEdit(document, edit, location, maxResultLength);
}
interface ExactSpan {
  readonly index: number;
  readonly start: number;
  readonly end: number;
}

function plainReplacement(edit: ReadonlyTargetedEdit, index: number): boolean {
  try {
    validateEdit(edit, index);
  } catch {
    // The ordered path owns validation errors and their precedence.
    return false;
  }
  return (
    edit.all === undefined &&
    edit.insert === undefined &&
    edit.endText === undefined &&
    edit.oldText !== edit.newText &&
    !/[\r\n]/.test(edit.oldText) &&
    !/[\r\n]/.test(edit.newText)
  );
}

function exactSpans(
  original: string,
  edits: readonly ReadonlyTargetedEdit[],
  maxLength: number,
): ExactSpan[] | undefined {
  let length = original.length;
  for (const [index, edit] of edits.entries()) {
    if (!plainReplacement(edit, index)) {
      return;
    }
    length += edit.newText.length - edit.oldText.length;
    if (length > maxLength) {
      return;
    }
  }
  const spans: ExactSpan[] = [];
  for (const [index, edit] of edits.entries()) {
    const start = original.indexOf(edit.oldText);
    if (start < 0 || original.indexOf(edit.oldText, start + 1) !== -1) {
      return;
    }
    spans.push({ index, start, end: start + edit.oldText.length });
  }
  spans.sort((a, b) => a.start - b.start);
  if (spans.some((span, i) => span.start < (spans[i - 1]?.end ?? 0))) {
    return;
  }
  return spans;
}

/** Read through earlier replacements, including adjacent deletions, without joining the file. */
function adjacentText(
  parts: readonly string[],
  slot: number,
  direction: -1 | 1,
): (radius: number) => string {
  let text = "";
  let index = slot + direction;
  let consumed = 0;
  return (radius) => {
    while (text.length < radius) {
      const part = parts[index];
      if (part === undefined) {
        break;
      }
      const count = Math.min(radius - text.length, part.length - consumed);
      if (direction === 1) {
        text += part.slice(consumed, consumed + count);
      } else {
        const end = part.length - consumed;
        text = part.slice(end - count, end) + text;
      }
      consumed += count;
      if (consumed === part.length) {
        index += direction;
        consumed = 0;
      }
    }
    return direction === 1 ? text.slice(0, radius) : text.slice(-radius);
  };
}

function createsLaterMatch(
  parts: readonly string[],
  slot: number,
  edits: readonly ReadonlyTargetedEdit[],
  index: number,
): boolean {
  const middle = required(parts[slot]);
  const left = adjacentText(parts, slot, -1);
  const right = adjacentText(parts, slot, 1);
  // A new occurrence must intersect the inserted text or straddle the deletion seam.
  for (let j = index + 1; j < edits.length; j++) {
    const needle = required(edits[j]).oldText;
    if (middle.includes(needle)) {
      return true;
    }
    const need = needle.length - 1;
    if (need === 0) {
      continue;
    }
    const before = left(need);
    const first = required(needle[0]);
    const crossesRight = middle.includes(first, Math.max(0, middle.length - need));
    if (!before.includes(first) && !crossesRight) {
      continue;
    }
    const after = crossesRight || middle.length < need ? right(need) : "";
    const window = before + middle + after;
    const hit = window.indexOf(needle);
    if (hit !== -1 && hit < before.length + middle.length) {
      return true;
    }
  }
  return false;
}

function independentReplacements(
  original: string,
  edits: readonly ReadonlyTargetedEdit[],
  maxLength: number,
): TextEditResult | undefined {
  if (edits.length < 2) {
    return;
  }
  const spans = exactSpans(original, edits, maxLength);
  if (spans === undefined) {
    return;
  }
  const parts: string[] = [];
  const slots: number[] = [];
  let cursor = 0;
  for (const span of spans) {
    parts.push(original.slice(cursor, span.start));
    slots[span.index] = parts.length;
    parts.push(required(edits[span.index]).oldText);
    cursor = span.end;
  }
  parts.push(original.slice(cursor));
  for (const [index, edit] of edits.entries()) {
    const slot = required(slots[index]);
    parts[slot] = edit.newText;
    if (createsLaterMatch(parts, slot, edits, index)) {
      return;
    }
  }
  const text = parts.join("");
  if (text === original) {
    return;
  }
  // No edit changes a line ending, so original line numbers hold at every step.
  const lines = lineNumbersAt(
    original,
    spans.map((span) => span.start),
  );
  const matches: AppliedEditDetail[] = [];
  for (const [i, { index }] of spans.entries()) {
    matches[index] = {
      index,
      strategy: "exact",
      replacements: 1,
      lines: [required(lines[i])],
    };
  }
  return { text, matches };
}

export function editTargetedText(
  original: string,
  edits: readonly ReadonlyTargetedEdit[],
  displayPath: string,
): TextEditResult {
  if (edits.length === 0) {
    throw new Error("edits must contain at least one replacement");
  }
  if (edits.length > MAX_EDITS_PER_FILE) {
    throw new Error(`edits cannot contain more than ${MAX_EDITS_PER_FILE} entries`);
  }
  const maxResultLength = Math.min(
    Number.MAX_SAFE_INTEGER,
    original.length + MAX_EDIT_EXPANSION_CHARS,
  );
  const independent = independentReplacements(original, edits, maxResultLength);
  if (independent !== undefined) {
    return independent;
  }
  return sequentialReplacements(original, edits, displayPath, maxResultLength);
}

function sequentialReplacements(
  original: string,
  edits: readonly ReadonlyTargetedEdit[],
  displayPath: string,
  maxResultLength: number,
): TextEditResult {
  const document = new MatchingDocument(original);
  const matches: AppliedEditDetail[] = [];
  const failures: EditFailure[] = [];
  let totalFailures = 0;
  let appliedEarlier = false;
  for (const [index, edit] of edits.entries()) {
    try {
      const location = {
        path: displayPath,
        index,
        report: failures.length < MAX_REPORTED_FAILURES,
        appliedEarlier,
      };
      const detail = runEditStep(document, edit, location, maxResultLength);
      matches.push(detail);
      if (detail.replacements > 0) {
        appliedEarlier = true;
      }
    } catch (error) {
      if (error instanceof EditExpansionError) {
        throw error;
      }
      totalFailures++;
      if (failures.length < MAX_REPORTED_FAILURES) {
        let message = errorMessage(error);
        const end = " No changes were written.";
        if (appliedEarlier && error instanceof MatchPlanningError && message.endsWith(end)) {
          message = `${message.slice(0, -end.length)} This issue was found after preceding edits in memory. Keep preceding edits when retrying the complete ordered request.${end}`;
        }
        failures.push({ index, message });
      }
    }
  }
  if (totalFailures > 0) {
    throw new Error(formatEditFailures(failures, totalFailures, displayPath));
  }
  if (document.text === original && matches.some((match) => match.replacements > 0)) {
    throw new Error(
      `The ordered edits cancel each other out in ${displayPath}. No changes were written.`,
    );
  }
  return { text: document.text, matches };
}
/** Single-text API: refuses a list in which every edit is an identical pair. */
export function applyTargetedEdits(
  original: string,
  edits: readonly ReadonlyTargetedEdit[],
  displayPath: string,
): TextEditResult {
  const result = editTargetedText(original, edits, displayPath);
  if (result.matches.every((match) => match.replacements === 0)) {
    throw new Error(`edits[0] ${IDENTICAL_PAIR}`);
  }
  return result;
}

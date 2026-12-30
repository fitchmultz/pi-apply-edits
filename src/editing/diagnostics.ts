import { EXCERPT_BYTES, EXCERPT_LINES, driftSlice, matchExcerpt } from "./ambiguity.ts";
import {
  FUZZY_CONTENT_CHARS,
  FUZZY_CONTENT_LINES,
  FUZZY_PATTERN_BYTES,
  FUZZY_PATTERN_LINES,
  required,
} from "./contracts.ts";
import {
  EDIT_DIAGNOSTIC_WORK,
  MIN_SIMILARITY,
  diceSimilarityTo,
  failedMatchPercentage,
  normalizeForSimilarity,
  normalizedLineAt,
  normalizedWindowText,
  windowScorer,
  sampleWindowStarts,
  windowStart,
} from "./similarity.ts";
import {
  convertLineEndings,
  findOccurrences,
  lineNumbersAt,
  truncateUtf8,
  uniformLineEnding,
  utf8ByteLength,
} from "./text.ts";

interface MissingEdit {
  readonly oldText: string;
  readonly newText: string;
  readonly path: string;
  readonly index: number;
  readonly field?: "oldText" | "endText";
  readonly mode?: "replace" | "insert" | "range" | undefined;
  readonly correctionSkipped?: boolean;
  readonly appliedEarlier?: boolean;
  /** Zero-based offset into content where the search scope begins (used for endText after oldText). */
  readonly searchFromOffset?: number;
}
export function orderedEditState(appliedEarlier: boolean): string {
  return appliedEarlier
    ? "\nExcerpts and line numbers below describe the in-memory state after preceding edits; this state has not been written to disk. Keep preceding edits when retrying the complete ordered request."
    : "";
}
export function missingEditMessage(content: string, edit: MissingEdit): string {
  const field = edit.field ?? "oldText";
  const mode = edit.mode ?? "replace";
  const appliedEarlier = edit.appliedEarlier === true;
  const alreadyPresent = alreadyPresentHint(content, edit, field, mode);
  const state = orderedEditState(appliedEarlier);
  const budget =
    edit.correctionSkipped === true
      ? `\nCorrected matching was skipped because its size or work budget was exceeded. Use exact ${field} or a smaller search block.`
      : "";
  const hint = missingHint(
    content,
    edit.oldText,
    edit.searchFromOffset ?? 0,
    field,
    appliedEarlier,
  );
  return `Could not find edits[${edit.index}].${field} in ${edit.path}.${state}${budget}${alreadyPresent}${hint}\nNo changes were written.`;
}
function alreadyPresentHint(
  content: string,
  edit: MissingEdit,
  field: "oldText" | "endText",
  mode: "replace" | "insert" | "range",
): string {
  if (field === "endText" || mode === "insert" || mode === "range" || edit.newText.length === 0) {
    return "";
  }
  const multiline = /[\r\n]/.test(edit.newText);
  const { matched, offsets } = replacementOccurrences(content, edit.newText, multiline);
  if (offsets.length === 0) {
    return "";
  }
  const trimmed = edit.newText.trim();
  if (trimmed.length < 2) {
    return "";
  }
  const distinctive =
    multiline ||
    (offsets.length === 1 &&
      (trimmed.length >= 12 ||
        (offsets[0] !== undefined &&
          isWholeLineOccurrence(content, offsets[0], offsets[0] + matched.length))));
  if (!distinctive) {
    return "";
  }
  const lines = lineNumbersAt(content, offsets.slice(0, 6));
  const suffix = offsets.length > lines.length ? ", …" : "";
  return ` The replacement text already appears at line${offsets.length === 1 ? "" : "s"} ${lines.join(", ")}${suffix}; the edit may already be applied.`;
}
function replacementOccurrences(content: string, text: string, multiline: boolean) {
  const offsets = findOccurrences(content, text, 7);
  if (offsets.length === 0 && multiline) {
    const ending = uniformLineEnding(content);
    if (ending !== undefined) {
      const matched = convertLineEndings(text, ending);
      if (matched !== text) {
        return { matched, offsets: findOccurrences(content, matched, 7) };
      }
    }
  }
  return { matched: text, offsets };
}
function isWholeLineOccurrence(content: string, start: number, end: number): boolean {
  const atStart = start === 0 || content[start - 1] === "\n" || content[start - 1] === "\r";
  const atEnd = end === content.length || content[end] === "\n" || content[end] === "\r";
  return atStart && atEnd;
}
// Bound the probe independently of excerpt rendering. Include the interior so shared
// headers and footers cannot by themselves fill the full-score shortlist.
const PROBE_EDGE_LINES = 4;
const PROBE_INTERIOR_LINES = 4;
const MAX_FULL_SCORE_CANDIDATES = 16;

function formatLineRange(start: number, end: number): string {
  return start === end ? `line ${start}` : `lines ${start}-${end}`;
}
function blockRetryGuidance(
  scoped: string,
  text: string,
  line: number,
  field: "oldText" | "endText",
): string {
  let content = scoped;
  let matched = text;
  if (text.includes("\n")) {
    const ending = uniformLineEnding(scoped);
    if (ending === undefined) {
      content = convertLineEndings(scoped, "\n");
    } else {
      matched = convertLineEndings(text, ending);
    }
  }
  const offsets = findOccurrences(content, matched, 2);
  if (offsets.length > 1) {
    return `This block appears more than once in scope and is not unique; include distinguishing surrounding context in ${field} before retrying.`;
  }
  if (offsets.length === 1 && lineNumbersAt(content, offsets)[0] === line) {
    return `Use the actual block above as ${field} and retry.`;
  }
  return `Check the line endings and surrounding text at the shown location before retrying ${field}.`;
}
function closestBlockHint(
  block: SimilarBlock,
  field: "oldText" | "endText",
  scoped: string,
  lineOffset: number,
): string {
  const label = block.sampled ? "Similar sampled block" : "Closest block";
  const { startLine, endLine, actual, requested } = block;
  const excerpt = matchExcerpt(actual, requested, block.score, block.sampled);
  const range = `lines ${startLine}-${endLine}`;
  const header = `\n${label} is ${range} (${failedMatchPercentage(block.score)}% similar):\n${excerpt.text}\n`;
  if (!excerpt.complete) {
    const showing = formatLineRange(startLine + excerpt.start, startLine + excerpt.end - 1);
    return (
      header +
      `[Excerpt truncated; showing ${showing}${excerpt.clipped ? " (clipped)" : ""} of matched ${range}; first difference at line ${startLine + excerpt.diff}.]\nRead or reconstruct the full block for ${range} before retrying; do not use this partial excerpt as ${field}.`
    );
  }
  if (looksInline(actual, requested)) {
    return header + "Check the differing text and preserve surrounding content.";
  }
  const retry = blockRetryGuidance(scoped, excerpt.text, startLine - lineOffset, field);
  if (utf8ByteLength(excerpt.text) > EXCERPT_BYTES) {
    const diff = startLine + excerpt.diff;
    const line = actual[excerpt.diff];
    if (line !== undefined && utf8ByteLength(line) > EXCERPT_BYTES) {
      const focus = driftSlice(line, requested[excerpt.diff] ?? "", 120);
      return (
        header +
        retry +
        `\nDetail of first difference at line ${diff}, showing line ${diff} (clipped):\n${focus.text}${focus.truncated ? "…" : ""}`
      );
    }
    if (endLine - startLine < EXCERPT_LINES) {
      return header + `Check the first difference at line ${diff}. ` + retry;
    }
  }
  return header + retry;
}
function fileHeadHint(
  content: string,
  scoped: boolean,
  field: "oldText" | "endText",
  appliedEarlier: boolean,
): string {
  if (content.length === 0) {
    if (scoped) {
      const message =
        field === "endText"
          ? "\nNo text remains after oldText. Check the range start and end."
          : "\nSearch scope is empty. Check the search start.";
      return appliedEarlier
        ? `${message} Keep preceding edits when retrying the complete ordered request; do not re-read disk.`
        : message;
    }
    return appliedEarlier
      ? "\nFile is empty after the preceding edits in memory. Keep preceding edits and retry against the in-memory state; do not re-read disk."
      : "\nFile is empty. Re-read the target area and retry with the current text.";
  }
  const scopeLabel =
    field === "endText" ? "Text after oldText starts with" : "Search scope starts with";
  const label = scoped ? scopeLabel : "File starts with";
  const guidance = appliedEarlier
    ? "Use the in-memory excerpt above and keep preceding edits when retrying the complete ordered request; do not re-read disk."
    : "Re-read the target area and retry with the current text.";
  return `\n${label}:\n${headExcerpt(content)}\n${guidance}`;
}

function splitsPair(content: string, end: number): boolean {
  if (end === 0 || end >= content.length) {
    return false;
  }
  const previous = content.charCodeAt(end - 1);
  return (
    (previous >= 0xd800 && previous <= 0xdbff) ||
    (content[end - 1] === "\r" && content[end] === "\n")
  );
}

function headExcerpt(content: string): string {
  let end = 0;
  let lines = 1;
  const scanLimit = Math.min(content.length, EXCERPT_BYTES);
  while (end < scanLimit && lines <= EXCERPT_LINES) {
    const char = content[end++];
    if (char === "\n" || (char === "\r" && content[end] !== "\n")) {
      lines++;
    }
  }
  if (splitsPair(content, end)) {
    end--;
  }
  const excerpt = truncateUtf8(content.slice(0, end).replace(/\r\n|\r/g, "\n"), EXCERPT_BYTES);
  return end < content.length || excerpt.truncated ? `${excerpt.text}\n...` : excerpt.text;
}
interface SimilarBlock {
  readonly startLine: number;
  readonly endLine: number;
  readonly score: number;
  readonly actual: readonly string[];
  readonly requested: readonly string[];
  readonly sampled: boolean;
}
function diagnosticLines(text: string, limit: number): string[] | undefined {
  // A trailing newline terminates the last line; a capped split may end on an interior blank.
  const lines = text.includes("\r")
    ? text.split(/\r\n?|\n/, limit + 2)
    : text.split("\n", limit + 2);
  if (lines.length <= limit + 1 && lines.at(-1) === "") {
    lines.pop();
  }
  if (lines.length > limit) {
    return;
  }
  return lines;
}
/** A short token inside a line isn't a safe whole-line replacement. */
function looksInline(actual: readonly string[], search: readonly string[]): boolean {
  if (search.length !== 1) {
    return false;
  }
  return (actual[0] ?? "").length > (search[0] ?? "").length;
}
interface ScoredWindow {
  readonly start: number;
  readonly score: number;
}
function probeLineOffsets(length: number): readonly number[] {
  const interior = length - 2 * PROBE_EDGE_LINES;
  if (interior <= PROBE_INTERIOR_LINES) {
    return Array.from({ length }, (_, offset) => offset);
  }
  const edge = Array.from({ length: PROBE_EDGE_LINES }, (_, offset) => offset);
  return [
    ...edge,
    ...Array.from(
      sampleWindowStarts(interior, PROBE_INTERIOR_LINES),
      (offset) => offset + PROBE_EDGE_LINES,
    ),
    ...edge.map((offset) => offset + length - PROBE_EDGE_LINES),
  ];
}
/** Lines have already been normalized. Empty lines collapse into the same single separator. */
function probeWindowText(
  normalize: (index: number) => string,
  start: number,
  offsets: readonly number[],
): string {
  let text = "";
  for (const offset of offsets) {
    const line = normalize(start + offset);
    if (line.length > 0) {
      text = text.length === 0 ? line : text + " " + line;
    }
  }
  return text;
}
function topWindows(
  scoreAt: (start: number, best: number) => number,
  total: number,
  count: number,
  limit: number,
): ScoredWindow[] {
  const top: ScoredWindow[] = [];
  for (let index = 0; index < count; index++) {
    const start = windowStart(index, total, count);
    const cutoff = top[limit - 1]?.score ?? -1;
    const score = scoreAt(start, cutoff);
    if (score > cutoff) {
      top.splice(limit - 1, 1);
      top.push({ start, score });
      if (limit > 1) {
        top.sort((left, right) => right.score - left.score);
      }
    }
  }
  return top;
}
function lineLengthPrefixSums(lines: readonly string[]): Uint32Array {
  const prefix = new Uint32Array(lines.length + 1);
  for (let index = 0; index < lines.length; index++) {
    prefix[index + 1] = (prefix[index] ?? 0) + (lines[index]?.length ?? 0) + 1;
  }
  return prefix;
}
function normalizedWindowWork(
  lines: readonly string[],
  totalWindows: number,
  offsets: readonly number[],
): number {
  const prefix = lineLengthPrefixSums(lines);
  let total = 0;
  for (const offset of offsets) {
    total += (prefix[totalWindows + offset] ?? 0) - (prefix[offset] ?? 0);
  }
  return total;
}
function fullWindowWork(lines: readonly string[], windowLength: number): number {
  const prefix = lineLengthPrefixSums(lines);
  const totalWindows = lines.length - windowLength + 1;
  let total = 0;
  for (let offset = 0; offset < windowLength; offset++) {
    total += (prefix[totalWindows + offset] ?? 0) - (prefix[offset] ?? 0);
  }
  return total;
}
function bestProbeWindows(
  contentLines: readonly string[],
  searchLines: readonly string[],
  unicodeContent: boolean,
  normalize: (index: number) => string,
):
  | {
      readonly candidates: readonly ScoredWindow[];
      readonly partialProbe: boolean;
      readonly sampled: boolean;
    }
  | undefined {
  const windowLength = searchLines.length;
  const offsets = probeLineOffsets(windowLength);
  const partialProbe = offsets.length < windowLength;
  const wanted = probeWindowText(normalizedLineAt(searchLines), 0, offsets);
  if (wanted.length === 0) {
    return;
  }
  const totalWindows = contentLines.length - windowLength + 1;
  const totalWork =
    unicodeContent || /[^\x00-\x7f]/.test(wanted)
      ? totalWindows * wanted.length + normalizedWindowWork(contentLines, totalWindows, offsets)
      : totalWindows * wanted.length;
  const workPerWindow = Math.max(wanted.length, Math.ceil(totalWork / totalWindows));
  const windows = Math.min(
    totalWindows,
    Math.max(1, Math.floor(EDIT_DIAGNOSTIC_WORK / workPerWindow)),
  );
  const limit = partialProbe ? MAX_FULL_SCORE_CANDIDATES : 1;
  const scoreAt = partialProbe
    ? probeScorer(wanted, normalize, offsets)
    : windowScorer(wanted, contentLines, windowLength);
  const top = topWindows(scoreAt, totalWindows, windows, limit);
  const best = top[0];
  if (best === undefined || best.score < MIN_SIMILARITY) {
    return;
  }
  return { candidates: top, partialProbe, sampled: windows < totalWindows };
}
function normalizedPatternText(lines: readonly string[]): string {
  return lines
    .map(normalizeForSimilarity)
    .filter((line) => line.length > 0)
    .join(" ");
}
function probeScorer(
  wanted: string,
  normalize: (index: number) => string,
  offsets: readonly number[],
): (start: number, best: number) => number {
  const score = diceSimilarityTo(wanted);
  return (start, best) => score(probeWindowText(normalize, start, offsets), best);
}
function scopeDiagnosticContent(
  content: string,
  searchFromOffset: number,
): { readonly scoped: string; readonly lineOffset: number } {
  if (searchFromOffset <= 0) {
    return { scoped: content, lineOffset: 0 };
  }
  return {
    scoped: content.slice(searchFromOffset),
    lineOffset: required(lineNumbersAt(content, [searchFromOffset])[0]) - 1,
  };
}
function missingHint(
  content: string,
  search: string,
  searchFromOffset: number,
  field: "oldText" | "endText",
  appliedEarlier: boolean,
): string {
  const { scoped, lineOffset } = scopeDiagnosticContent(content, searchFromOffset);
  const lines =
    scoped.length <= FUZZY_CONTENT_CHARS ? diagnosticLines(scoped, FUZZY_CONTENT_LINES) : undefined;
  if (lines === undefined) {
    return appliedEarlier
      ? "\nSimilarity search was skipped because the file exceeds the size limit. Keep preceding edits and retry with exact text against the in-memory state; do not re-read disk."
      : "\nSimilarity search was skipped because the file exceeds the size limit. Re-read the target area and retry with exact text.";
  }
  const pattern =
    utf8ByteLength(search) <= FUZZY_PATTERN_BYTES
      ? diagnosticLines(search, FUZZY_PATTERN_LINES)
      : undefined;
  const closest =
    pattern !== undefined && pattern.length > 0 && pattern.length <= lines.length
      ? findClosestBlock(
          { content: lines, search: pattern },
          lineOffset,
          /[^\x00-\x7f]/.test(scoped),
        )
      : undefined;
  return closest === undefined
    ? fileHeadHint(scoped, searchFromOffset > 0, field, appliedEarlier)
    : closestBlockHint(closest, field, scoped, lineOffset);
}
function bestCandidateWindow(
  contentLines: readonly string[],
  windowLength: number,
  fullWanted: string,
  candidates: readonly ScoredWindow[],
  unicodeContent: boolean,
  normalize: (index: number) => string,
): ScoredWindow | undefined {
  const fullSimilarity = diceSimilarityTo(fullWanted);
  const prefix =
    unicodeContent || /[^\x00-\x7f]/.test(fullWanted)
      ? lineLengthPrefixSums(contentLines)
      : undefined;
  let remaining = EDIT_DIAGNOSTIC_WORK;
  let winner: ScoredWindow | undefined;
  for (const [index, candidate] of candidates.entries()) {
    if (prefix !== undefined) {
      const work = (prefix[candidate.start + windowLength] ?? 0) - (prefix[candidate.start] ?? 0);
      if (index > 0 && work > remaining) {
        continue;
      }
      remaining -= work;
    }
    const score = fullSimilarity(
      normalizedWindowText(normalize, candidate.start, windowLength),
      winner?.score,
    );
    if (winner === undefined || score > winner.score) {
      winner = { start: candidate.start, score };
    }
  }
  return winner;
}
function findClosestBlock(
  lines: { readonly content: readonly string[]; readonly search: readonly string[] },
  lineOffset: number,
  unicodeContent: boolean,
): SimilarBlock | undefined {
  const windowLength = lines.search.length;
  const partialProbe = probeLineOffsets(windowLength).length < windowLength;
  const totalWindows = lines.content.length - windowLength + 1;
  const fullWanted = normalizedPatternText(lines.search);
  let winner: ScoredWindow | undefined;
  let sampled = false;
  const exhaustiveWork =
    unicodeContent || /[^\x00-\x7f]/.test(fullWanted)
      ? totalWindows * fullWanted.length + fullWindowWork(lines.content, windowLength)
      : totalWindows * fullWanted.length;
  if (partialProbe && fullWanted.length > 0 && exhaustiveWork <= EDIT_DIAGNOSTIC_WORK) {
    const scoreAt = windowScorer(fullWanted, lines.content, windowLength);
    winner = topWindows(scoreAt, totalWindows, totalWindows, 1)[0];
  } else {
    const normalize = normalizedLineAt(lines.content);
    const probed = bestProbeWindows(lines.content, lines.search, unicodeContent, normalize);
    if (probed === undefined) {
      return;
    }
    sampled = probed.partialProbe || probed.sampled;
    if (!probed.partialProbe) {
      winner = probed.candidates[0];
    } else {
      winner = bestCandidateWindow(
        lines.content,
        windowLength,
        fullWanted,
        probed.candidates,
        unicodeContent,
        normalize,
      );
    }
  }
  if (winner === undefined || winner.score < MIN_SIMILARITY) {
    return;
  }
  const matched = lines.content.slice(winner.start, winner.start + lines.search.length);
  const startLine = winner.start + 1 + lineOffset;
  return {
    startLine,
    endLine: startLine + lines.search.length - 1,
    score: winner.score,
    actual: matched,
    requested: lines.search,
    sampled,
  };
}

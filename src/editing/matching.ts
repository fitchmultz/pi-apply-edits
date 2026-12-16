import {
  FUZZY_CONTENT_CHARS,
  FUZZY_CONTENT_LINES,
  FUZZY_PATTERN_BYTES,
  FUZZY_PATTERN_LINES,
  MAX_REPLACEMENTS,
  type EditSearch,
  type MatchResult,
  type Replacement,
  type InsertPosition,
  required,
} from "./contracts.ts";
import { prepareIndentLine, reindentReplacement, type PreparedIndentLine } from "./indentation.ts";
import {
  countTextLines,
  findOccurrences,
  splitLines,
  uniformLineEnding,
  convertLineEndings,
  lineNumbersAt,
  lineEndingsAt,
  normalizeLine,
  hasFinalLineEnding,
  lazyLineEnding,
  type LineEnding,
  type TextLine,
} from "./text.ts";
import { throwExpansionError } from "./replacements.ts";

export function toReplacement(
  range: {
    readonly start: number;
    readonly end: number;
    readonly text: string;
    readonly line: number;
  },
  insert?: InsertPosition,
): Replacement {
  const { start, end, text, line } = range;
  if (insert === "before") {
    return { start, end: start, matchStart: start, matchEnd: end, text, line };
  }
  if (insert === "after") {
    return { start: end, end, matchStart: start, matchEnd: end, text, line };
  }
  return { start, end, matchStart: start, matchEnd: end, text, line };
}
function convertedReplacements(text: string): (ending: LineEnding) => string {
  const cache = new Map<LineEnding, string>();
  return (ending) => {
    const prior = cache.get(ending);
    if (prior !== undefined) {
      return prior;
    }
    const converted = convertLineEndings(text, ending);
    cache.set(ending, converted);
    return converted;
  };
}
function assertMatchCount(count: number, field: string, corrected = false): void {
  if (count > MAX_REPLACEMENTS) {
    throw new Error(
      `${corrected ? "Corrected " : ""}${field} matched more than ${MAX_REPLACEMENTS.toLocaleString()} locations. Add surrounding context instead. No changes were written.`,
    );
  }
}
function exactMatches(content: string, search: EditSearch): Replacement[] {
  let matched = search.oldText;
  let offsets = findOccurrences(content, matched, MAX_REPLACEMENTS + 1);
  if (offsets.length === 0 && /[\r\n]/.test(matched)) {
    const ending = uniformLineEnding(content);
    const converted = ending === undefined ? matched : convertLineEndings(matched, ending);
    if (converted !== matched) {
      matched = converted;
      offsets = findOccurrences(content, matched, MAX_REPLACEMENTS + 1);
    }
  }
  assertMatchCount(offsets.length, search.field ?? "oldText");
  const lines = lineNumbersAt(content, offsets);
  const endings = lineEndingsAt(content, offsets);
  const replacement = convertedReplacements(search.newText);
  return offsets.map((start, index) =>
    toReplacement(
      {
        start,
        end: start + matched.length,
        text: replacement(endings[index] ?? "\n"),
        line: lines[index] ?? 1,
      },
      search.insert,
    ),
  );
}
interface MatchFailure {
  readonly strategy: "missing";
  readonly correctionSkipped: boolean;
}
export type MatchAttempt = MatchResult | MatchFailure;
interface SearchLines {
  readonly content: readonly TextLine[];
  readonly search: readonly TextLine[];
}
const NO_MATCH: MatchFailure = { strategy: "missing", correctionSkipped: false };
const CORRECTION_LIMIT: MatchFailure = { strategy: "missing", correctionSkipped: true };
// Caps worst-case inner verification on degenerate files where every window passes the
// 3-point prefilter (e.g. 50,000 identical indented lines with a 200-line search block =
// 10M comparisons without a guard; 2M finishes in ~15 ms while normal 250 KB+ files pass).
const MAX_NORMALIZED_LINE_COMPARISONS = 2_000_000;

export function findMatch(content: string, search: EditSearch): MatchAttempt {
  const exact = exactMatches(content, search);
  if (exact.length > 0) {
    return { strategy: "exact", replacements: exact };
  }
  const lines = searchableLines(content, search);
  if ("strategy" in lines) {
    return lines;
  }
  const normalized = lineBlockMatches(content, search, lines, false);
  if (normalized === "budget-exceeded") {
    return CORRECTION_LIMIT;
  }
  if (normalized.length > 0) {
    return { strategy: "normalized", replacements: normalized };
  }
  const indentation = lineBlockMatches(content, search, lines, true);
  if (indentation === "budget-exceeded") {
    return CORRECTION_LIMIT;
  }
  if (indentation.length > 0) {
    return { strategy: "indent-normalized", replacements: indentation };
  }
  return NO_MATCH;
}
function searchableLines(content: string, search: EditSearch): SearchLines | MatchFailure {
  if (Buffer.byteLength(search.oldText) > FUZZY_PATTERN_BYTES) {
    return CORRECTION_LIMIT;
  }
  const searchLines = splitLines(search.oldText);
  if (searchLines.length > FUZZY_PATTERN_LINES) {
    return CORRECTION_LIMIT;
  }
  if (searchLines.length === 0) {
    return NO_MATCH;
  }
  if (content.length > FUZZY_CONTENT_CHARS || countTextLines(content) > FUZZY_CONTENT_LINES) {
    return CORRECTION_LIMIT;
  }
  const lines = splitLines(content);
  const contentLines = search.partialFirstLine === true ? lines.slice(1) : lines;
  if (contentLines.length >= searchLines.length) {
    return { content: contentLines, search: searchLines };
  }
  return NO_MATCH;
}
function selectProbeOffsets(lines: readonly string[]): readonly number[] {
  const last = lines.length - 1;
  let longest = 0;
  let longestLength = -1;
  for (let index = 0; index < lines.length; index++) {
    const length = lines[index]?.trim().length ?? 0;
    if (length > longestLength) {
      longestLength = length;
      longest = index;
    }
  }
  const offsets: number[] = [0];
  if (last > 0) {
    offsets.push(last);
  }
  if (longest !== 0 && longest !== last) {
    offsets.push(longest);
  }
  return offsets;
}
interface BlockSearch {
  readonly lines: readonly TextLine[];
  readonly size: number;
  readonly ignoreBaseIndent: boolean;
  readonly probeOffsets: readonly number[];
  readonly normalizedSearch?: readonly string[] | undefined;
  readonly normalizedContent?: readonly string[] | undefined;
  readonly indentSearch?: readonly PreparedIndentLine[] | undefined;
  readonly indentContent?: readonly PreparedIndentLine[] | undefined;
  readonly bodies: readonly string[];
  readonly includeFinalEnding: boolean;
  readonly fallbackEnding: () => LineEnding;
  readonly search: EditSearch;
  readonly replacement: (ending: LineEnding) => string;
}
interface WindowCheck {
  readonly matched: boolean;
  readonly remaining: number;
}
function matchNormalizedWindow(block: BlockSearch, start: number, budget: number): WindowCheck {
  const search = required(block.normalizedSearch);
  const content = required(block.normalizedContent);
  for (const offset of block.probeOffsets) {
    if (content[start + offset] !== search[offset]) {
      return { matched: false, remaining: budget };
    }
  }
  if (block.includeFinalEnding && block.lines[start + block.size - 1]?.ending === "") {
    return { matched: false, remaining: budget };
  }
  let remaining = budget;
  for (let offset = 0; offset < block.size; offset++) {
    remaining--;
    if (remaining < 0) {
      return { matched: false, remaining };
    }
    if (content[start + offset] !== search[offset]) {
      return { matched: false, remaining };
    }
  }
  return { matched: true, remaining };
}
function nextIndentDelta(
  candidate: PreparedIndentLine | undefined,
  expected: PreparedIndentLine | undefined,
  delta: number | undefined,
): { readonly ok: boolean; readonly delta: number | undefined } {
  if (candidate === undefined || expected === undefined || candidate.body !== expected.body) {
    return { ok: false, delta };
  }
  if (expected.width === -1 || candidate.width === -1) {
    return { ok: expected.width === candidate.width, delta };
  }
  const diff = candidate.width - expected.width;
  return { ok: delta === undefined || diff === delta, delta: delta ?? diff };
}
function probesMatchIndent(block: BlockSearch, start: number): boolean {
  const search = required(block.indentSearch);
  const content = required(block.indentContent);
  return block.probeOffsets.every((offset) => {
    const candidate = content[start + offset];
    const expected = search[offset];
    return candidate !== undefined && expected !== undefined && candidate.body === expected.body;
  });
}
function matchIndentedWindow(block: BlockSearch, start: number, budget: number): WindowCheck {
  if (
    !probesMatchIndent(block, start) ||
    (block.includeFinalEnding && block.lines[start + block.size - 1]?.ending === "")
  ) {
    return { matched: false, remaining: budget };
  }
  const search = required(block.indentSearch);
  const content = required(block.indentContent);
  let remaining = budget;
  let delta: number | undefined;
  for (let offset = 0; offset < block.size; offset++) {
    remaining--;
    if (remaining < 0) {
      return { matched: false, remaining };
    }
    const step = nextIndentDelta(content[start + offset], search[offset], delta);
    if (!step.ok) {
      return { matched: false, remaining };
    }
    delta = step.delta;
  }
  return { matched: true, remaining };
}
function windowReplacement(block: BlockSearch, start: number): Replacement {
  const window = block.lines.slice(start, start + block.size);
  const first = required(window[0]);
  const last = required(window.at(-1));
  const ending = window.find((line) => line.ending !== "")?.ending;
  const local = block.replacement(
    ending === undefined || ending === "" ? block.fallbackEnding() : ending,
  );
  const text =
    block.search.insert !== undefined || !block.ignoreBaseIndent
      ? local
      : reindentReplacement(
          local,
          block.bodies,
          window.map((line) => line.body),
        );
  return toReplacement(
    {
      start: first.start,
      end: block.includeFinalEnding ? last.end : last.bodyEnd,
      text,
      line: first.number,
    },
    block.search.insert,
  );
}
function lineBlockMatches(
  content: string,
  search: EditSearch,
  lines: SearchLines,
  ignoreBaseIndent: boolean,
): Replacement[] | "budget-exceeded" {
  const bodies = lines.search.map((line) => line.body);
  return collectBlockMatches(content, search, {
    lines: lines.content,
    size: lines.search.length,
    ignoreBaseIndent,
    probeOffsets: selectProbeOffsets(bodies),
    bodies,
    normalizedSearch: ignoreBaseIndent ? undefined : bodies.map(normalizeLine),
    normalizedContent: ignoreBaseIndent
      ? undefined
      : lines.content.map((line) => normalizeLine(line.body)),
    indentSearch: ignoreBaseIndent ? bodies.map(prepareIndentLine) : undefined,
    indentContent: ignoreBaseIndent
      ? lines.content.map((line) => prepareIndentLine(line.body))
      : undefined,
    includeFinalEnding: hasFinalLineEnding(search.oldText),
    fallbackEnding: lazyLineEnding(content),
    search,
    replacement: convertedReplacements(search.newText),
  });
}
function projectedSize(
  contentLength: number,
  projectedLength: number,
  match: Replacement,
  search: EditSearch,
): number {
  const next =
    projectedLength +
    match.text.length -
    (search.insert === undefined ? match.matchEnd - match.matchStart : 0);
  const remainingShrink =
    search.applyAll && search.insert === undefined ? contentLength - match.matchEnd : 0;
  if (next - remainingShrink > search.maxResultLength) {
    throwExpansionError();
  }
  return next;
}
function collectBlockMatches(
  content: string,
  search: EditSearch,
  block: BlockSearch,
): Replacement[] | "budget-exceeded" {
  const matches: Replacement[] = [];
  let projectedLength = content.length;
  // all: true applies only non-overlapping windows, so only those count toward expansion.
  let countedEnd = 0;
  let remaining = MAX_NORMALIZED_LINE_COMPARISONS;
  for (let start = 0; start <= block.lines.length - block.size; start++) {
    const check = block.ignoreBaseIndent
      ? matchIndentedWindow(block, start, remaining)
      : matchNormalizedWindow(block, start, remaining);
    remaining = check.remaining;
    if (remaining < 0) {
      return "budget-exceeded";
    }
    if (!check.matched) {
      continue;
    }
    const match = windowReplacement(block, start);
    if (search.applyAll ? match.matchStart >= countedEnd : matches.length === 0) {
      projectedLength = projectedSize(content.length, projectedLength, match, search);
      countedEnd = match.matchEnd;
    }
    matches.push(match);
    assertMatchCount(matches.length, search.field ?? "oldText", true);
  }
  return matches;
}

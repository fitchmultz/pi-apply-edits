import { LISTED_MATCHES } from "./ambiguity.ts";
import {
  FUZZY_CONTENT_CHARS,
  FUZZY_PATTERN_BYTES,
  FUZZY_PATTERN_LINES,
  MAX_REPLACEMENTS,
  type EditSearch,
  type MatchResult,
  type Replacement,
  type InsertPosition,
  required,
} from "./contracts.ts";
import {
  prepareIndentLine,
  reindentReplacement,
  REPLACEMENT_TEXT_UNAVAILABLE,
  type PreparedIndentLine,
} from "./indentation.ts";
import {
  findOccurrences,
  splitLines,
  uniformLineEnding,
  convertLineEndings,
  lineNumbersAt,
  lineEndingsAt,
  normalizeLine,
  trimStartSpacesAndTabs,
  hasFinalLineEnding,
  lazyLineEnding,
  utf8ByteLength,
  type LineEnding,
  type TextLine,
} from "./text.ts";
import { applyReplacements, throwExpansionError } from "./replacements.ts";
import { CorrectionLines } from "./correction-lines.ts";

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
  if (/[\r\n]/.test(text) && uniformLineEnding(text) === undefined) {
    return () => text;
  }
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
function exactMatches(content: string, search: EditSearch, presence = false): Replacement[] {
  let matched = search.oldText;
  const limit = presence ? PRESENCE_LINE_LIMIT : MAX_REPLACEMENTS + 1;
  let offsets = findOccurrences(content, matched, limit);
  if (offsets.length === 0 && /[\r\n]/.test(matched)) {
    const ending = uniformLineEnding(content);
    const converted = ending === undefined ? matched : convertLineEndings(matched, ending);
    if (converted !== matched) {
      matched = converted;
      offsets = findOccurrences(content, matched, limit);
    }
  }
  if (offsets.length === 0) {
    return [];
  }
  if (!presence) {
    assertMatchCount(offsets.length, search.field ?? "oldText");
  }
  const lines = lineNumbersAt(content, offsets);
  if (presence) {
    return offsets.map((start, index) =>
      toReplacement({
        start,
        end: start + matched.length,
        text: "",
        line: lines[index] ?? 1,
      }),
    );
  }
  const endings = lineEndingsAt(
    content,
    search.insert === "after" ? offsets.map((start) => start + matched.length - 1) : offsets,
  );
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
  readonly content: CorrectionLines;
  readonly bodies: readonly string[];
  readonly probeOffsets: readonly number[];
  readonly candidates: readonly number[];
}
const NO_MATCH: MatchFailure = { strategy: "missing", correctionSkipped: false };
const CORRECTION_LIMIT: MatchFailure = { strategy: "missing", correctionSkipped: true };
const PRESENCE_LINE_LIMIT = 33;
// Caps worst-case inner verification on degenerate files where every window passes the
// 3-point prefilter (e.g. 50,000 identical indented lines with a 200-line search block =
// 10M comparisons without a guard; 2M finishes in ~15 ms while normal 250 KB+ files pass).
const MAX_NORMALIZED_LINE_COMPARISONS = 2_000_000;

/** Each ordered file plan owns its index. Exact-only plans never build one. */
export class MatchingDocument {
  private lines: CorrectionLines | undefined;
  text: string;

  constructor(text: string) {
    this.text = text;
  }

  apply(edits: readonly Replacement[], maxResultLength: number): void {
    const next = applyReplacements(this.text, edits, maxResultLength);
    this.lines = next.length <= FUZZY_CONTENT_CHARS ? this.lines?.update(next, edits) : undefined;
    this.text = next;
  }

  find(search: EditSearch): MatchAttempt {
    return this.findMatches(search, false);
  }

  /** Presence-only lookup for identical pairs: no reindent or replacement-count ceiling. */
  findPresence(oldText: string): MatchAttempt {
    return this.findMatches(
      {
        oldText,
        newText: "",
        applyAll: true,
        maxResultLength: Number.MAX_SAFE_INTEGER,
      },
      true,
    );
  }

  private findMatches(search: EditSearch, presence: boolean): MatchAttempt {
    const exact = exactMatches(this.text, search, presence);
    if (exact.length > 0) {
      return { strategy: "exact", replacements: exact };
    }
    if (
      this.text.length > FUZZY_CONTENT_CHARS ||
      search.oldText.length > FUZZY_PATTERN_BYTES ||
      utf8ByteLength(search.oldText) > FUZZY_PATTERN_BYTES
    ) {
      return CORRECTION_LIMIT;
    }
    const pattern = splitLines(search.oldText);
    if (pattern.length > FUZZY_PATTERN_LINES) {
      return CORRECTION_LIMIT;
    }
    this.lines ??= new CorrectionLines(this.text);
    if (this.lines.overBudget) {
      return CORRECTION_LIMIT;
    }
    const first = search.partialFirstLine === true ? 1 : 0;
    if (pattern.length === 0 || this.lines.length - first < pattern.length) {
      return NO_MATCH;
    }
    const bodies = pattern.map((line) => line.body);
    const probeOffsets = selectProbeOffsets(bodies);
    const probe = literalProbe(bodies, probeOffsets);
    const candidates = this.lines.candidates(probe, first, this.lines.length - pattern.length);
    return correctedMatch(
      this.text,
      search,
      {
        content: this.lines,
        bodies,
        probeOffsets,
        candidates,
      },
      presence,
    );
  }
}

function correctedMatch(
  content: string,
  search: EditSearch,
  lines: SearchLines,
  presence: boolean,
): MatchAttempt {
  const normalized = lineBlockMatches(content, search, lines, false, presence);
  if (normalized === "budget-exceeded") {
    return CORRECTION_LIMIT;
  }
  if (normalized.length > 0) {
    return { strategy: "normalized", replacements: normalized };
  }
  const indentation = lineBlockMatches(content, search, lines, true, presence);
  if (indentation === "budget-exceeded") {
    return CORRECTION_LIMIT;
  }
  if (indentation.length > 0) {
    return { strategy: "indent-normalized", replacements: indentation };
  }
  return NO_MATCH;
}
// Typography only produces spaces, quotes and hyphens. Every other literal
// inside a normalized probe must occur verbatim even after an indent shift.
// Restrict this filter to existing probes so it cannot bypass the work budget.
function literalProbe(bodies: readonly string[], offsets: readonly number[]) {
  let literal = "";
  let offset = 0;
  for (const index of offsets) {
    for (const part of normalizeLine(required(bodies[index])).split(/["' \t-]+/)) {
      if (part.length > literal.length) {
        literal = part;
        offset = index;
      }
    }
  }
  return { literal, offset, key: trimStartSpacesAndTabs(normalizeLine(required(bodies[offset]))) };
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
interface BlockSearch extends SearchLines {
  readonly size: number;
  readonly ignoreBaseIndent: boolean;
  readonly normalizedSearch?: readonly string[] | undefined;
  readonly indentSearch?: readonly PreparedIndentLine[] | undefined;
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
  for (const offset of block.probeOffsets) {
    if (block.content.at(start + offset).normalized !== search[offset]) {
      return { matched: false, remaining: budget };
    }
  }
  if (block.includeFinalEnding && block.content.line(start + block.size - 1).ending === "") {
    return { matched: false, remaining: budget };
  }
  let remaining = budget;
  for (let offset = 0; offset < block.size; offset++) {
    remaining--;
    if (remaining < 0) {
      return { matched: false, remaining };
    }
    if (block.content.at(start + offset).normalized !== search[offset]) {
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
  return block.probeOffsets.every((offset) => {
    const candidate = block.content.at(start + offset).indent;
    const expected = search[offset];
    return expected !== undefined && candidate.body === expected.body;
  });
}
function matchIndentedWindow(block: BlockSearch, start: number, budget: number): WindowCheck {
  if (
    !probesMatchIndent(block, start) ||
    (block.includeFinalEnding && block.content.line(start + block.size - 1).ending === "")
  ) {
    return { matched: false, remaining: budget };
  }
  const search = required(block.indentSearch);
  let remaining = budget;
  let delta: number | undefined;
  for (let offset = 0; offset < block.size; offset++) {
    remaining--;
    if (remaining < 0) {
      return { matched: false, remaining };
    }
    const step = nextIndentDelta(block.content.at(start + offset).indent, search[offset], delta);
    if (!step.ok) {
      return { matched: false, remaining };
    }
    delta = step.delta;
  }
  return { matched: true, remaining };
}
function windowReplacement(block: BlockSearch, match: Replacement, ambiguous = false): Replacement {
  const start = match.line - 1;
  const window = block.bodies.map((_, offset) => block.content.line(start + offset));
  const hasEnding = (line: TextLine): boolean => line.ending !== "";
  const ending = (
    block.search.insert === "after" ? window.findLast(hasEnding) : window.find(hasEnding)
  )?.ending;
  const local = block.replacement(
    ending === undefined || ending === "" ? block.fallbackEnding() : ending,
  );
  if (block.search.insert !== undefined || !block.ignoreBaseIndent) {
    return { ...match, text: local };
  }
  const bodies = window.map((line) => line.body);
  try {
    return { ...match, text: reindentReplacement(local, block.bodies, bodies) };
  } catch (error) {
    if (!ambiguous) {
      throw error;
    }
    const unavailable = { ...match, [REPLACEMENT_TEXT_UNAVAILABLE]: true };
    return unavailable;
  }
}
function lineBlockMatches(
  content: string,
  search: EditSearch,
  lines: SearchLines,
  ignoreBaseIndent: boolean,
  presence = false,
): Replacement[] | "budget-exceeded" {
  const { bodies } = lines;
  return collectBlockMatches(
    content,
    search,
    {
      ...lines,
      size: bodies.length,
      ignoreBaseIndent,
      normalizedSearch: ignoreBaseIndent ? undefined : bodies.map(normalizeLine),
      indentSearch: ignoreBaseIndent ? bodies.map(prepareIndentLine) : undefined,
      includeFinalEnding: hasFinalLineEnding(search.oldText),
      fallbackEnding: lazyLineEnding(content),
      search,
      replacement: convertedReplacements(search.newText),
    },
    presence,
  );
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

function fillSingleEditReplacements(
  block: BlockSearch,
  matches: Replacement[],
  contentLength: number,
): void {
  if (matches.length === 1) {
    const match = windowReplacement(block, required(matches[0]));
    projectedSize(contentLength, contentLength, match, block.search);
    matches[0] = match;
    return;
  }
  // Uniqueness is already settled. Only listed windows need optional retry recipes.
  for (let index = 0; index < Math.min(matches.length, LISTED_MATCHES); index++) {
    matches[index] = windowReplacement(block, required(matches[index]), true);
  }
}

function collectBlockMatches(
  content: string,
  search: EditSearch,
  block: BlockSearch,
  presence: boolean,
): Replacement[] | "budget-exceeded" {
  const matches: Replacement[] = [];
  let projectedLength = content.length;
  // all: true applies only non-overlapping windows, so only those count toward expansion.
  let countedEnd = 0;
  let remaining = MAX_NORMALIZED_LINE_COMPARISONS;
  for (const start of block.candidates) {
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
    const first = block.content.line(start);
    if (presence) {
      matches.push(
        toReplacement({
          start: first.start,
          end: first.start,
          text: "",
          line: first.number,
        }),
      );
      if (matches.length >= PRESENCE_LINE_LIMIT) {
        break;
      }
      continue;
    }
    const last = block.size === 1 ? first : block.content.line(start + block.size - 1);
    let match = toReplacement(
      {
        start: first.start,
        end: block.includeFinalEnding ? last.end : last.bodyEnd,
        text: "",
        line: first.number,
      },
      search.insert,
    );
    if (search.applyAll && first.start >= countedEnd) {
      match = windowReplacement(block, match);
      projectedLength = projectedSize(content.length, projectedLength, match, search);
      countedEnd = match.matchEnd;
    }
    matches.push(match);
    assertMatchCount(matches.length, search.field ?? "oldText", true);
  }
  if (!search.applyAll && !presence) {
    fillSingleEditReplacements(block, matches, content.length);
  }
  return matches;
}

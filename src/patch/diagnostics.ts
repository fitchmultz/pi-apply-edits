import {
  EXCERPT_LINES,
  EXCERPT_BYTES,
  focusedExcerpt,
  matchExcerpt,
  type MatchExcerpt,
  LISTED_MATCHES,
  distinguishingLines,
  renderExcerpt,
} from "../editing/ambiguity.ts";
import { MAX_REPORTED_FAILURES } from "../editing/contracts.ts";
import { failedMatchPercentage } from "../editing/similarity.ts";
import { utf8ByteLength } from "../editing/text.ts";
import { closestPatchWindow } from "./similarity.ts";

const NUMERIC_HEADER_HINT =
  "\nUnified-diff line numbers are not anchors. Use bare @@ with unique context or @@ followed by a literal source line.";
export const UNIFIED_DIFF_ANCHOR =
  /^-\d+(?:,\d+)?\p{White_Space}+\+\d+(?:,\d+)?\p{White_Space}*@@(?:\p{White_Space}+(\P{White_Space}.*)?)?$/u;
const DISTINCTIVE_ANCHOR = /[\p{L}\p{N}]/u;

export function trimWhitespace(text: string): string {
  return text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
}

interface EofNormalizationPass {
  readonly normalize: (text: string) => string;
}

function eofLinesAgree(
  actual: string,
  requested: string,
  passes: readonly EofNormalizationPass[],
): boolean {
  // Each diagnostic pass preserves equality from the narrower passes that precede it.
  const widest = passes.at(-1);
  return widest !== undefined && widest.normalize(actual) === widest.normalize(requested);
}

function normalizeBomBoundary(
  source: readonly string[],
  pattern: readonly string[],
  start: number,
  hasBom: boolean,
  passes: readonly EofNormalizationPass[],
): readonly string[] {
  const first = pattern[0];
  const sourceFirst = source[0];
  if (
    !hasBom ||
    start !== 0 ||
    first === undefined ||
    sourceFirst === undefined ||
    !first.startsWith("\uFEFF")
  ) {
    return pattern;
  }
  const stripped = first.slice(1);
  if (
    sourceFirst.startsWith("\uFEFF") &&
    (eofLinesAgree(sourceFirst, first, passes) || !eofLinesAgree(sourceFirst, stripped, passes))
  ) {
    return pattern;
  }
  return pattern.with(0, stripped);
}

function firstDifferingLine(
  actual: readonly string[],
  requested: readonly string[],
  passes: readonly EofNormalizationPass[],
): number {
  const passDiff = actual.findIndex((line, index) => {
    const expected = requested[index];
    return expected === undefined || !eofLinesAgree(line, expected, passes);
  });
  if (passDiff !== -1) {
    return passDiff;
  }
  if (actual.length < requested.length) {
    return actual.length;
  }
  const exactDiff = actual.findIndex((line, index) => line !== requested[index]);
  return exactDiff === -1 ? 0 : exactDiff;
}

export interface DiagnosticScope {
  /** Zero-based search start and one-based number of the last consumed line. */
  readonly start: number;
  readonly scopedChars: number;
  readonly eof: boolean;
  readonly kind: "anchor" | "context";
  /** One-based chunk number. */
  readonly chunk: number;
  readonly numericHeader?: boolean;
  readonly anchorHint?: {
    readonly stacked: boolean;
    readonly selects: (line: string, target: number) => boolean;
  };
}

interface MissingEvidence {
  readonly patternLimited: boolean;
  readonly scopeLimited: boolean;
  readonly earlierMatch: number | undefined;
  readonly passes: readonly EofNormalizationPass[];
  readonly hasBom: boolean;
}

interface NearestWindow {
  readonly excerpt: MatchExcerpt;
  readonly pattern: readonly string[];
  readonly sampled: boolean;
  readonly matchStart: number;
  readonly matchEnd: number;
  readonly score: number;
}

interface ClosestHint {
  readonly text: string;
  readonly complete: boolean;
}

const scopeLabel = (scope: DiagnosticScope): string => `${scope.kind} in chunk ${scope.chunk}`;

function trimTrailingEmpty(lines: readonly string[]): readonly string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") {
    end--;
  }
  return end === lines.length ? lines : lines.slice(0, end);
}

function canScanForSimilarity(sourceLength: number, scope: DiagnosticScope): boolean {
  return !scope.eof && sourceLength - scope.start > EXCERPT_LINES;
}

function findNearestScopeWindow(
  source: readonly string[],
  pattern: readonly string[],
  scope: DiagnosticScope,
  patternLimited: boolean,
  passes: readonly EofNormalizationPass[],
  hasBom: boolean,
): NearestWindow | undefined {
  const scopeLen = source.length - scope.start;
  if (patternLimited || !canScanForSimilarity(source.length, scope)) {
    return undefined;
  }
  const effective = trimTrailingEmpty(pattern);
  const windowLen = Math.min(effective.length, scopeLen);
  const scoringPattern = normalizeBomBoundary(source, effective, scope.start, hasBom, passes);
  const best = closestPatchWindow(
    source,
    effective,
    scope,
    scoringPattern === effective ? undefined : scoringPattern,
  );
  if (best === undefined) {
    return undefined;
  }
  const matchStart = best.start;
  const matchEnd = matchStart + windowLen;
  const actual = source.slice(matchStart, matchEnd);
  const compared = matchStart === 0 ? scoringPattern : effective;
  const rawExcerpt = matchExcerpt(actual, compared, best.score, best.sampled);
  const diff = firstDifferingLine(actual, compared, passes);
  let excerpt = rawExcerpt;
  if (rawExcerpt.diff !== diff) {
    excerpt = rawExcerpt.complete
      ? { ...rawExcerpt, diff }
      : focusedExcerpt(
          actual,
          compared,
          diff,
          best.score >= 0.85 ? 2 * EXCERPT_BYTES : EXCERPT_BYTES,
        );
  }
  return {
    excerpt,
    pattern: compared,
    matchStart,
    matchEnd,
    score: best.score,
    sampled: best.sampled,
  };
}
function focusWindow(actual: readonly string[], nearest: NearestWindow): MatchExcerpt {
  const { excerpt, pattern, sampled } = nearest;
  // Keep compact sampled suggestions contiguous so the caller can validate the heuristic.
  // For exhaustive long chunks, preserve the focused location and supply remaining lines
  // in source order when the full match fits, without repeating the window.
  return excerpt.complete &&
    !sampled &&
    actual.length > EXCERPT_LINES &&
    excerpt.diff >= EXCERPT_LINES
    ? focusedExcerpt(actual, pattern, excerpt.diff, 2 * EXCERPT_BYTES)
    : excerpt;
}
function closestHint(source: readonly string[], nearest: NearestWindow): ClosestHint {
  const { matchStart, matchEnd, score, excerpt, sampled } = nearest;
  const actual = source.slice(matchStart, matchEnd);
  const focus = focusWindow(actual, nearest);
  const start = matchStart + focus.start + 1;
  const end = matchStart + focus.end;
  const label = sampled ? "\nSampled search (not exhaustive)." : "";
  const before =
    excerpt.complete && focus.start > 0
      ? `\nPreceding lines ${matchStart + 1}-${start - 1}:\n${actual.slice(0, focus.start).join("\n")}`
      : "";
  const after =
    excerpt.complete && end < matchEnd
      ? `\nFollowing lines ${end + 1}-${matchEnd}:\n${actual.slice(focus.end).join("\n")}`
      : "";
  const range = focus.complete
    ? ""
    : `\n[Showing lines ${start}-${end} of matched lines ${matchStart + 1}-${matchEnd}.]`;
  const difference =
    excerpt.diff === matchEnd - matchStart && excerpt.diff < nearest.pattern.length
      ? `Source ended after line ${matchEnd}.`
      : `First difference at line ${matchStart + excerpt.diff + 1}.`;
  const diff = excerpt.complete ? "" : `\n[Excerpt truncated.] ${difference}`;
  return {
    text:
      label +
      before +
      `\nClosest match in scope (lines ${start}-${end}, ${failedMatchPercentage(score)}% similar):\n${focus.text}` +
      range +
      after +
      diff,
    complete: excerpt.complete && focus.complete,
  };
}
const afterPreceding = (scope: DiagnosticScope): boolean => scope.chunk > 1 || scope.start > 0;

const effectiveScopeStart = (
  sourceLength: number,
  patternLength: number,
  scope: DiagnosticScope,
): number => (scope.eof ? Math.max(scope.start, sourceLength - patternLength) : scope.start);

function emptyScopeHint(scope: DiagnosticScope): string {
  return afterPreceding(scope)
    ? "\nThe original-source search scope is empty after the preceding chunk/anchor: no original lines remain after that boundary."
    : "\nThe original-source search scope is empty.";
}

function eofTailContext(
  source: readonly string[],
  pattern: readonly string[],
  start: number,
  passes: readonly EofNormalizationPass[],
  hasBom: boolean,
): string {
  const actual = source.slice(start);
  const compared = normalizeBomBoundary(source, pattern, start, hasBom, passes);
  const firstDiff = actual.findIndex((line, index) => {
    const expected = compared[index];
    return expected === undefined || !eofLinesAgree(line, expected, passes);
  });
  const ended = firstDiff === -1;
  const diff = ended ? actual.length : firstDiff;
  const excerpt = focusedExcerpt(actual, compared, diff, EXCERPT_BYTES);
  const range = excerpt.complete
    ? ""
    : `\n[Showing lines ${start + excerpt.start + 1}-${start + excerpt.end} of original source lines ${start + 1}-${source.length}.]`;
  const clipped = excerpt.clipped ? "\n[Excerpt truncated.]" : "";
  const difference = ended
    ? `\nSource ended after line ${source.length}.`
    : `\nFirst difference at line ${start + diff + 1}.`;
  return `\nCurrent scoped context (at the tail):\n${excerpt.text}${range}${clipped}${difference}`;
}

function currentScope(
  source: readonly string[],
  pattern: readonly string[],
  scope: DiagnosticScope,
  closest: ClosestHint | undefined,
  passes: readonly EofNormalizationPass[],
  hasBom: boolean,
): string {
  const start = effectiveScopeStart(source.length, pattern.length, scope);
  if (start >= source.length) {
    return emptyScopeHint(scope);
  }
  const header = `\nSearch scope: original source lines ${start + 1}-${source.length}.`;
  if (closest !== undefined) {
    return header + closest.text;
  }
  if (scope.eof) {
    return header + eofTailContext(source, pattern, start, passes, hasBom);
  }
  return (
    header +
    `\nCurrent scoped context (first lines):\n${renderExcerpt(source, start, source.length).text}`
  );
}

function orderingHint(scope: DiagnosticScope, earlier: number | undefined, length: number): string {
  if (scope.chunk === 1) {
    return "";
  }
  const consumed =
    scope.start === 0
      ? "No original lines have been consumed."
      : `Last consumed original line: ${scope.start}.`;
  if (earlier !== undefined) {
    const last = earlier + length;
    const boundary = last === scope.start ? "through" : "before";
    const range = length === 1 ? `line ${last}` : `lines ${earlier + 1}-${last}`;
    return (
      `\n${consumed} Merge overlapping chunks or reorder them against the original file.` +
      `\nRequested text matched earlier in the original file at ${range} (${boundary} last consumed line ${scope.start}).`
    );
  }
  return `\n${consumed}`;
}

function sizeLimitSubject(patternLimited: boolean, scopeLimited: boolean): string {
  if (patternLimited && scopeLimited) {
    return "the requested text and remaining source scope exceed the corrected-matching size limits";
  }
  if (patternLimited) {
    return "the requested text exceeds the corrected-matching size limits";
  }
  return "the remaining source scope exceeds the corrected-matching size limits";
}

function sizeHint(patternLimited: boolean, scopeLimited: boolean, scanSkipped: boolean): string {
  if (!patternLimited && !scopeLimited) {
    return "";
  }
  const subject = sizeLimitSubject(patternLimited, scopeLimited);
  const scan = scanSkipped
    ? " The closest-match scan was also skipped because the requested text exceeds its size limit."
    : "";
  return `\nCorrected matching was skipped because ${subject}.${scan} Use exact context or narrow the search.`;
}

function missingLocation(scope: DiagnosticScope): string {
  if (scope.eof) {
    return " at end of file";
  }
  return afterPreceding(scope) ? " after the preceding chunk/anchor" : " in the original source";
}

function retryHint(scope: DiagnosticScope, emptyScope: boolean, completeClosest: boolean): string {
  if (emptyScope) {
    if (afterPreceding(scope)) {
      return "Adjust or remove the preceding anchor or chunk, or use an additions-only chunk to append.";
    }
    return "Check the target file, or use an additions-only chunk if appending.";
  }
  return completeClosest
    ? "Retry with the context above, adding distinguishing lines if it repeats."
    : "Re-read the target area and retry using exact context from the file.";
}

export interface ChunkError {
  readonly chunkNumber: number;
  readonly message: string;
  readonly needsAmbiguityHint?: true;
}

/** Keep excerpts separate from advice shared by all ambiguous chunks and files. */
export class AmbiguousPatchError extends Error {
  static readonly advice =
    "Add unique context above or below the intended match, or use a unique @@ anchor.";
  readonly evidence: string;
  constructor(evidence: string) {
    super(`${evidence}\n${AmbiguousPatchError.advice}`);
    this.evidence = evidence;
  }
}

export function chunkFailure(errors: readonly ChunkError[], total: number): Error {
  const ordered = errors.toSorted((left, right) => left.chunkNumber - right.chunkNumber);
  const limited = ordered.slice(0, MAX_REPORTED_FAILURES);
  const omitted = total - limited.length;
  const suffix =
    omitted > 0
      ? `\n\n(${omitted} additional chunk failure${omitted === 1 ? "" : "s"} omitted.)`
      : "";
  const message = `${limited.map((item) => item.message).join("\n\n")}${suffix}`;
  return limited.some((item) => item.needsAmbiguityHint === true)
    ? new AmbiguousPatchError(message)
    : new Error(message);
}

const wantsAnchorHint = (
  source: readonly string[],
  scope: DiagnosticScope,
  last: number,
  matchLength: number,
): boolean =>
  scope.chunk > 1 ||
  last + matchLength >= source.length ||
  /^\p{White_Space}*[})\]]/u.test(source[last] ?? "") ||
  source.slice(last, last + matchLength).every((line) => !DISTINCTIVE_ANCHOR.test(line));

/** An @@ header narrows the suffix, so it cannot by itself select an earlier hit. */
function anchorHint(
  source: readonly string[],
  candidates: readonly number[],
  scope: DiagnosticScope,
  matchLength: number,
): string {
  const last = candidates.at(-1);
  const hint = scope.anchorHint;
  if (
    hint === undefined ||
    last === undefined ||
    candidates.length > LISTED_MATCHES ||
    !wantsAnchorHint(source, scope, last, matchLength)
  ) {
    return "";
  }
  // The header must come at or after the penultimate hit start to exclude that hit.
  const previous = candidates.at(-2);
  const floor = Math.max(scope.start, previous ?? scope.start, last - EXCERPT_LINES);
  const action = hint.stacked ? "add after the existing @@ anchor" : "use";
  for (let index = last - 1; index >= floor; index--) {
    const line = source[index];
    if (uniqueAnchor(source, line, scope.start, index) && hint.selects(line, last)) {
      return `\nFor line ${last + 1}, ${action}:\n@@ ${line}`;
    }
  }
  return "";
}
function uniqueAnchor(
  source: readonly string[],
  line: string | undefined,
  scopeStart: number,
  index: number,
): line is string {
  return (
    line !== undefined &&
    line.length <= EXCERPT_BYTES &&
    DISTINCTIVE_ANCHOR.test(line) &&
    !UNIFIED_DIFF_ANCHOR.test(trimWhitespace(line)) &&
    utf8ByteLength(line) <= EXCERPT_BYTES &&
    source.indexOf(line, scopeStart) === index &&
    source.lastIndexOf(line) === index
  );
}

/** Failure evidence only: names the matches and never selects one. */
export function ambiguousPatchChunk(
  source: readonly string[],
  candidates: readonly number[],
  scope: DiagnosticScope,
  normalize: (line: string) => string,
  matchLength: number,
): ChunkError {
  const listed = candidates.slice(0, LISTED_MATCHES);
  const more = candidates.length - listed.length;
  const chunkNumber = scope.chunk;
  const header = `Ambiguous ${scopeLabel(scope)}: matches at lines ${listed.map((line) => line + 1).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
  if (scope.kind === "anchor" && scope.numericHeader === true) {
    return { chunkNumber, message: header + NUMERIC_HEADER_HINT };
  }
  const context = distinguishingLines({
    source,
    candidates,
    matchLength,
    start: scope.start,
    scopeDescription: `original source lines ${scope.start + 1}-${source.length}`,
    normalize,
  });
  const hint =
    scope.kind === "anchor"
      ? "\nUse bare @@ and include the repeated anchor plus a unique adjacent line as chunk context."
      : anchorHint(source, candidates, scope, matchLength);
  return {
    chunkNumber,
    message: `${header} Distinguishing context:\n${context}${hint}`,
    needsAmbiguityHint: true,
  };
}

/** Failure evidence only: never selects a replacement or widens the original-source scope. */
export function missingPatchMessage(
  source: readonly string[],
  pattern: readonly string[],
  scope: DiagnosticScope,
  { patternLimited, scopeLimited, earlierMatch, passes, hasBom }: MissingEvidence,
): string {
  const location = missingLocation(scope);
  const numeric = scope.numericHeader === true ? NUMERIC_HEADER_HINT : "";
  const nearest =
    scope.start < source.length
      ? findNearestScopeWindow(source, pattern, scope, patternLimited, passes, hasBom)
      : undefined;
  const closest = nearest === undefined ? undefined : closestHint(source, nearest);
  const request =
    nearest?.excerpt.complete === true && utf8ByteLength(nearest.excerpt.text) > EXCERPT_BYTES
      ? renderExcerpt(pattern, 0, pattern.length, EXCERPT_BYTES / 3)
      : renderExcerpt(pattern, 0, pattern.length);
  const emptyScope = effectiveScopeStart(source.length, pattern.length, scope) >= source.length;
  const scanSkipped = patternLimited && canScanForSimilarity(source.length, scope);
  const retry = retryHint(scope, emptyScope, closest?.complete === true);
  return (
    `Could not find ${scopeLabel(scope)}${location}.` +
    numeric +
    orderingHint(scope, earlierMatch, pattern.length) +
    sizeHint(patternLimited, scopeLimited, scanSkipped) +
    `\nRequested text:\n${request.text}` +
    currentScope(source, pattern, scope, closest, passes, hasBom) +
    `\n${retry}`
  );
}

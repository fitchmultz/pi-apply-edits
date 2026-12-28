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
export const UNIFIED_DIFF_ANCHOR = /^-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s*@@(?:\s+(\S.*)?)?$/;
const DISTINCTIVE_ANCHOR = /[\p{L}\p{N}]/u;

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
  readonly sizeLimited: boolean;
  readonly earlierMatch: number | undefined;
}

interface NearestWindow {
  readonly excerpt: MatchExcerpt;
  readonly sampled: boolean;
  readonly matchStart: number;
  readonly matchEnd: number;
  readonly score: number;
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
  sizeLimited: boolean,
): NearestWindow | undefined {
  const scopeLen = source.length - scope.start;
  if (sizeLimited || !canScanForSimilarity(source.length, scope)) {
    return undefined;
  }
  const effective = trimTrailingEmpty(pattern);
  const windowLen = Math.min(effective.length, scopeLen);
  const best = closestPatchWindow(source, effective, scope);
  if (best === undefined) {
    return undefined;
  }
  const matchStart = best.start;
  const matchEnd = matchStart + windowLen;
  const actual = source.slice(matchStart, matchEnd);
  const excerpt = matchExcerpt(actual, effective, best.score);
  return { excerpt, matchStart, matchEnd, score: best.score, sampled: best.sampled };
}
function focusWindow(
  actual: readonly string[],
  pattern: readonly string[],
  nearest: NearestWindow,
): MatchExcerpt {
  const { excerpt, sampled } = nearest;
  // Preserve the focused location for long chunks. Supply any remaining lines
  // in source order when the full match fits, without repeating the window.
  return excerpt.complete &&
    actual.length > EXCERPT_LINES &&
    (sampled || excerpt.diff >= EXCERPT_LINES)
    ? focusedExcerpt(actual, pattern, excerpt.diff, 2 * EXCERPT_BYTES)
    : excerpt;
}
function closestHint(
  source: readonly string[],
  pattern: readonly string[],
  nearest: NearestWindow,
): string {
  const { matchStart, matchEnd, score, excerpt, sampled } = nearest;
  const actual = source.slice(matchStart, matchEnd);
  const focus = focusWindow(actual, pattern, nearest);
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
  const diff = excerpt.complete
    ? ""
    : `\n[Excerpt truncated.] First difference at line ${matchStart + excerpt.diff + 1}.`;
  return (
    label +
    before +
    `\nClosest match in scope (lines ${start}-${end}, ${failedMatchPercentage(score)}% similar):\n${focus.text}` +
    range +
    after +
    diff
  );
}
function currentScope(
  source: readonly string[],
  pattern: readonly string[],
  scope: DiagnosticScope,
  nearest: NearestWindow | undefined,
): string {
  const start = scope.eof ? Math.max(scope.start, source.length - pattern.length) : scope.start;
  if (start >= source.length) {
    return "\nThe original-source search scope is empty after the preceding chunk/anchor.";
  }
  const header = `\nSearch scope: original source lines ${start + 1}-${source.length}.`;
  if (nearest !== undefined) {
    return header + closestHint(source, pattern, nearest);
  }
  const location = scope.eof ? "at the tail" : "first lines";
  return (
    header +
    `\nCurrent scoped context (${location}):\n${renderExcerpt(source, start, source.length).text}`
  );
}

function orderingHint(
  scope: DiagnosticScope,
  earlier: number | undefined,
  length: number,
  hasClosestInScope: boolean,
): string {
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
  if (!hasClosestInScope) {
    return `\n${consumed} Merge overlapping chunks or reorder them against the original file.`;
  }
  return `\n${consumed}`;
}

function sizeHint(sourceLength: number, scope: DiagnosticScope, sizeLimited: boolean): string {
  if (!sizeLimited) {
    return "";
  }
  const scan = canScanForSimilarity(sourceLength, scope)
    ? " The closest-match scan was also skipped for the same reason."
    : "";
  return `\nCorrected matching was skipped because its size limits were exceeded for the requested text.${scan} Use exact context or narrow the search.`;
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
  /^\s*[})\]]/.test(source[last] ?? "") ||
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
  // The header must come after the penultimate hit to leave only the last hit in scope.
  const previous = candidates.at(-2);
  const floor = Math.max(
    scope.start,
    previous === undefined ? scope.start : previous + matchLength,
    last - EXCERPT_LINES,
  );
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
    DISTINCTIVE_ANCHOR.test(line) &&
    !UNIFIED_DIFF_ANCHOR.test(line.trim()) &&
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
    message: `${header} Context above:\n${context}${hint}`,
    needsAmbiguityHint: true,
  };
}

/** Failure evidence only: never selects a replacement or widens the original-source scope. */
export function missingPatchMessage(
  source: readonly string[],
  pattern: readonly string[],
  scope: DiagnosticScope,
  { sizeLimited, earlierMatch }: MissingEvidence,
): string {
  const location = scope.eof ? " at end of file" : " after the preceding chunk/anchor";
  const numeric = scope.numericHeader === true ? NUMERIC_HEADER_HINT : "";
  const nearest =
    scope.start < source.length
      ? findNearestScopeWindow(source, pattern, scope, sizeLimited)
      : undefined;
  const request =
    nearest?.excerpt.complete === true && utf8ByteLength(nearest.excerpt.text) > EXCERPT_BYTES
      ? renderExcerpt(pattern, 0, pattern.length, EXCERPT_BYTES / 3)
      : renderExcerpt(pattern, 0, pattern.length);
  const retry =
    nearest?.excerpt.complete === true
      ? "Retry with the current, unique context above."
      : "Re-read the scoped source and retry with current, unique context.";
  return (
    `Could not find ${scopeLabel(scope)}${location}.` +
    numeric +
    orderingHint(scope, earlierMatch, pattern.length, nearest !== undefined) +
    sizeHint(source.length, scope, sizeLimited) +
    `\nRequested text:\n${request.text}` +
    currentScope(source, pattern, scope, nearest) +
    `\n${retry}`
  );
}

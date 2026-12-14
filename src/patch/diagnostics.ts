import {
  EXCERPT_LINES,
  LISTED_MATCHES,
  distinguishingLinesAbove,
  renderExcerpt,
} from "../editing/ambiguity.ts";
import { MAX_REPORTED_FAILURES } from "../editing/contracts.ts";
import { failedMatchPercentage } from "../editing/similarity.ts";
import { closestPatchWindow } from "./similarity.ts";

const NUMERIC_HEADER_HINT =
  "\nUnified-diff line numbers are not anchors. Use bare @@ with unique context or @@ followed by a literal source line.";

export interface DiagnosticScope {
  /** Zero-based search start and one-based number of the last consumed line. */
  readonly start: number;
  readonly scopedChars: number;
  readonly eof: boolean;
  readonly kind: "anchor" | "context";
  /** One-based chunk number. */
  readonly chunk: number;
  readonly numericHeader?: boolean;
}

interface MissingEvidence {
  readonly sizeLimited: boolean;
  readonly earlierMatch: number | undefined;
}

interface NearestWindow {
  readonly start: number;
  readonly end: number;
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

function firstDifferingOffset(
  source: readonly string[],
  pattern: readonly string[],
  matchStart: number,
  windowLen: number,
): number {
  for (let offset = 0; offset < windowLen; offset++) {
    if ((source[matchStart + offset] ?? "") !== (pattern[offset] ?? "")) {
      return offset;
    }
  }
  return 0;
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
  if (windowLen <= EXCERPT_LINES) {
    return { start: matchStart, end: matchEnd, matchStart, matchEnd, score: best.score };
  }
  const diff = firstDifferingOffset(source, effective, matchStart, windowLen);
  const start = matchStart + Math.max(0, Math.min(diff - 2, windowLen - EXCERPT_LINES));
  return { start, end: start + EXCERPT_LINES, matchStart, matchEnd, score: best.score };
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
    const excerpt = renderExcerpt(source, nearest.start, nearest.end);
    const partial =
      !excerpt.truncated && nearest.matchEnd - nearest.matchStart > nearest.end - nearest.start
        ? `\n[Showing lines ${nearest.start + 1}-${nearest.end} of matched lines ${nearest.matchStart + 1}-${nearest.matchEnd}.]`
        : "";
    return (
      header +
      `\nClosest match in scope (lines ${nearest.start + 1}-${nearest.end}, ${failedMatchPercentage(nearest.score)}% similar):\n` +
      excerpt.text +
      partial
    );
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

/** Failure evidence only: names the matches and never selects one. */
export function ambiguousPatchChunk(
  source: readonly string[],
  candidates: readonly number[],
  scope: DiagnosticScope,
  normalize: (line: string) => string,
): ChunkError {
  const listed = candidates.slice(0, LISTED_MATCHES);
  const more = candidates.length - listed.length;
  const chunkNumber = scope.chunk;
  const header = `Ambiguous ${scopeLabel(scope)}: matches at lines ${listed.map((line) => line + 1).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
  if (scope.kind === "anchor") {
    if (scope.numericHeader === true) {
      return { chunkNumber, message: header + NUMERIC_HEADER_HINT };
    }
    return { chunkNumber, message: header, needsAmbiguityHint: true };
  }
  const above = distinguishingLinesAbove({
    source,
    candidates,
    start: scope.start,
    scopeDescription: `original source lines ${scope.start + 1}-${source.length}`,
    normalize,
  });
  return { chunkNumber, message: `${header} Context above:\n${above}`, needsAmbiguityHint: true };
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
  return (
    `Could not find ${scopeLabel(scope)}${location}.` +
    numeric +
    orderingHint(scope, earlierMatch, pattern.length, nearest !== undefined) +
    sizeHint(source.length, scope, sizeLimited) +
    `\nRequested text:\n${renderExcerpt(pattern, 0, pattern.length).text}` +
    currentScope(source, pattern, scope, nearest) +
    "\nRe-read the scoped source and retry with current, unique context."
  );
}

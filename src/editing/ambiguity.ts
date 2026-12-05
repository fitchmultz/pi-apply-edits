import type { MatchResult, Replacement } from "./contracts.ts";
import { relativeIndentation } from "./indentation.ts";
import { EDIT_DIAGNOSTIC_WORK } from "./similarity.ts";
import { findOccurrences, lineStartAt, normalizeLine, splitLines, truncateUtf8 } from "./text.ts";

// Measured on 278 real ambiguous refusals: 80% match at most four places, and in 93% the
// first two matches differ within three lines above them. Go as far as one excerpt can show.
export const LISTED_MATCHES = 4;
export const EXCERPT_LINES = 8;
const EXCERPT_BYTES = 1_200;

export function renderExcerpt(
  lines: readonly string[],
  start: number,
  end: number,
): { readonly text: string; readonly truncated: boolean } {
  const selected = lines.slice(start, Math.min(end, start + EXCERPT_LINES));
  const pieces = selected.map((line) => truncateUtf8(line, EXCERPT_BYTES));
  const excerpt = truncateUtf8(pieces.map((piece) => piece.text).join("\n"), EXCERPT_BYTES);
  const truncated =
    end - start > selected.length || pieces.some((piece) => piece.truncated) || excerpt.truncated;
  return {
    text: `${excerpt.text}${truncated ? "\n[Excerpt truncated.]" : ""}`,
    truncated,
  };
}

interface AmbiguousMatches {
  readonly source: readonly string[];
  /** Zero-based first lines of every match, ascending. */
  readonly candidates: readonly number[];
  readonly start: number;
  readonly scopeDescription: string;
  readonly normalize: (line: string, matchIndex: number) => string;
}

function patchLinesAgree(
  matches: AmbiguousMatches,
  first: number,
  second: number,
  depth: number,
): boolean {
  const { source, start, normalize, candidates } = matches;
  const above = (candidates[first] ?? start) - depth - 1;
  const otherAbove = (candidates[second] ?? start) - depth - 1;
  return (
    above >= start &&
    otherAbove >= start &&
    normalize(source[above] ?? "", first) === normalize(source[otherAbove] ?? "", second)
  );
}

/** Longest shared run of lines directly above this match and any other. */
function sharedDepth(
  count: number,
  index: number,
  agree: (other: number, depth: number) => boolean,
): number {
  let shared = 0;
  for (let other = 0; other < count && shared < EXCERPT_LINES; other++) {
    if (other === index) {
      continue;
    }
    let depth = 0;
    while (depth < EXCERPT_LINES && agree(other, depth)) {
      depth++;
    }
    shared = Math.max(shared, depth);
  }
  return shared;
}

/** The fewest lines above a match that, added to the context, leave it as the only match. */
function uniqueLinesAbove(matches: AmbiguousMatches, candidate: number, index: number): string {
  const shared = sharedDepth(matches.candidates.length, index, (other, depth) =>
    patchLinesAgree(matches, index, other, depth),
  );
  const first = candidate - shared - 1;
  if (first < matches.start) {
    return `Line ${candidate + 1}: nothing unique above it inside the search scope (${matches.scopeDescription}).`;
  }
  if (shared === EXCERPT_LINES) {
    return `Line ${candidate + 1}: nothing unique within ${EXCERPT_LINES} lines above it.`;
  }
  const range = shared === 0 ? `line ${candidate}` : `lines ${first + 1}-${candidate}`;
  return `Above line ${candidate + 1} (${range}):\n${renderExcerpt(matches.source, first, candidate).text}`;
}

export function distinguishingLinesAbove(matches: AmbiguousMatches): string {
  const listed = matches.candidates.slice(0, LISTED_MATCHES);
  return (
    "Lines above each match that make it unique:\n" +
    listed.map((candidate, index) => uniqueLinesAbove(matches, candidate, index)).join("\n")
  );
}

export type AmbiguityMode = "replace" | "endText" | "insert-before" | "insert-after";

interface TargetedScope {
  readonly content: string;
  readonly offset: number;
  readonly prefixLimit: number;
  readonly mode: AmbiguityMode;
}

/** Nearest physical line first, followed by at most eight whole lines above it. */
function contextStarts(scope: TargetedScope, offset: number): number[] {
  const floor = Math.max(scope.offset, offset - scope.prefixLimit);
  const starts: number[] = [];
  for (let cursor = offset; cursor >= floor && starts.length <= EXCERPT_LINES;) {
    const start = lineStartAt(scope.content, cursor, floor);
    if (start === undefined) {
      break;
    }
    starts.push(start);
    cursor = start - 1;
  }
  return starts;
}

function normalizedContext(
  scope: TargetedScope,
  candidate: Replacement,
  strategy: MatchResult["strategy"],
): string[] {
  const starts = contextStarts(scope, candidate.matchStart);
  const first = starts.at(-1) ?? candidate.matchStart;
  const lineStart = starts[0] ?? candidate.matchStart;
  const above = splitLines(scope.content.slice(first, lineStart));
  const normalize =
    strategy === "indent-normalized"
      ? relativeIndentation(
          splitLines(scope.content.slice(candidate.matchStart, candidate.matchEnd)).map(
            (line) => line.body,
          ),
        )
      : normalizeLine;
  return above.reverse().map((line) => normalize(line.body));
}

function uniqueExactPrefix(
  scope: TargetedScope,
  match: MatchResult,
  item: Replacement,
  prefix: string,
): boolean {
  // Every occurrence of the extended anchor ends in the original exact anchor. The
  // matcher already found all its offsets, including overlapping and line-ending retries.
  return !match.replacements.some((other) => {
    const start = other.matchStart - prefix.length;
    return other !== item && start >= scope.offset && scope.content.startsWith(prefix, start);
  });
}

function verifiedAnchor(
  scope: TargetedScope,
  match: MatchResult,
  item: Replacement,
  start: number,
): string | undefined {
  if (start === item.matchStart || item.matchEnd - start > EXCERPT_BYTES) {
    return undefined;
  }
  const anchor = scope.content.slice(start, item.matchEnd);
  const prefix = scope.content.slice(start, item.matchStart);
  // Corrected hits don't enumerate substring matches. Verify the exact retry
  // in the original scope, which is already size-limited for correction.
  const unique =
    match.strategy === "exact"
      ? uniqueExactPrefix(scope, match, item, prefix)
      : findOccurrences(scope.content.slice(scope.offset), anchor, 2).length === 1;
  const encoded = JSON.stringify(anchor);
  return unique && Buffer.byteLength(encoded) <= EXCERPT_BYTES ? encoded : undefined;
}

function targetedHint(
  scope: TargetedScope,
  match: MatchResult,
  item: Replacement,
  minimumDepth: number,
): string {
  const starts = contextStarts(scope, item.matchStart);
  for (const [depth, start] of starts.entries()) {
    if (depth < minimumDepth) {
      continue;
    }
    const anchor = verifiedAnchor(scope, match, item, start);
    if (anchor !== undefined) {
      const prefix = scope.content.slice(start, item.matchStart).replace(/(?:\r\n|\n|\r)$/, "");
      const heading =
        depth === 0
          ? `Before the match on line ${item.line}`
          : `Above line ${item.line} (${depth === 1 ? `line ${item.line - 1}` : `lines ${item.line - depth}-${item.line - 1}`})`;
      if (scope.mode === "insert-before") {
        const rawPrefix = JSON.stringify(scope.content.slice(start, item.matchStart));
        const matched = JSON.stringify(scope.content.slice(item.matchStart, item.matchEnd));
        return `${heading}:\n${prefix}\nUnique snippet for line ${item.line}: ${anchor} (prefix ${rawPrefix} + matched ${matched})`;
      }
      return `${heading}:\n${prefix}\nRetry for line ${item.line}: ${anchor}`;
    }
  }
  return starts.length <= EXCERPT_LINES
    ? `Line ${item.line}: nothing unique above it inside the search scope within the excerpt budget.`
    : `Line ${item.line}: nothing unique within ${EXCERPT_LINES} lines above it.`;
}

function ambiguityGuidance(mode: AmbiguityMode): string {
  switch (mode) {
    case "endText":
      return "Distinguishing context. Use a retry string as endText without changing newText:";
    case "insert-after":
      return 'Distinguishing context. Use a retry string as oldText with insert: "after" without changing newText:';
    case "insert-before":
      return 'Distinguishing context. Prepending context to insert: "before" moves the insertion point before the added prefix; omit insert and replace a unique snippet below with prefix + newText + matched source text instead:';
    case "replace":
      return "Distinguishing context. Use a retry string as oldText and keep the added prefix in newText:";
  }
}

export function targetedAmbiguity(
  content: string,
  match: MatchResult,
  offset: number,
  mode: AmbiguityMode,
): string {
  const listed = match.replacements.slice(0, LISTED_MATCHES);
  const more = match.replacements.length - listed.length;
  // Bound prefix comparisons and line scanning even when the matcher reports thousands of hits.
  const comparisons = listed.length * (EXCERPT_LINES + 1) * match.replacements.length;
  const prefixLimit = Math.min(EXCERPT_BYTES, Math.floor(EDIT_DIAGNOSTIC_WORK / comparisons));
  const scope = { content, offset, prefixLimit, mode };
  const context =
    match.strategy === "exact"
      ? []
      : match.replacements.map((item) => normalizedContext(scope, item, match.strategy));
  const hints = listed.map((item, index) => {
    const lines = context[index];
    const minimumDepth =
      lines === undefined
        ? 0
        : sharedDepth(
            context.length,
            index,
            (other, depth) => depth < lines.length && lines[depth] === context[other]?.[depth],
          ) + 1;
    return targetedHint(scope, match, item, minimumDepth);
  });
  return (
    `\n${ambiguityGuidance(mode)}\n${hints.join("\n")}` +
    (more > 0 ? `\n${more} more matches not shown.` : "")
  );
}

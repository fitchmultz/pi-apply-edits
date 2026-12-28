import type { MatchResult, Replacement } from "./contracts.ts";
import { relativeIndentation } from "./indentation.ts";
import { EDIT_DIAGNOSTIC_WORK } from "./similarity.ts";
import {
  findOccurrences,
  lineStartAt,
  normalizeLine,
  splitLines,
  truncateUtf8,
  utf8ByteLength,
} from "./text.ts";

// Measured on 278 real ambiguous refusals: 80% match at most four places, and in 93% the
// first two matches differ within three lines above them. Go as far as one excerpt can show.
export const LISTED_MATCHES = 4;
export const EXCERPT_LINES = 8;
export const EXCERPT_BYTES = 1_200;

export interface MatchExcerpt {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly diff: number;
  readonly clipped: boolean;
  readonly complete: boolean;
}

/** Offsets are relative to the matched block. Prioritize the drift over a long shared prefix. */
export function matchExcerpt(
  actual: readonly string[],
  requested: readonly string[],
  score: number,
  sampled = false,
): MatchExcerpt {
  const diff = Math.max(
    0,
    actual.findIndex((line, index) => line !== requested[index]),
  );
  const text = actual.join("\n");
  const bytes = utf8ByteLength(text);
  const expanded = score >= 0.9 && actual.length <= 2 * EXCERPT_LINES && bytes <= 2 * EXCERPT_BYTES;
  // Keep compact sampled suggestions intact so the caller can validate the heuristic.
  if (expanded || ((sampled || actual.length <= EXCERPT_LINES) && bytes <= EXCERPT_BYTES)) {
    return { text, start: 0, end: actual.length, diff, clipped: false, complete: true };
  }
  return focusedExcerpt(actual, requested, diff, score >= 0.85 ? 2 * EXCERPT_BYTES : EXCERPT_BYTES);
}

export function focusedExcerpt(
  actual: readonly string[],
  requested: readonly string[],
  diff: number,
  bytes: number,
): MatchExcerpt {
  let start = Math.max(0, Math.min(diff - 2, actual.length - EXCERPT_LINES));
  const limit = Math.min(actual.length, start + EXCERPT_LINES);
  while (start < diff && utf8ByteLength(actual.slice(start, diff + 3).join("\n")) > bytes) {
    start++;
  }
  const line = actual[diff] ?? "";
  const longLine = utf8ByteLength(line) > bytes;
  const excerpt = longLine
    ? driftSlice(line, requested[diff] ?? "", bytes)
    : truncateUtf8(actual.slice(start, limit).join("\n"), bytes);
  const end = start + excerpt.text.split("\n").length;
  return {
    text: excerpt.text,
    start,
    end,
    diff,
    clipped: excerpt.truncated || longLine,
    complete: !longLine && !excerpt.truncated && start === 0 && end === actual.length,
  };
}

export function driftSlice(
  line: string,
  requested: string,
  bytes: number,
): { readonly text: string; readonly truncated: boolean } {
  let index = 0;
  while (index < line.length && line[index] === requested[index]) {
    index++;
  }
  // Leave room for even four-byte characters on each side of the differing character.
  let start = Math.max(0, index - Math.floor(bytes / 8));
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(line[start] ?? "")) {
    start--;
  }
  return truncateUtf8(start === 0 ? line : `…${line.slice(start)}`, bytes);
}

export function renderExcerpt(
  lines: readonly string[],
  start: number,
  end: number,
  bytes = EXCERPT_BYTES,
): { readonly text: string; readonly truncated: boolean } {
  const selected = lines.slice(start, Math.min(end, start + EXCERPT_LINES));
  const pieces = selected.map((line) => truncateUtf8(line, bytes));
  const excerpt = truncateUtf8(pieces.map((piece) => piece.text).join("\n"), bytes);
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
  readonly matchLength: number;
  readonly start: number;
  readonly scopeDescription: string;
  readonly normalize: (line: string, matchIndex: number) => string;
}

function patchLinesAgree(
  matches: AmbiguousMatches,
  first: number,
  second: number,
  delta: number,
): boolean {
  const { source, start, normalize, candidates } = matches;
  const line = (candidates[first] ?? start) + delta;
  const other = (candidates[second] ?? start) + delta;
  return (
    line >= start &&
    other >= start &&
    line < source.length &&
    other < source.length &&
    normalize(source[line] ?? "", first) === normalize(source[other] ?? "", second)
  );
}

/** Longest shared run of adjacent lines between this match and any other. */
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

function uniqueLinesAbove(matches: AmbiguousMatches, candidate: number, shared: number): string {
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

function uniqueLinesBelow(
  matches: AmbiguousMatches,
  candidate: number,
  index: number,
): string | undefined {
  const after = candidate + matches.matchLength;
  const shared = sharedDepth(matches.candidates.length, index, (other, depth) =>
    patchLinesAgree(matches, index, other, matches.matchLength + depth),
  );
  const last = after + shared;
  if (shared === EXCERPT_LINES || last >= matches.source.length) {
    return;
  }
  const matched =
    matches.matchLength === 1 ? `line ${candidate + 1}` : `lines ${candidate + 1}-${after}`;
  const range = shared === 0 ? `line ${last + 1}` : `lines ${after + 1}-${last + 1}`;
  return `Below ${matched} (${range}):\n${renderExcerpt(matches.source, after, last + 1).text}`;
}

export function distinguishingLines(matches: AmbiguousMatches): string {
  const listed = matches.candidates.slice(0, LISTED_MATCHES);
  const above: string[] = [];
  const below: string[] = [];
  for (const [index, candidate] of listed.entries()) {
    const shared = sharedDepth(matches.candidates.length, index, (other, depth) =>
      patchLinesAgree(matches, index, other, -depth - 1),
    );
    above.push(uniqueLinesAbove(matches, candidate, shared));
    if (shared === EXCERPT_LINES || candidate - shared <= matches.start) {
      const hint = uniqueLinesBelow(matches, candidate, index);
      if (hint !== undefined) {
        below.push(hint);
      }
    }
  }
  return [...above, ...below].join("\n");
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

function uniqueExactContext(
  scope: TargetedScope,
  match: MatchResult,
  item: Replacement,
  extra: string,
  trailing: boolean,
): boolean {
  // Every occurrence of the extended anchor contains the original exact anchor. The
  // matcher already found all its offsets, including overlapping and line-ending retries.
  return !match.replacements.some((other) => {
    const start = trailing ? other.matchEnd : other.matchStart - extra.length;
    return other !== item && start >= scope.offset && scope.content.startsWith(extra, start);
  });
}

function verifiedAnchor(
  scope: TargetedScope,
  match: MatchResult,
  item: Replacement,
  start: number,
  end = item.matchEnd,
): string | undefined {
  if ((start === item.matchStart && end === item.matchEnd) || end - start > EXCERPT_BYTES) {
    return undefined;
  }
  const anchor = scope.content.slice(start, end);
  const trailing = end > item.matchEnd;
  const extra = trailing
    ? scope.content.slice(item.matchEnd, end)
    : scope.content.slice(start, item.matchStart);
  // Corrected hits don't enumerate substring matches. Verify the exact retry
  // in the original scope, which is already size-limited for correction.
  const unique =
    match.strategy === "exact"
      ? uniqueExactContext(scope, match, item, extra, trailing)
      : findOccurrences(scope.content.slice(scope.offset), anchor, 2).length === 1;
  const encoded = JSON.stringify(anchor);
  return unique && utf8ByteLength(encoded) <= EXCERPT_BYTES ? encoded : undefined;
}

function suffixAnchor(
  scope: TargetedScope,
  match: MatchResult,
  item: Replacement,
): string | undefined {
  const limit = Math.min(item.matchEnd + scope.prefixLimit, scope.content.length);
  const lines = splitLines(scope.content.slice(item.matchEnd, limit));
  const inline = lineStartAt(scope.content, item.matchEnd, item.matchEnd) === undefined;
  for (const line of lines.slice(0, EXCERPT_LINES + Number(inline))) {
    const end = item.matchEnd + line.bodyEnd;
    if (line.bodyEnd === 0 || (end === limit && limit < scope.content.length)) {
      continue;
    }
    const anchor = verifiedAnchor(scope, match, item, item.matchStart, end);
    if (anchor !== undefined) {
      return anchor;
    }
  }
  return;
}

function prefixHint(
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
      return formatPrefix(scope.mode, item.line, depth, prefix, anchor);
    }
  }
  return missingPrefix(scope, match, item, starts.length);
}

function formatPrefix(
  mode: AmbiguityMode,
  line: number,
  depth: number,
  prefix: string,
  anchor: string,
): string {
  const heading =
    depth === 0
      ? `Before the match on line ${line}`
      : `Above line ${line} (${depth === 1 ? `line ${line - 1}` : `lines ${line - depth}-${line - 1}`})`;
  if (mode === "insert-before") {
    return `${heading}:\n${prefix}`;
  }
  const retry = `Retry for line ${line}: ${anchor}`;
  return depth === 0 || utf8ByteLength(prefix) + utf8ByteLength(anchor) > EXCERPT_BYTES
    ? retry
    : `${heading}:\n${prefix}\n${retry}`;
}

function missingPrefix(
  scope: TargetedScope,
  match: MatchResult,
  item: Replacement,
  count: number,
): string {
  const missing =
    count <= EXCERPT_LINES
      ? `Line ${item.line}: nothing unique above it inside the search scope within the excerpt budget.`
      : `Line ${item.line}: nothing unique within ${EXCERPT_LINES} lines above it.`;
  if (scope.mode === "insert-before") {
    return missing;
  }
  const anchor = suffixAnchor(scope, match, item);
  if (anchor === undefined) {
    return missing;
  }
  if (scope.mode === "replace") {
    return `${missing}\nSuffix retry for line ${item.line} (preserve suffix in plain replacements): ${anchor}`;
  }
  // A suffix would shift a range end or an insert-after position.
  return `${missing}\nContext for line ${item.line} (not a retry string): ${anchor}`;
}

function ambiguityGuidance(mode: AmbiguityMode): string {
  switch (mode) {
    case "endText":
      return "Use a retry string as endText without changing newText:";
    case "insert-after":
      return 'Use a retry string as oldText with insert: "after" without changing newText:';
    case "insert-before":
      return 'Prepending context to insert: "before" would move the insertion point before the added prefix; add trailing context after oldText instead, or use a plain replacement or apply_patch:';
    case "replace":
      return "Use a retry string as oldText and keep the added prefix in newText:";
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
  const comparisons = listed.length * (EXCERPT_LINES + 1) * match.replacements.length * 2;
  const prefixLimit = Math.min(EXCERPT_BYTES, Math.floor(EDIT_DIAGNOSTIC_WORK / comparisons));
  const scope = { content, offset, prefixLimit, mode };
  const context =
    match.strategy === "exact"
      ? []
      : match.replacements.map((item) => normalizedContext(scope, item, match.strategy));
  const suffixes =
    mode === "insert-before" ? listed.map((item) => suffixAnchor(scope, match, item)) : [];
  const suffixOnly = suffixes.length > 0 && suffixes.every((anchor) => anchor !== undefined);
  const hints = listed.map((item, index) => {
    const suffix = suffixes[index];
    if (suffixOnly && suffix !== undefined) {
      return `Retry for line ${item.line}: ${suffix}`;
    }
    const lines = context[index];
    const minimumDepth =
      lines === undefined
        ? 0
        : sharedDepth(
            context.length,
            index,
            (other, depth) => depth < lines.length && lines[depth] === context[other]?.[depth],
          ) + 1;
    const hint = prefixHint(scope, match, item, minimumDepth);
    return suffix === undefined ? hint : `${hint}\nSuffix for line ${item.line}: ${suffix}`;
  });
  const guidance = suffixOnly
    ? 'Use a suffix retry string as oldText with insert: "before" without changing newText:'
    : ambiguityGuidance(mode);
  return (
    `\n${guidance}\n${hints.join("\n")}` + (more > 0 ? `\n${more} more matches not shown.` : "")
  );
}

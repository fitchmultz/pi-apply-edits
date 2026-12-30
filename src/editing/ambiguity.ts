import type { MatchResult, Replacement } from "./contracts.ts";
import { REPLACEMENT_TEXT_UNAVAILABLE, relativeIndentation } from "./indentation.ts";
import { EDIT_DIAGNOSTIC_WORK } from "./similarity.ts";
import {
  findOccurrences,
  hasFinalLineEnding,
  lineEndingsAt,
  lastLineEndingWithin,
  lineStartAt,
  normalizeLine,
  splitLines,
  truncateUtf8,
  uniformLineEnding,
  utf8ByteLength,
} from "./text.ts";

function replacementTextUnavailable(item: Replacement): boolean {
  return REPLACEMENT_TEXT_UNAVAILABLE in item;
}

// Measured on 278 real ambiguous refusals: 80% match at most four places, and in 93% the
// first two matches differ within three lines above them. Go as far as one excerpt can show.
export const LISTED_MATCHES = 4;
export const EXCERPT_LINES = 8;
export const EXCERPT_BYTES = 1_200;
/** These exact matches use physical offsets that span whole line endings. */
export const LINE_ENDING_EXACT = Symbol("line-ending-agnostic exact match");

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
  const found = actual.findIndex((line, index) => line !== requested[index]);
  let diff = found;
  if (found === -1) {
    diff = actual.length < requested.length ? actual.length : 0;
  }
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
  const maxStart = Math.min(diff, Math.max(0, actual.length - 1));
  while (start < maxStart && utf8ByteLength(actual.slice(start, diff + 3).join("\n")) > bytes) {
    start++;
  }
  const line = actual[diff] ?? "";
  const longLine = utf8ByteLength(line) > bytes;
  let excerpt: { readonly text: string; readonly truncated: boolean };
  if (longLine) {
    excerpt = driftSlice(line, requested[diff] ?? "", bytes);
  } else if (diff === actual.length && utf8ByteLength(actual[start] ?? "") > bytes) {
    excerpt = truncateUtf8(actual[start] ?? "", bytes);
  } else {
    excerpt = truncateUtf8(actual.slice(start, limit).join("\n"), bytes);
  }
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

export type AmbiguityMode =
  | "replace"
  | "range-start"
  | "endText"
  | "insert-before"
  | "insert-after";

interface TargetedScope {
  readonly content: string;
  readonly offset: number;
  readonly prefixLimit: number;
  readonly mode: AmbiguityMode;
  readonly uniqueExact: (item: Replacement, length: number, trailing: boolean) => boolean;
}

/** Nearest physical line first, followed by at most eight whole lines above it. */
function contextStarts(scope: TargetedScope, offset: number): number[] {
  const floor = Math.max(scope.offset, offset - scope.prefixLimit);
  const starts: number[] = [];
  for (let cursor = offset; cursor >= floor && starts.length <= EXCERPT_LINES;) {
    let start = lineStartAt(scope.content, cursor, floor);
    if (
      start === undefined &&
      starts.length === 0 &&
      !/[\r\n]/.test(scope.content.slice(floor, cursor))
    ) {
      const code = scope.content.charCodeAt(floor);
      start = floor + Number(code >= 0xdc00 && code <= 0xdfff);
    }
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

function contextOffset(
  content: string,
  item: Replacement,
  trailing: boolean,
  alignHalf: boolean,
): number {
  const adjacent = trailing ? item.matchEnd : item.matchStart - 1;
  const crlf = trailing ? adjacent - 2 : adjacent + 1;
  if (alignHalf && content[crlf] === "\r" && content[crlf + 1] === "\n") {
    return adjacent + (trailing ? -1 : 1);
  }
  return adjacent;
}

function exactContextVerifier(
  content: string,
  offset: number,
  match: MatchResult,
): TargetedScope["uniqueExact"] {
  // Every occurrence of the extended anchor contains the original exact anchor. The
  // matcher already found all its offsets, including overlapping and line-ending retries.
  const prefixes = new Map<Replacement, ExactConflicts>();
  const suffixes = new Map<Replacement, ExactConflicts>();
  const mixed = LINE_ENDING_EXACT in match;
  let remaining = EDIT_DIAGNOSTIC_WORK;
  function sharedWidth(at: number, adjacent: number, step: number, from: number, length: number) {
    for (let depth = from; depth < length; depth++) {
      const index = adjacent + step * depth;
      if (index < offset || index >= content.length) {
        return depth;
      }
      if (remaining === 0) {
        return;
      }
      remaining--;
      if (content[at + step * depth] !== content[index]) {
        return depth;
      }
    }
    return length;
  }
  return (item, length, trailing) => {
    const contexts = trailing ? suffixes : prefixes;
    let state = contexts.get(item);
    if (state === undefined) {
      state = {
        conflicts: match.replacements.filter((other) => other !== item),
        checked: 0,
        shared: 0,
      };
      contexts.set(item, state);
    }
    if (length <= state.shared || (length <= state.checked && state.conflicts.length > 0)) {
      return false;
    }
    if (state.conflicts.length === 0) {
      return true;
    }
    if (remaining <= 0) {
      return false;
    }
    const at = contextOffset(content, item, trailing, false);
    const step = trailing ? 1 : -1;
    // A literal retry on mixed EOLs can consume only the LF or CR of a CRLF that
    // the fallback treated as one logical ending. Check context next to that half.
    const half = trailing ? content[item.matchEnd - 1] === "\r" : content[item.matchStart] === "\n";
    const alignHalf = mixed && half;
    let kept = 0;
    for (const other of state.conflicts) {
      const adjacent = contextOffset(content, other, trailing, alignHalf);
      const depth = sharedWidth(at, adjacent, step, state.checked, length);
      if (depth === undefined) {
        // Do not certify any new anchors from a partially updated conflict set.
        return false;
      }
      if (depth === length) {
        state.conflicts[kept++] = other;
      } else {
        state.shared = Math.max(state.shared, depth);
      }
    }
    state.conflicts.length = kept;
    state.checked = length;
    return kept === 0;
  };
}

interface ExactConflicts {
  readonly conflicts: Replacement[];
  checked: number;
  shared: number;
}

interface VerifiedAnchor {
  readonly encoded: string;
  readonly start: number;
  readonly end: number;
}

function verifiedAnchor(
  scope: TargetedScope,
  match: MatchResult,
  item: Replacement,
  start: number,
  end = item.matchEnd,
): VerifiedAnchor | undefined {
  if ((start === item.matchStart && end === item.matchEnd) || end - start > EXCERPT_BYTES) {
    return undefined;
  }
  const anchor = scope.content.slice(start, end);
  const encoded = JSON.stringify(anchor);
  if (utf8ByteLength(encoded) > EXCERPT_BYTES) {
    return undefined;
  }
  const trailing = end > item.matchEnd;
  // Corrected hits don't enumerate substring matches. Verify the exact retry
  // in the original scope, which is already size-limited for correction.
  const unique =
    match.strategy === "exact"
      ? scope.uniqueExact(item, trailing ? end - item.matchEnd : item.matchStart - start, trailing)
      : findOccurrences(scope.content.slice(scope.offset), anchor, 2).length === 1;
  return unique ? { encoded, start, end } : undefined;
}

function trailingCodePointWidth(text: string, end: number, lower: number): number {
  const index = end - 1;
  if (index < lower) {
    return 0;
  }
  const code = text.charCodeAt(index);
  if (code < 0xdc00 || code > 0xdfff) {
    return 1;
  }
  if (index > lower) {
    const prior = text.charCodeAt(index - 1);
    if (prior >= 0xd800 && prior <= 0xdbff) {
      return 2;
    }
  }
  return 0;
}

function leadingCodePointWidth(text: string, index: number, upper: number): number {
  const code = text.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff) {
    if (index + 1 >= upper) {
      return 0;
    }
    const next = text.charCodeAt(index + 1);
    return next >= 0xdc00 && next <= 0xdfff ? 2 : 0;
  }
  if (code >= 0xdc00 && code <= 0xdfff) {
    return 0;
  }
  return 1;
}

function boundedAnchorStart(scope: TargetedScope, item: Replacement, lower: number): number {
  if (item.matchEnd - item.matchStart > EXCERPT_BYTES) {
    return item.matchStart;
  }
  const { content } = scope;
  let start = item.matchStart;
  let bytes = utf8ByteLength(JSON.stringify(content.slice(start, item.matchEnd)));
  while (start > lower) {
    const width = trailingCodePointWidth(content, start, lower);
    if (width === 0) {
      break;
    }
    const next = start - width;
    const cost = utf8ByteLength(JSON.stringify(content.slice(next, start))) - 2;
    if (bytes + cost > EXCERPT_BYTES) {
      break;
    }
    bytes += cost;
    start = next;
  }
  return start;
}

function boundedAnchorEnd(scope: TargetedScope, item: Replacement, upper: number): number {
  if (item.matchEnd - item.matchStart > EXCERPT_BYTES) {
    return item.matchEnd;
  }
  const { content } = scope;
  let end = item.matchEnd;
  let bytes = utf8ByteLength(JSON.stringify(content.slice(item.matchStart, end)));
  while (end < upper) {
    const width = leadingCodePointWidth(content, end, upper);
    if (width === 0) {
      break;
    }
    const next = end + width;
    const cost = utf8ByteLength(JSON.stringify(content.slice(end, next))) - 2;
    if (bytes + cost > EXCERPT_BYTES) {
      break;
    }
    bytes += cost;
    end = next;
  }
  return end;
}

function retryReplacementIsFaithful(
  content: string,
  start: number,
  newText: string,
  fallback?: () => ReturnType<typeof lastLineEndingWithin>,
): boolean {
  if (!/[\r\n]/.test(newText)) {
    return true;
  }
  const uniform = uniformLineEnding(newText);
  if (uniform === undefined) {
    return true;
  }
  const local = lineEndingsAt(content, [start], fallback)[0] ?? "\n";
  return uniform === local;
}

function prefixedReplacement(content: string, item: Replacement, rawPrefix: string): string {
  // The original replacement consumes the CR before a matched LF when it supplies a newline.
  const joinsCrLf = rawPrefix.endsWith("\r") && content[item.matchStart] === "\n";
  const prefix = joinsCrLf && /^[\r\n]/.test(item.text) ? rawPrefix.slice(0, -1) : rawPrefix;
  return prefix + item.text;
}

function suffixedReplacement(content: string, item: Replacement, rawSuffix: string): string {
  // The original replacement consumes the LF after a matched CR when it supplies a trailing newline.
  const joinsCrLf = content[item.matchEnd - 1] === "\r" && rawSuffix.startsWith("\n");
  const suffix = joinsCrLf && hasFinalLineEnding(item.text) ? rawSuffix.slice(1) : rawSuffix;
  return item.text + suffix;
}

function prefixRetryIsFaithful(
  scope: TargetedScope,
  item: Replacement,
  anchor: VerifiedAnchor,
): boolean {
  if (scope.mode === "insert-before" || scope.mode === "endText") {
    return true;
  }
  const rawPrefix = scope.content.slice(anchor.start, item.matchStart);
  const newText =
    scope.mode === "replace" || scope.mode === "range-start"
      ? prefixedReplacement(scope.content, item, rawPrefix)
      : item.text;
  if (
    scope.mode === "replace" &&
    scope.content[item.matchEnd - 1] === "\r" &&
    scope.content[item.matchEnd] === "\n" &&
    !hasFinalLineEnding(item.text) &&
    hasFinalLineEnding(newText)
  ) {
    return false;
  }
  const endingOffset =
    scope.mode === "insert-after" ? Math.max(anchor.start, anchor.end - 1) : anchor.start;
  const fallback =
    scope.mode === "insert-after"
      ? () => lastLineEndingWithin(scope.content, anchor.start, anchor.end)
      : undefined;
  return retryReplacementIsFaithful(scope.content, endingOffset, newText, fallback);
}

function suffixRetryIsFaithful(
  scope: TargetedScope,
  item: Replacement,
  anchor: VerifiedAnchor,
): boolean {
  if (scope.mode !== "replace" && scope.mode !== "insert-before") {
    return true;
  }
  const rawSuffix = scope.content.slice(item.matchEnd, anchor.end);
  const newText =
    scope.mode === "replace" ? suffixedReplacement(scope.content, item, rawSuffix) : item.text;
  if (
    scope.mode === "replace" &&
    scope.content[item.matchStart] === "\n" &&
    scope.content[item.matchStart - 1] === "\r" &&
    !/^[\r\n]/.test(item.text) &&
    /^[\r\n]/.test(newText)
  ) {
    return false;
  }
  return retryReplacementIsFaithful(scope.content, anchor.start, newText);
}

function suffixAnchor(
  scope: TargetedScope,
  match: MatchResult,
  item: Replacement,
): VerifiedAnchor | undefined {
  const limit = Math.min(item.matchEnd + scope.prefixLimit, scope.content.length);
  const lines = splitLines(scope.content.slice(item.matchEnd, limit));
  const inline = lineStartAt(scope.content, item.matchEnd, item.matchEnd) === undefined;
  for (const line of lines.slice(0, EXCERPT_LINES + Number(inline))) {
    const end = item.matchEnd + line.bodyEnd;
    if (line.bodyEnd === 0 || (end === limit && limit < scope.content.length)) {
      continue;
    }
    const anchor = verifiedAnchor(scope, match, item, item.matchStart, end);
    if (anchor !== undefined && suffixRetryIsFaithful(scope, item, anchor)) {
      return anchor;
    }
  }
  const upper = Math.min(item.matchEnd + scope.prefixLimit, scope.content.length);
  const window = scope.content.slice(item.matchEnd, upper);
  const lineEnd = window.search(/[\r\n]/);
  const end = boundedAnchorEnd(scope, item, lineEnd === -1 ? upper : item.matchEnd + lineEnd);
  const anchor = verifiedAnchor(scope, match, item, item.matchStart, end);
  return anchor !== undefined && suffixRetryIsFaithful(scope, item, anchor) ? anchor : undefined;
}

interface AmbiguityHint {
  readonly text: string;
  readonly retryKind?: "prefix" | "suffix";
}

function prefixHint(
  scope: TargetedScope,
  match: MatchResult,
  item: Replacement,
  minimumDepth: number,
): AmbiguityHint {
  const starts = contextStarts(scope, item.matchStart);
  for (const [depth, start] of starts.entries()) {
    if (depth < minimumDepth) {
      continue;
    }
    const verified = verifiedAnchor(scope, match, item, start);
    if (verified !== undefined && prefixRetryIsFaithful(scope, item, verified)) {
      return formatPrefix(
        scope,
        match,
        item,
        depth,
        scope.content.slice(verified.start, item.matchStart),
        verified.encoded,
      );
    }
  }
  const lower = Math.max(scope.offset, item.matchStart - scope.prefixLimit);
  const window = scope.content.slice(lower, item.matchStart);
  const lineBreak = Math.max(window.lastIndexOf("\n"), window.lastIndexOf("\r"));
  const partialStart = boundedAnchorStart(
    scope,
    item,
    lineBreak === -1 ? lower : lower + lineBreak + 1,
  );
  const partial = verifiedAnchor(scope, match, item, partialStart);
  if (partial !== undefined && prefixRetryIsFaithful(scope, item, partial)) {
    return formatPrefix(
      scope,
      match,
      item,
      0,
      scope.content.slice(partial.start, item.matchStart),
      partial.encoded,
    );
  }
  return missingPrefix(scope, match, item, starts.length);
}

function boundedNewTextRecipe(
  match: MatchResult,
  line: number,
  newText: string,
  side: "prefix" | "suffix",
): string {
  const guidance = `Preserve the ${side}${match.strategy === "indent-normalized" ? " and match the candidate's indentation" : ""} in newText.`;
  if (newText.length > EXCERPT_BYTES || utf8ByteLength(newText) > EXCERPT_BYTES) {
    return guidance;
  }
  const encoded = JSON.stringify(newText);
  return utf8ByteLength(encoded) > EXCERPT_BYTES
    ? guidance
    : `newText for line ${line}: ${encoded}`;
}

function formatPrefix(
  scope: TargetedScope,
  match: MatchResult,
  item: Replacement,
  depth: number,
  rawPrefix: string,
  anchor: string,
): AmbiguityHint {
  const line = item.line;
  const displayPrefix =
    rawPrefix.endsWith("\r") && scope.content[item.matchStart] === "\n"
      ? rawPrefix.slice(0, -1)
      : rawPrefix;
  const lastBreak = Math.max(displayPrefix.lastIndexOf("\r"), displayPrefix.lastIndexOf("\n"));
  const inline = displayPrefix.slice(lastBreak + 1);
  const inlineContext = `Before the match on line ${line}:\n${inline}`;
  const above = displayPrefix
    .slice(0, lastBreak + 1)
    .replace(/\r\n?|\n/g, "\n")
    .slice(0, -1);
  const range = depth === 1 ? `line ${line - 1}` : `lines ${line - depth}-${line - 1}`;
  const context =
    depth === 0
      ? inlineContext
      : `Above line ${line} (${range}):\n${above}${inline === "" ? "" : `\n${inlineContext}`}`;
  if (scope.mode === "insert-before") {
    return { text: context };
  }
  const retry = `Retry for line ${line}: ${anchor}`;
  const recipe =
    scope.mode === "replace" || scope.mode === "range-start"
      ? `${retry}\n${boundedNewTextRecipe(match, line, prefixedReplacement(scope.content, item, rawPrefix), "prefix")}`
      : retry;
  const text =
    depth === 0 || utf8ByteLength(displayPrefix) + utf8ByteLength(anchor) > EXCERPT_BYTES
      ? recipe
      : `${context}\n${recipe}`;
  return { text, retryKind: "prefix" };
}

function missingPrefix(
  scope: TargetedScope,
  match: MatchResult,
  item: Replacement,
  count: number,
): AmbiguityHint {
  const missing =
    count <= EXCERPT_LINES
      ? `Line ${item.line}: nothing unique above it inside the search scope within the excerpt budget.`
      : `Line ${item.line}: nothing unique within ${EXCERPT_LINES} lines above it.`;
  if (scope.mode === "insert-before") {
    return { text: missing };
  }
  const suffix = suffixAnchor(scope, match, item);
  if (suffix === undefined) {
    return { text: missing };
  }
  if (scope.mode === "replace") {
    const rawSuffix = scope.content.slice(item.matchEnd, suffix.end);
    const newText = suffixedReplacement(scope.content, item, rawSuffix);
    return {
      text: `${missing}\nSuffix retry for line ${item.line}: ${suffix.encoded}\n${boundedNewTextRecipe(match, item.line, newText, "suffix")}`,
      retryKind: "suffix",
    };
  }
  // A suffix would shift a range start, range end, or insert-after position.
  return {
    text: `${missing}\nContext for line ${item.line} (not a retry string): ${suffix.encoded}`,
  };
}

function missingRetryGuidance(mode: AmbiguityMode): string {
  switch (mode) {
    case "endText":
      return "No retry string is available within the excerpt budget; add unique preceding context to endText, or use apply_patch:";
    case "insert-after":
      return 'No retry string is available within the excerpt budget; appending context after oldText would move the insert: "after" point, so add unique preceding context or use a plain replacement or apply_patch:';
    case "insert-before":
      return 'Prepending context to insert: "before" would move the insertion point before the added prefix; add trailing context after oldText instead, or use a plain replacement or apply_patch:';
    case "range-start":
      return "No retry string is available within the excerpt budget; add unique preceding context to oldText and keep it in newText, or use apply_patch:";
    case "replace":
      return "No retry string is available within the excerpt budget; add enough surrounding context to oldText and preserve it in newText, or use apply_patch:";
  }
}

function ambiguityGuidance(mode: AmbiguityMode, prefix: boolean, suffix: boolean): string {
  if (!prefix && !suffix) {
    return missingRetryGuidance(mode);
  }
  switch (mode) {
    case "endText":
      return "Use a retry string as endText without changing newText:";
    case "insert-after":
      return 'Use a retry string as oldText with insert: "after" without changing newText:';
    case "insert-before":
      return 'Prepending context to insert: "before" would move the insertion point before the added prefix; add trailing context after oldText instead, or use a plain replacement or apply_patch:';
    case "range-start":
      return "Use a retry string as oldText and keep the added prefix in newText:";
    case "replace": {
      let side = "suffix";
      if (prefix) {
        side = suffix ? "prefix or suffix" : "prefix";
      }
      return `Use a retry string as oldText and keep the added ${side} in newText:`;
    }
  }
}

function insertBeforeRetry(item: Replacement, anchor: VerifiedAnchor): string {
  return `Retry for line ${item.line}: ${anchor.encoded}`;
}

function insertBeforeGuidance(suffixOnly: boolean): string {
  return suffixOnly
    ? 'Use a suffix retry string as oldText with insert: "before" without changing newText:'
    : 'Use each suffix Retry for line N directly as oldText with insert: "before" without changing newText:';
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
  const prefixLimit =
    match.strategy === "exact"
      ? EXCERPT_BYTES
      : Math.min(EXCERPT_BYTES, Math.floor(EDIT_DIAGNOSTIC_WORK / comparisons));
  const scope = {
    content,
    offset,
    prefixLimit,
    mode,
    uniqueExact: exactContextVerifier(content, offset, match),
  };
  const context =
    match.strategy === "exact"
      ? []
      : match.replacements.map((item) => normalizedContext(scope, item, match.strategy));
  const suffixes =
    mode === "insert-before"
      ? listed.map((item) =>
          replacementTextUnavailable(item) ? undefined : suffixAnchor(scope, match, item),
        )
      : [];
  const suffixOnly = suffixes.length > 0 && suffixes.every((anchor) => anchor !== undefined);
  const hasSuffix = suffixes.some((anchor) => anchor !== undefined);
  const hints = listed.map((item, index): AmbiguityHint => {
    if (replacementTextUnavailable(item)) {
      return {
        text: `Line ${item.line}: cannot reindent newText for this match.`,
      };
    }
    const suffix = suffixes[index];
    if (suffixOnly && suffix !== undefined) {
      return { text: insertBeforeRetry(item, suffix), retryKind: "suffix" };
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
    return suffix === undefined
      ? hint
      : { text: `${hint.text}\n${insertBeforeRetry(item, suffix)}`, retryKind: "suffix" };
  });
  const prefix = hints.some((hint) => hint.retryKind === "prefix");
  const suffix = hints.some((hint) => hint.retryKind === "suffix");
  let guidance = suffixOnly ? insertBeforeGuidance(true) : ambiguityGuidance(mode, prefix, suffix);
  if (!suffixOnly && hasSuffix && mode === "insert-before") {
    guidance = `${guidance}\n${insertBeforeGuidance(false)}`;
  }
  return (
    `\n${guidance}\n${hints.map((hint) => hint.text).join("\n")}` +
    (more > 0 ? `\n${more} more matches not shown.` : "")
  );
}

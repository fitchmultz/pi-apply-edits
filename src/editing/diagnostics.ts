import { EXCERPT_BYTES, EXCERPT_LINES } from "./ambiguity.ts";
import { FUZZY_PATTERN_BYTES, FUZZY_PATTERN_LINES, required } from "./contracts.ts";
import {
  EDIT_DIAGNOSTIC_WORK,
  MIN_SIMILARITY,
  diceSimilarityTo,
  failedMatchPercentage,
  normalizeForSimilarity,
  sampleWindowStarts,
} from "./similarity.ts";
import {
  findOccurrences,
  lineNumbersAt,
  splitLines,
  truncateUtf8,
  countTextLines,
  type TextLine,
} from "./text.ts";

interface MissingEdit {
  readonly oldText: string;
  readonly newText: string;
  readonly path: string;
  readonly index: number;
  readonly field?: "oldText" | "endText";
  readonly correctionSkipped?: boolean;
  /** Zero-based offset into content where the search scope begins (used for endText after oldText). */
  readonly searchFromOffset?: number;
}
export function orderedEditState(index: number): string {
  return index > 0
    ? "\nExcerpts and line numbers below describe the in-memory state after preceding edits; this state has not been written to disk. Keep preceding edits when retrying the complete ordered request."
    : "";
}
export function missingEditMessage(content: string, edit: MissingEdit): string {
  const offsets = edit.newText.length > 0 ? findOccurrences(content, edit.newText, 7) : [];
  const lines = lineNumbersAt(content, offsets.slice(0, 6));
  const suffix = offsets.length > lines.length ? ", …" : "";
  const alreadyPresent =
    offsets.length > 0
      ? ` The replacement text already appears at line${offsets.length === 1 ? "" : "s"} ${lines.join(", ")}${suffix}; the edit may already be applied.`
      : "";
  const closest = findClosestBlock(content, edit.oldText, edit.searchFromOffset ?? 0);
  const field = edit.field ?? "oldText";
  const state = orderedEditState(edit.index);
  const budget =
    edit.correctionSkipped === true
      ? `\nCorrected matching was skipped because its size or work budget was exceeded. Use exact ${field} or a smaller search block.`
      : "";
  const hint = closest === undefined ? fileHeadHint(content) : closestBlockHint(closest, field);
  return `Could not find edits[${edit.index}].${field} in ${edit.path}.${state}${budget}${alreadyPresent}${hint}\nNo changes were written.`;
}
// Bound the probe independently of excerpt rendering. Include the interior so shared
// headers and footers cannot by themselves fill the full-score shortlist.
const PROBE_EDGE_LINES = 4;
const PROBE_INTERIOR_LINES = 4;
const MAX_FULL_SCORE_CANDIDATES = 16;

function formatLineRange(start: number, end: number): string {
  return start === end ? `line ${start}` : `lines ${start}-${end}`;
}
function closestBlockHint(block: SimilarBlock, field: "oldText" | "endText"): string {
  const label = block.sampled ? "Similar sampled block" : "Closest block";
  const detail =
    block.showingRange === undefined
      ? ""
      : `[Excerpt truncated; showing ${formatLineRange(block.showingRange.start, block.showingRange.end)}${block.showingRange.clipped ? " (clipped)" : ""} of matched lines ${block.startLine}-${block.endLine}; first difference at line ${block.showingRange.diffLine}.]\n`;
  const retry =
    block.truncated || block.showingRange !== undefined
      ? `${block.truncated && block.showingRange === undefined ? "[Excerpt truncated.] " : ""}Read or reconstruct the full block for lines ${block.startLine}-${block.endLine} before retrying; do not use this partial excerpt as ${field}.`
      : `Use the actual block above as ${field} and retry.`;
  return `\n${label} is lines ${block.startLine}-${block.endLine} (${failedMatchPercentage(block.score)}% similar):\n${block.excerpt}\n${detail}${retry}`;
}
function fileHeadHint(content: string): string {
  if (content.length === 0) {
    return "\nFile is empty. Re-read the target area and retry with the current text.";
  }
  let end = 0;
  let lines = 1;
  const scanLimit = Math.min(content.length, EXCERPT_BYTES);
  while (end < scanLimit && lines <= EXCERPT_LINES) {
    const char = content[end++];
    if (char === "\n" || (char === "\r" && content[end] !== "\n")) {
      lines++;
    }
  }
  const excerpt = truncateUtf8(content.slice(0, end).replace(/\r\n|\r/g, "\n"), EXCERPT_BYTES).text;
  return `\nFile starts with:\n${excerpt}${end < content.length ? "\n..." : ""}\nRe-read the target area and retry with the current text.`;
}
interface SimilarBlock {
  readonly startLine: number;
  readonly endLine: number;
  readonly score: number;
  readonly excerpt: string;
  readonly sampled: boolean;
  readonly truncated: boolean;
  readonly showingRange?: {
    readonly start: number;
    readonly end: number;
    readonly diffLine: number;
    readonly clipped: boolean;
  };
}
function diagnosticLines(
  content: string,
  search: string,
): { readonly content: readonly TextLine[]; readonly search: readonly TextLine[] } | undefined {
  if (Buffer.byteLength(search) > FUZZY_PATTERN_BYTES) {
    return;
  }
  const searchLines = splitLines(search);
  if (searchLines.length === 0 || searchLines.length > FUZZY_PATTERN_LINES) {
    return;
  }
  if (content.length > 500_000 || countTextLines(content) > 20_000) {
    return;
  }
  const contentLines = splitLines(content);
  if (contentLines.length > 0 && contentLines.length >= searchLines.length) {
    return { content: contentLines, search: searchLines };
  }
  return;
}
function firstDifferingOffset(matched: readonly TextLine[], search: readonly TextLine[]): number {
  const limit = Math.min(matched.length, search.length);
  for (let offset = 0; offset < limit; offset++) {
    if ((matched[offset]?.body ?? "") !== (search[offset]?.body ?? "")) {
      return offset;
    }
  }
  return 0;
}
function renderClosestExcerpt(
  matched: readonly TextLine[],
  search: readonly TextLine[],
  startLine: number,
): Pick<SimilarBlock, "excerpt" | "truncated" | "showingRange"> {
  const fullText = matched.map((line) => line.body).join("\n");
  const fullExcerpt = truncateUtf8(fullText, EXCERPT_BYTES);
  if (!fullExcerpt.truncated) {
    return { excerpt: fullExcerpt.text, truncated: false };
  }
  const diffOffset = firstDifferingOffset(matched, search);
  const windowLength = Math.min(matched.length, EXCERPT_LINES);
  const windowStart = Math.max(0, Math.min(diffOffset - 2, matched.length - windowLength));
  const windowEnd = windowStart + windowLength;
  const sliced = matched
    .slice(windowStart, windowEnd)
    .map((line) => line.body)
    .join("\n");
  const excerpt = truncateUtf8(sliced, EXCERPT_BYTES);
  const shownLines = excerpt.truncated
    ? Math.max(1, excerpt.text.split("\n").length)
    : windowEnd - windowStart;
  return {
    excerpt: excerpt.text,
    truncated: true,
    showingRange: {
      start: startLine + windowStart,
      end: startLine + windowStart + shownLines - 1,
      diffLine: startLine + diffOffset,
      clipped: excerpt.truncated,
    },
  };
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
function probeWindowText(
  lines: readonly TextLine[],
  start: number,
  offsets: readonly number[],
): string {
  return offsets.map((offset) => lines[start + offset]?.body ?? "").join("\n");
}
function keepTopCandidates(
  existing: readonly ScoredWindow[],
  candidate: ScoredWindow,
  limit: number,
): ScoredWindow[] {
  const worst = existing.at(-1);
  if (existing.length >= limit && worst !== undefined && candidate.score <= worst.score) {
    return [...existing];
  }
  const next = [...existing, candidate];
  next.sort((left, right) =>
    right.score !== left.score ? right.score - left.score : left.start - right.start,
  );
  return next.length > limit ? next.slice(0, limit) : next;
}
function bestProbeWindows(
  contentLines: readonly TextLine[],
  searchLines: readonly TextLine[],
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
  const wanted = normalizeForSimilarity(probeWindowText(searchLines, 0, offsets));
  if (wanted.length === 0) {
    return;
  }
  const similarity = diceSimilarityTo(wanted);
  const totalWindows = contentLines.length - windowLength + 1;
  const windows = Math.min(
    totalWindows,
    Math.max(1, Math.floor(EDIT_DIAGNOSTIC_WORK / wanted.length)),
  );
  const limit = partialProbe ? MAX_FULL_SCORE_CANDIDATES : 1;
  let top: ScoredWindow[] = [];
  for (const start of sampleWindowStarts(totalWindows, windows)) {
    const score = similarity(normalizeForSimilarity(probeWindowText(contentLines, start, offsets)));
    top = keepTopCandidates(top, { start, score }, limit);
  }
  const best = top[0];
  if (best === undefined || best.score < MIN_SIMILARITY) {
    return;
  }
  return { candidates: top, partialProbe, sampled: windows < totalWindows };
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
function findClosestBlock(
  content: string,
  search: string,
  searchFromOffset = 0,
): SimilarBlock | undefined {
  const { scoped, lineOffset } = scopeDiagnosticContent(content, searchFromOffset);
  const lines = diagnosticLines(scoped, search);
  if (lines === undefined) {
    return;
  }
  const probed = bestProbeWindows(lines.content, lines.search);
  if (probed === undefined) {
    return;
  }
  let winner: ScoredWindow | undefined;
  if (!probed.partialProbe) {
    winner = probed.candidates[0];
  } else {
    const fullSimilarity = diceSimilarityTo(
      normalizeForSimilarity(lines.search.map((line) => line.body).join("\n")),
    );
    for (const candidate of probed.candidates) {
      const matched = lines.content.slice(candidate.start, candidate.start + lines.search.length);
      const score = fullSimilarity(
        normalizeForSimilarity(matched.map((line) => line.body).join("\n")),
      );
      if (winner === undefined || score > winner.score) {
        winner = { start: candidate.start, score };
      }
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
    ...renderClosestExcerpt(matched, lines.search, startLine),
    sampled: probed.sampled,
  };
}

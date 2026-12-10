import type { MatchScope } from "./matching.ts";
import type { PatchMatch, ReadonlyPatchChunk } from "./source.ts";

export const MAX_REPORTED_CHUNK_ERRORS = 4;

export type ChunkLine = ReadonlyPatchChunk["lines"][number];

export interface PlannedStep {
  readonly kind: "anchor" | "context";
  readonly chunkNumber: number;
  readonly lines?: readonly ChunkLine[] | undefined;
  readonly pattern: readonly string[];
  readonly delta: number;
  readonly strategy: PatchMatch["strategy"];
  readonly includesBomAtZero: boolean;
  readonly pinnedToPrevious: boolean;
  readonly retryPattern?: readonly string[] | undefined;
  readonly retryDelta?: number | undefined;
  readonly retryAllowsEmptyAddition?: boolean | undefined;
  readonly numericFallbackPattern?: readonly string[] | undefined;
  readonly numericFallbackAllowsEmpty?: boolean | undefined;
  readonly scope: MatchScope;
  readonly normalize: (text: string) => string;
  readonly indices: readonly number[];
}

export interface ChunkError {
  readonly chunkNumber: number;
  readonly message: string;
}

export const oldSide = (lines: readonly ChunkLine[]): string[] =>
  lines.filter((line) => line.kind !== "add").map((line) => line.text);

function lineKind(old: boolean, added: boolean): ChunkLine["kind"] | undefined {
  if (old) {
    return added ? "context" : "delete";
  }
  return added ? "add" : undefined;
}

/**
 * Codex retries a chunk without its final old line when that line is empty: in real
 * diffs it often stands for the region's terminating newline, which source lines do not
 * represent. A matching final empty new line is dropped too.
 */
export function withoutFinalNewline(lines: readonly ChunkLine[]): ChunkLine[] | undefined {
  const oldEnd = lines.findLastIndex((line) => line.kind !== "add");
  if (lines[oldEnd]?.text !== "") {
    return undefined;
  }
  const newEnd = lines.findLastIndex((line) => line.kind !== "delete");
  const dropNew = lines[newEnd]?.text === "";
  return lines.flatMap((line, index) => {
    const kind = lineKind(
      line.kind !== "add" && index !== oldEnd,
      line.kind !== "delete" && !(dropNew && index === newEnd),
    );
    return kind === undefined ? [] : [{ kind, text: line.text }];
  });
}

export function chunkCursorDelta(lines: readonly ChunkLine[]): number {
  let position = 0;
  let lastEditEnd: number | undefined;
  for (const line of lines) {
    if (line.kind === "context") {
      position++;
    } else if (line.kind === "delete") {
      position++;
      lastEditEnd = position;
    } else {
      lastEditEnd = position;
    }
  }
  // Trailing context can be reused; an insertion consumes no original line at its boundary.
  return lastEditEnd ?? position;
}

export function minNextCursor(step: PlannedStep): number {
  const first = step.indices[0];
  return first === undefined ? Number.POSITIVE_INFINITY : first + step.delta;
}

export function maxStartIndex(step: PlannedStep): number {
  return step.indices.at(-1) ?? -1;
}

export function sliceIndices(
  indices: readonly number[],
  minIndex: number,
  maxIndex: number,
): readonly number[] {
  if (indices.length === 0) {
    return indices;
  }
  let low = 0;
  let high = indices.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((indices[mid] ?? 0) < minIndex) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  const start = low;
  low = start;
  high = indices.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((indices[mid] ?? 0) <= maxIndex) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  if (start === 0 && low === indices.length) {
    return indices;
  }
  return indices.slice(start, low);
}

export function formatChunkErrors(errors: readonly ChunkError[], total: number): string {
  const ordered = errors.toSorted((left, right) => left.chunkNumber - right.chunkNumber);
  const limited = ordered.slice(0, MAX_REPORTED_CHUNK_ERRORS);
  const first = limited[0];
  if (total === 1 && first !== undefined) {
    return first.message;
  }
  const omitted = total - limited.length;
  const suffix =
    omitted > 0
      ? `\n\n(${omitted} additional chunk failure${omitted === 1 ? "" : "s"} omitted.)`
      : "";
  return `${limited.map((item) => item.message).join("\n\n")}${suffix}`;
}

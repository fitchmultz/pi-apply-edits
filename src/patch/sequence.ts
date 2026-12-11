import { MAX_REPORTED_FAILURES } from "../editing/contracts.ts";
import type { MatchCandidates, MatchScope, PatchMatcher } from "./matching.ts";
import type { PatchMatch, ReadonlyPatchChunk } from "./source.ts";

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
  readonly primaryPattern?: readonly string[] | undefined;
  readonly primaryDelta?: number | undefined;
  readonly retryPattern?: readonly string[] | undefined;
  readonly retryDelta?: number | undefined;
  readonly retryEmptyMode?: "eof" | "pinned" | undefined;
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

interface Interval {
  readonly lo: number;
  readonly hi: number;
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

function largestAtMost(indices: readonly number[], limit: number): number | undefined {
  let low = 0;
  let high = indices.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((indices[mid] ?? 0) <= limit) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low === 0 ? undefined : indices[low - 1];
}

function coalesceIntervals(intervals: readonly Interval[]): Interval[] {
  if (intervals.length <= 1) {
    return [...intervals];
  }
  const sorted = intervals.toSorted((left, right) => left.lo - right.lo);
  const merged: Interval[] = [];
  for (const interval of sorted) {
    const previous = merged.at(-1);
    if (previous !== undefined && interval.lo <= previous.hi + 1) {
      merged[merged.length - 1] = { lo: previous.lo, hi: Math.max(previous.hi, interval.hi) };
    } else {
      merged.push(interval);
    }
  }
  return merged;
}

function intersectIntervals(lo: number, hi: number, feasible: readonly Interval[]): Interval[] {
  const result: Interval[] = [];
  for (const interval of feasible) {
    const start = Math.max(lo, interval.lo);
    const end = Math.min(hi, interval.hi);
    if (start <= end) {
      result.push({ lo: start, hi: end });
    }
  }
  return result;
}

function maxFeasibleHit(
  indices: readonly number[],
  delta: number,
  feasible: readonly Interval[],
): number | undefined {
  for (let index = feasible.length - 1; index >= 0; index--) {
    const interval = feasible[index];
    if (interval === undefined) {
      continue;
    }
    const hit = largestAtMost(indices, interval.hi - delta);
    if (hit !== undefined && hit + delta >= interval.lo) {
      return hit;
    }
  }
  return undefined;
}

function filterIndicesByFeasible(
  indices: readonly number[],
  delta: number,
  feasible: readonly Interval[],
): readonly number[] {
  if (indices.length === 0 || feasible.length === 0) {
    return [];
  }
  const only = feasible[0];
  if (feasible.length === 1 && only !== undefined) {
    return sliceIndices(indices, only.lo - delta, only.hi - delta);
  }
  const kept: number[] = [];
  for (const interval of feasible) {
    for (const value of sliceIndices(indices, interval.lo - delta, interval.hi - delta)) {
      kept.push(value);
    }
  }
  return kept;
}

export function formatChunkErrors(errors: readonly ChunkError[], total: number): string {
  const ordered = errors.toSorted((left, right) => left.chunkNumber - right.chunkNumber);
  const limited = ordered.slice(0, MAX_REPORTED_FAILURES);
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

export interface SequenceHost {
  readonly lineCount: number;
  readonly matcher: PatchMatcher;
  readonly fuzzyTailStart: () => number;
  readonly scope: (
    kind: MatchScope["kind"],
    eof: boolean,
    chunk: number,
    start: number,
    numericHeader?: boolean,
  ) => MatchScope;
}

/**
 * Exact single-pass backward feasibility over the ordered anchor/chunk sequence.
 * Walks each step's exact-first suffix tiers (at most 4-8 per step) to compute exact
 * feasible incoming-cursor intervals in linear time without candidate-count cutoffs.
 */
export class SequencePlanner {
  readonly #host: SequenceHost;

  constructor(host: SequenceHost) {
    this.#host = host;
  }

  prune(initialSteps: readonly PlannedStep[]): PlannedStep[] {
    if (initialSteps.length <= 1 || !this.hasAmbiguousContextStep(initialSteps)) {
      return [...initialSteps];
    }
    return this.pruneBackward(initialSteps, false);
  }

  /** Best-effort pruning before reporting errors alongside missing chunks (never throws). */
  pruneBestEffort(initialSteps: readonly PlannedStep[]): PlannedStep[] {
    if (initialSteps.length <= 1 || !this.hasAmbiguousContextStep(initialSteps)) {
      return [...initialSteps];
    }
    return this.pruneBackward(initialSteps, true);
  }

  private hasAmbiguousContextStep(steps: readonly PlannedStep[]): boolean {
    return steps.some(
      (step) => step.kind === "context" && !step.pinnedToPrevious && step.indices.length > 1,
    );
  }

  private findForStep(
    step: PlannedStep,
    pattern: readonly string[],
    start: number,
    numericHeader: boolean,
  ): MatchCandidates | undefined {
    const scope = this.#host.scope(
      step.scope.kind,
      step.scope.eof,
      step.chunkNumber,
      start,
      numericHeader,
    );
    return this.#host.matcher.findCandidates(pattern, scope);
  }

  private collectPatternPreimage(input: {
    readonly step: PlannedStep;
    readonly pattern: readonly string[];
    readonly delta: number;
    readonly start: number;
    readonly clampEnd: number;
    readonly feasible: readonly Interval[];
    readonly numericHeader: boolean;
    readonly ranges: Interval[];
  }): number {
    let cursor = input.start;
    while (cursor <= input.clampEnd) {
      const found = this.findForStep(input.step, input.pattern, cursor, input.numericHeader);
      const end = found?.indices.at(-1);
      if (found === undefined || end === undefined) {
        break;
      }
      const hit = maxFeasibleHit(found.indices, input.delta, input.feasible);
      if (hit !== undefined && hit >= cursor) {
        input.ranges.push({ lo: cursor, hi: Math.min(hit, input.clampEnd) });
      }
      if (end >= input.clampEnd) {
        return input.clampEnd + 1;
      }
      cursor = end + 1;
    }
    return cursor;
  }

  private collectFallbackPreimage(input: {
    readonly step: PlannedStep;
    readonly start: number;
    readonly clampEnd: number;
    readonly feasible: readonly Interval[];
    readonly anchorFallbackFeasible: readonly Interval[];
    readonly ranges: Interval[];
  }): void {
    const { step, start, clampEnd, feasible, anchorFallbackFeasible, ranges } = input;
    if (start > clampEnd) {
      return;
    }
    if (step.kind === "anchor") {
      if (step.numericFallbackAllowsEmpty === true) {
        ranges.push(...intersectIntervals(start, clampEnd, anchorFallbackFeasible));
      } else if (step.numericFallbackPattern !== undefined) {
        this.collectPatternPreimage({
          step,
          pattern: step.numericFallbackPattern,
          delta: 1,
          start,
          clampEnd,
          feasible: anchorFallbackFeasible,
          numericHeader: true,
          ranges,
        });
      }
      return;
    }
    if (step.retryEmptyMode === "pinned") {
      ranges.push(...intersectIntervals(start, clampEnd, feasible));
    } else if (step.retryEmptyMode === "eof") {
      if (
        feasible.some(
          (interval) => this.#host.lineCount >= interval.lo && this.#host.lineCount <= interval.hi,
        )
      ) {
        ranges.push({ lo: start, hi: clampEnd });
      }
    } else if (step.retryPattern !== undefined && step.retryDelta !== undefined) {
      this.collectPatternPreimage({
        step,
        pattern: step.retryPattern,
        delta: step.retryDelta,
        start,
        clampEnd,
        feasible,
        numericHeader: false,
        ranges,
      });
    }
  }

  private preimageOfStep(
    step: PlannedStep,
    feasible: readonly Interval[],
    anchorFallbackFeasible: readonly Interval[] = feasible,
  ): Interval[] {
    if (feasible.length === 0) {
      return [];
    }
    const primaryPattern = step.primaryPattern ?? step.pattern;
    const primaryDelta = step.primaryDelta ?? step.delta;
    if (primaryPattern.length === 0) {
      if (step.pinnedToPrevious) {
        return [...feasible];
      }
      const candidate = maxStartIndex(step);
      return candidate >= 0 &&
        feasible.some((interval) => candidate >= interval.lo && candidate <= interval.hi)
        ? [{ lo: 0, hi: candidate }]
        : [];
    }
    const ranges: Interval[] = [];
    const fuzzyStart = this.#host.fuzzyTailStart();
    let cursor = step.scope.start;
    if (cursor < fuzzyStart) {
      cursor = this.collectExactPrefixPreimage({
        step,
        pattern: primaryPattern,
        delta: primaryDelta,
        start: cursor,
        fuzzyStart,
        feasible,
        anchorFallbackFeasible,
        ranges,
      });
    }
    cursor = this.collectPatternPreimage({
      step,
      pattern: primaryPattern,
      delta: primaryDelta,
      start: cursor,
      clampEnd: this.#host.lineCount,
      feasible,
      numericHeader: false,
      ranges,
    });
    this.collectFallbackPreimage({
      step,
      start: cursor,
      clampEnd: this.#host.lineCount,
      feasible,
      anchorFallbackFeasible,
      ranges,
    });
    return coalesceIntervals(ranges);
  }

  private collectExactPrefixPreimage(input: {
    readonly step: PlannedStep;
    readonly pattern: readonly string[];
    readonly delta: number;
    readonly start: number;
    readonly fuzzyStart: number;
    readonly feasible: readonly Interval[];
    readonly anchorFallbackFeasible: readonly Interval[];
    readonly ranges: Interval[];
  }): number {
    let cursor = input.start;
    const exact = this.findForStep(input.step, input.pattern, cursor, false);
    const end = exact?.indices.at(-1);
    if (exact !== undefined && end !== undefined) {
      const hit = maxFeasibleHit(exact.indices, input.delta, input.feasible);
      if (hit !== undefined && hit >= cursor) {
        input.ranges.push({ lo: cursor, hi: hit });
      }
      cursor = end + 1;
    }
    if (cursor < input.fuzzyStart) {
      this.collectFallbackPreimage({
        step: input.step,
        start: cursor,
        clampEnd: input.fuzzyStart - 1,
        feasible: input.feasible,
        anchorFallbackFeasible: input.anchorFallbackFeasible,
        ranges: input.ranges,
      });
      cursor = input.fuzzyStart;
    }
    return cursor;
  }

  private pruneBackwardStep(
    step: PlannedStep,
    nextStep: PlannedStep | undefined,
    feasible: readonly Interval[],
  ): PlannedStep | undefined {
    if (step.kind !== "context" || step.pinnedToPrevious || nextStep === undefined) {
      return undefined;
    }
    const filtered = filterIndicesByFeasible(step.indices, step.delta, feasible);
    if (filtered.length === 0 || filtered.length >= step.indices.length) {
      return undefined;
    }
    return { ...step, indices: filtered };
  }

  private nextRecoveredFeasible(
    step: PlannedStep,
    feasible: readonly Interval[],
    current: readonly Interval[] | undefined,
  ): readonly Interval[] | undefined {
    if (step.kind === "context" && step.retryEmptyMode !== undefined) {
      return this.preimageOfStep({ ...step, retryEmptyMode: undefined }, feasible);
    }
    return step.kind === "anchor" && current !== undefined
      ? this.preimageOfStep(step, current, current)
      : current;
  }

  private pruneBackward(steps: readonly PlannedStep[], bestEffort: boolean): PlannedStep[] {
    const next = [...steps];
    let feasible: readonly Interval[] = [{ lo: 0, hi: this.#host.lineCount }];
    let recoveredChunkNumber: number | undefined;
    let recoveredFeasible: readonly Interval[] | undefined;
    for (let index = next.length - 1; index >= 0; index--) {
      const step = next[index];
      if (step === undefined) {
        continue;
      }
      if (recoveredChunkNumber !== step.chunkNumber) {
        recoveredChunkNumber = step.chunkNumber;
        recoveredFeasible = undefined;
      }
      const narrowed = this.pruneBackwardStep(step, next[index + 1], feasible);
      if (narrowed !== undefined) {
        next[index] = narrowed;
      }
      if (index > 0) {
        const anchorFallback =
          step.kind === "anchor" && recoveredFeasible !== undefined ? recoveredFeasible : feasible;
        const prior = this.preimageOfStep(step, feasible, anchorFallback);
        recoveredFeasible = this.nextRecoveredFeasible(step, feasible, recoveredFeasible);
        feasible = bestEffort && prior.length === 0 ? [{ lo: 0, hi: this.#host.lineCount }] : prior;
      }
    }
    return next;
  }
}

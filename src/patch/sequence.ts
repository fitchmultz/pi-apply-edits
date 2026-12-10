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
  readonly retryLines?: readonly ChunkLine[] | undefined;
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

interface Interval {
  readonly lo: number;
  readonly hi: number;
}

type StepSegment =
  | {
      readonly kind: "indexed";
      readonly start: number;
      readonly end: number;
      readonly indices: readonly number[];
      readonly delta: number;
    }
  | { readonly kind: "identity"; readonly start: number; readonly end: number }
  | {
      readonly kind: "constant";
      readonly start: number;
      readonly end: number;
      readonly value: number;
    };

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

function pointInIntervals(point: number, intervals: readonly Interval[]): boolean {
  return intervals.some((interval) => point >= interval.lo && point <= interval.hi);
}

function intersectIntervals(range: Interval, intervals: readonly Interval[]): Interval[] {
  const result: Interval[] = [];
  for (const interval of intervals) {
    const lo = Math.max(range.lo, interval.lo);
    const hi = Math.min(range.hi, interval.hi);
    if (lo <= hi) {
      result.push({ lo, hi });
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

function preimageOfSegment(segment: StepSegment, feasible: readonly Interval[]): Interval[] {
  switch (segment.kind) {
    case "identity":
      return intersectIntervals({ lo: segment.start, hi: segment.end }, feasible);
    case "constant":
      return pointInIntervals(segment.value, feasible)
        ? [{ lo: segment.start, hi: segment.end }]
        : [];
    case "indexed": {
      const hit = maxFeasibleHit(segment.indices, segment.delta, feasible);
      return hit !== undefined && hit >= segment.start
        ? [{ lo: segment.start, hi: Math.min(hit, segment.end) }]
        : [];
    }
  }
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
    kept.push(...sliceIndices(indices, interval.lo - delta, interval.hi - delta));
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
 * Exact backward-forward feasibility over the ordered anchor/chunk sequence.
 * Decomposes each step into its exact-first suffix tier segments (at most 4-8 per step),
 * keeping strictly those positions that can complete sequentially under PatchMatcher rules
 * in linear time without candidate-count cutoffs.
 */
export class SequencePlanner {
  readonly #host: SequenceHost;

  constructor(host: SequenceHost) {
    this.#host = host;
  }

  prune(initialSteps: readonly PlannedStep[]): PlannedStep[] {
    let steps = [...initialSteps];
    if (steps.length <= 1 || !this.hasAmbiguousContextStep(steps)) {
      return steps;
    }
    let changed = true;
    while (changed) {
      const backward = this.pruneBackward(steps, false);
      steps = backward.steps;
      const forward = this.pruneForward(steps);
      steps = forward.steps;
      changed = backward.changed || forward.changed;
    }
    return steps;
  }

  /** Best-effort pruning before reporting errors alongside missing chunks (never throws). */
  pruneBestEffort(initialSteps: readonly PlannedStep[]): PlannedStep[] {
    if (initialSteps.length <= 1 || !this.hasAmbiguousContextStep(initialSteps)) {
      return [...initialSteps];
    }
    return this.pruneBackward(initialSteps, true).steps;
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
      numericHeader || step.scope.numericHeader,
    );
    return this.#host.matcher.findCandidates(pattern, scope);
  }

  private appendPatternSegments(input: {
    readonly step: PlannedStep;
    readonly pattern: readonly string[];
    readonly delta: number;
    readonly start: number;
    readonly clampEnd: number;
    readonly numericHeader: boolean;
    readonly segments: StepSegment[];
  }): number {
    let cursor = input.start;
    while (cursor <= input.clampEnd) {
      const found = this.findForStep(input.step, input.pattern, cursor, input.numericHeader);
      const end = found?.indices.at(-1);
      if (found === undefined || end === undefined) {
        break;
      }
      input.segments.push({
        kind: "indexed",
        start: cursor,
        end: Math.min(end, input.clampEnd),
        indices: found.indices,
        delta: input.delta,
      });
      if (end >= input.clampEnd) {
        return input.clampEnd + 1;
      }
      cursor = end + 1;
    }
    return cursor;
  }

  private appendFallbackSegments(
    step: PlannedStep,
    start: number,
    clampEnd: number,
    segments: StepSegment[],
  ): void {
    if (start > clampEnd) {
      return;
    }
    if (step.kind === "anchor") {
      if (step.numericFallbackAllowsEmpty === true) {
        segments.push({ kind: "identity", start, end: clampEnd });
      } else if (step.numericFallbackPattern !== undefined) {
        this.appendPatternSegments({
          step,
          pattern: step.numericFallbackPattern,
          delta: 1,
          start,
          clampEnd,
          numericHeader: true,
          segments,
        });
      }
      return;
    }
    if (step.retryAllowsEmptyAddition === true) {
      segments.push({ kind: "constant", start, end: clampEnd, value: this.#host.lineCount });
    } else if (step.retryPattern !== undefined && step.retryDelta !== undefined) {
      this.appendPatternSegments({
        step,
        pattern: step.retryPattern,
        delta: step.retryDelta,
        start,
        clampEnd,
        numericHeader: false,
        segments,
      });
    }
  }

  private buildSegments(step: PlannedStep): StepSegment[] {
    if (step.pinnedToPrevious) {
      return [{ kind: "identity", start: 0, end: this.#host.lineCount }];
    }
    if (step.pattern.length === 0) {
      const candidate = maxStartIndex(step);
      return candidate >= 0
        ? [{ kind: "constant", start: 0, end: candidate, value: candidate }]
        : [];
    }
    const segments: StepSegment[] = [];
    const fuzzyStart = this.#host.fuzzyTailStart();
    let cursor = step.scope.start;
    if (cursor < fuzzyStart) {
      // Exact-only prefix before normalized matching becomes eligible at fuzzyStart.
      const exact = this.findForStep(step, step.pattern, cursor, false);
      const end = exact?.indices.at(-1);
      if (exact !== undefined && end !== undefined) {
        segments.push({
          kind: "indexed",
          start: cursor,
          end,
          indices: exact.indices,
          delta: step.delta,
        });
        cursor = end + 1;
      }
      if (cursor < fuzzyStart) {
        this.appendFallbackSegments(step, cursor, fuzzyStart - 1, segments);
        cursor = fuzzyStart;
      }
    }
    cursor = this.appendPatternSegments({
      step,
      pattern: step.pattern,
      delta: step.delta,
      start: cursor,
      clampEnd: this.#host.lineCount,
      numericHeader: false,
      segments,
    });
    this.appendFallbackSegments(step, cursor, this.#host.lineCount, segments);
    return segments;
  }

  private preimageOfStep(step: PlannedStep, feasible: readonly Interval[]): Interval[] {
    if (feasible.length === 0) {
      return [];
    }
    const ranges: Interval[] = [];
    for (const segment of this.buildSegments(step)) {
      ranges.push(...preimageOfSegment(segment, feasible));
    }
    return coalesceIntervals(ranges);
  }

  private pruneBackwardStep(
    step: PlannedStep,
    nextStep: PlannedStep | undefined,
    feasible: readonly Interval[],
    bestEffort: boolean,
  ): PlannedStep | undefined {
    if (step.kind !== "context" || step.pinnedToPrevious || nextStep === undefined) {
      return undefined;
    }
    const filtered = filterIndicesByFeasible(step.indices, step.delta, feasible);
    if (filtered.length === 0) {
      if (!bestEffort) {
        this.throwNarrowedMissing(nextStep, minNextCursor(step));
      }
      return undefined;
    }
    return filtered.length < step.indices.length ? { ...step, indices: filtered } : undefined;
  }

  private pruneBackward(
    steps: readonly PlannedStep[],
    bestEffort: boolean,
  ): { readonly steps: PlannedStep[]; readonly changed: boolean } {
    const next = [...steps];
    let changed = false;
    let feasible: readonly Interval[] = [{ lo: 0, hi: this.#host.lineCount }];
    for (let index = next.length - 1; index >= 0; index--) {
      const step = next[index];
      if (step === undefined) {
        continue;
      }
      const narrowed = this.pruneBackwardStep(step, next[index + 1], feasible, bestEffort);
      if (narrowed !== undefined) {
        next[index] = narrowed;
        changed = true;
      }
      if (index > 0) {
        const prior = this.preimageOfStep(step, feasible);
        feasible = bestEffort && prior.length === 0 ? [{ lo: 0, hi: this.#host.lineCount }] : prior;
      }
    }
    return { steps: next, changed };
  }

  private pruneForward(steps: readonly PlannedStep[]): {
    readonly steps: PlannedStep[];
    readonly changed: boolean;
  } {
    const next = [...steps];
    let changed = false;
    for (let index = 1; index < next.length; index++) {
      const previous = next[index - 1];
      const step = next[index];
      if (previous === undefined || step === undefined) {
        continue;
      }
      if (step.pinnedToPrevious) {
        const pinned = previous.indices.map((value) => value + previous.delta);
        if (pinned.length < step.indices.length) {
          next[index] = { ...step, indices: pinned };
          changed = true;
        }
        continue;
      }
      const floor = minNextCursor(previous);
      const filtered = sliceIndices(step.indices, floor, Number.POSITIVE_INFINITY);
      if (filtered.length === 0) {
        // Re-search in the narrowed suffix before failing: an earlier exact hit may have
        // shadowed a normalized or retry match that exists after `floor`.
        next[index] = this.researchStepFrom(step, floor);
        changed = true;
        continue;
      }
      if (filtered.length < step.indices.length) {
        next[index] = {
          ...step,
          scope: this.#host.scope(
            step.scope.kind,
            step.scope.eof,
            step.chunkNumber,
            floor,
            step.scope.numericHeader,
          ),
          indices: filtered,
        };
        changed = true;
      }
    }
    return { steps: next, changed };
  }

  private researchStepFrom(step: PlannedStep, start: number): PlannedStep {
    const narrowed = this.#host.scope(
      step.scope.kind,
      step.scope.eof,
      step.chunkNumber,
      start,
      step.scope.numericHeader,
    );
    const found =
      step.pattern.length === 0
        ? undefined
        : this.#host.matcher.findCandidates(step.pattern, narrowed);
    if (found !== undefined) {
      return this.withFound(step, narrowed, found);
    }
    const fallback = this.researchFallback(step, narrowed);
    if (fallback !== undefined) {
      return fallback;
    }
    throw this.#host.matcher.missing(step.pattern, narrowed);
  }

  private researchFallback(step: PlannedStep, narrowed: MatchScope): PlannedStep | undefined {
    if (step.kind === "anchor") {
      if (step.numericFallbackPattern !== undefined) {
        const trailingScope = { ...narrowed, numericHeader: true };
        const found = this.#host.matcher.findCandidates(step.numericFallbackPattern, trailingScope);
        return found === undefined
          ? undefined
          : {
              ...this.withFound(step, trailingScope, found),
              pattern: step.numericFallbackPattern,
              numericFallbackPattern: undefined,
              numericFallbackAllowsEmpty: false,
            };
      }
      return undefined;
    }
    if (step.retryPattern !== undefined && step.retryDelta !== undefined) {
      const found = this.#host.matcher.findCandidates(step.retryPattern, narrowed);
      return found === undefined
        ? undefined
        : {
            ...this.withFound(step, narrowed, found),
            lines: step.retryLines ?? step.lines,
            pattern: step.retryPattern,
            delta: step.retryDelta,
            retryLines: undefined,
            retryPattern: undefined,
            retryDelta: undefined,
            retryAllowsEmptyAddition: false,
          };
    }
    if (step.retryAllowsEmptyAddition === true) {
      return {
        ...step,
        lines: step.retryLines ?? step.lines,
        pattern: [],
        delta: 0,
        strategy: "exact",
        includesBomAtZero: false,
        retryLines: undefined,
        retryPattern: undefined,
        retryDelta: undefined,
        retryAllowsEmptyAddition: false,
        scope: narrowed,
        normalize: (text) => text,
        indices: [this.#host.lineCount],
      };
    }
    return undefined;
  }

  private withFound(step: PlannedStep, scope: MatchScope, found: MatchCandidates): PlannedStep {
    return {
      ...step,
      scope,
      strategy: found.strategy,
      includesBomAtZero: found.includesBomAtZero,
      normalize: found.normalize,
      indices: found.indices,
    };
  }

  private throwNarrowedMissing(step: PlannedStep, start: number): never {
    const narrowed = this.#host.scope(
      step.scope.kind,
      step.scope.eof,
      step.chunkNumber,
      start,
      step.scope.numericHeader,
    );
    throw this.#host.matcher.missing(step.pattern, narrowed);
  }
}

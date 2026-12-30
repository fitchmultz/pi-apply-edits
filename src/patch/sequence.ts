import {
  isNonEmptyIndices,
  patternWithinCorrectionLimits,
  type MatchCandidates,
  type MatchScope,
  type NonEmptyIndices,
  type PatchMatcher,
} from "./matching.ts";
import type { PatchMatch, ReadonlyPatchChunk } from "./source.ts";

export type ChunkLine = ReadonlyPatchChunk["lines"][number];
export type NonEmptyPattern = readonly [string, ...string[]];
export type AdditionPlacement = "pinned" | "eof";

export function isNonEmptyPattern(values: readonly string[]): values is NonEmptyPattern {
  return values.length > 0;
}

export interface PatternSpec {
  readonly pattern: NonEmptyPattern;
  readonly delta: number;
}

export type AnchorFallback =
  | { readonly kind: "none" }
  | { readonly kind: "discard-numeric" }
  | { readonly kind: "trailing-numeric"; readonly pattern: readonly [string] };

export type ContextRetry =
  | { readonly kind: "none" }
  | { readonly kind: "pattern"; readonly spec: PatternSpec }
  | { readonly kind: "empty-addition"; readonly placement: AdditionPlacement };

export type ContextTransition =
  | { readonly kind: "addition"; readonly placement: AdditionPlacement }
  | { readonly kind: "match"; readonly primary: PatternSpec; readonly retry: ContextRetry };

interface PlannedStepBase {
  readonly chunkNumber: number;
  readonly delta: number;
  readonly strategy: PatchMatch["strategy"];
  readonly includesBomAtZero: boolean;
  readonly scope: MatchScope;
  readonly normalize: (text: string) => string;
  readonly indices: NonEmptyIndices;
}

export interface PlannedAnchorStep extends PlannedStepBase {
  readonly kind: "anchor";
  readonly delta: 1;
  readonly primaryPattern: readonly [string];
  readonly fallback: AnchorFallback;
}

export interface PlannedContextStep extends PlannedStepBase {
  readonly kind: "context";
  readonly lines: readonly ChunkLine[];
  readonly pinnedToAnchor: boolean;
  readonly transition: ContextTransition;
}

export type PlannedStep = PlannedAnchorStep | PlannedContextStep;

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
  const trimmed = lines.flatMap((line, index) => {
    const kind = lineKind(
      line.kind !== "add" && index !== oldEnd,
      line.kind !== "delete" && !(dropNew && index === newEnd),
    );
    return kind === undefined ? [] : [{ kind, text: line.text }];
  });
  return trimmed.length === 0 ? undefined : trimmed;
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
  return step.indices[0] + step.delta;
}

function maxStartIndex(step: PlannedStep): number {
  return step.indices.at(-1) ?? step.indices[0];
}

function sliceIndices(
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

function appendIntersection(
  lo: number,
  hi: number,
  feasible: readonly Interval[],
  out: Interval[],
): void {
  for (const interval of feasible) {
    const start = Math.max(lo, interval.lo);
    const end = Math.min(hi, interval.hi);
    if (start <= end) {
      out.push({ lo: start, hi: end });
    }
  }
}

function containsPoint(feasible: readonly Interval[], point: number): boolean {
  return feasible.some((interval) => point >= interval.lo && point <= interval.hi);
}

function lastFeasibleStart(feasible: readonly Interval[], delta: number): number {
  const last = feasible.at(-1);
  return last === undefined ? -1 : last.hi - delta;
}

function hasEmptyAdditionRetry(step: PlannedStep): step is PlannedContextStep {
  return (
    step.kind === "context" &&
    step.transition.kind === "match" &&
    step.transition.retry.kind === "empty-addition"
  );
}

function fallbackCanHit(
  step: PlannedStep,
  cursor: number,
  feasible: readonly Interval[],
  lineCount: number,
): boolean {
  if (step.kind === "anchor") {
    switch (step.fallback.kind) {
      case "none":
        return false;
      case "discard-numeric":
        return cursor <= lastFeasibleStart(feasible, 0);
      case "trailing-numeric":
        return cursor <= lastFeasibleStart(feasible, 1);
    }
  }
  if (step.transition.kind === "addition") {
    return false;
  }
  const { retry } = step.transition;
  switch (retry.kind) {
    case "none":
      return false;
    case "pattern":
      return cursor <= lastFeasibleStart(feasible, retry.spec.delta);
    case "empty-addition":
      return retry.placement === "eof"
        ? containsPoint(feasible, lineCount)
        : cursor <= lastFeasibleStart(feasible, 0);
  }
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
  indices: NonEmptyIndices,
  delta: number,
  feasible: readonly Interval[],
): readonly number[] {
  if (feasible.length === 0) {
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
  #fuzzyStart: number | undefined;

  constructor(host: SequenceHost) {
    this.#host = host;
  }

  prune(initialSteps: readonly PlannedStep[]): PlannedStep[] {
    return this.pruneBackward(initialSteps, false);
  }

  /** Best-effort pruning before reporting errors alongside missing chunks (never throws). */
  pruneBestEffort(initialSteps: readonly PlannedStep[]): PlannedStep[] {
    return this.pruneBackward(initialSteps, true);
  }

  private findForStep(
    step: PlannedStep,
    pattern: NonEmptyPattern,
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
    readonly spec: PatternSpec;
    readonly start: number;
    readonly clampEnd: number;
    readonly feasible: readonly Interval[];
    readonly fallbackFeasible?: readonly Interval[];
    readonly numericHeader: boolean;
    readonly ranges: Interval[];
  }): number {
    let cursor = input.start;
    // A fallback needs the primary tier's last hit even when the hit itself isn't feasible.
    const lastStart = Math.min(input.clampEnd, this.#host.lineCount - input.spec.pattern.length);
    const limit =
      input.fallbackFeasible !== undefined &&
      fallbackCanHit(input.step, cursor, input.fallbackFeasible, this.#host.lineCount)
        ? lastStart
        : Math.min(lastStart, lastFeasibleStart(input.feasible, input.spec.delta));
    while (cursor <= limit) {
      const found = this.findForStep(input.step, input.spec.pattern, cursor, input.numericHeader);
      if (found === undefined) {
        break;
      }
      const end = found.indices.at(-1) ?? found.indices[0];
      const hit = maxFeasibleHit(found.indices, input.spec.delta, input.feasible);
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

  private collectAnchorFallback(input: {
    readonly step: PlannedAnchorStep;
    readonly start: number;
    readonly clampEnd: number;
    readonly feasible: readonly Interval[];
    readonly ranges: Interval[];
  }): void {
    const { step, start, clampEnd, feasible, ranges } = input;
    if (start > clampEnd) {
      return;
    }
    switch (step.fallback.kind) {
      case "none":
        return;
      case "discard-numeric":
        appendIntersection(start, clampEnd, feasible, ranges);
        return;
      case "trailing-numeric":
        this.collectPatternPreimage({
          step,
          spec: { pattern: step.fallback.pattern, delta: 1 },
          start,
          clampEnd,
          feasible,
          numericHeader: true,
          ranges,
        });
        return;
    }
  }

  private collectContextRetry(input: {
    readonly step: PlannedContextStep;
    readonly retry: ContextRetry;
    readonly start: number;
    readonly clampEnd: number;
    readonly feasible: readonly Interval[];
    readonly ranges: Interval[];
  }): void {
    const { step, retry, start, clampEnd, feasible, ranges } = input;
    if (start > clampEnd) {
      return;
    }
    switch (retry.kind) {
      case "none":
        return;
      case "empty-addition":
        switch (retry.placement) {
          case "pinned":
            appendIntersection(start, clampEnd, feasible, ranges);
            return;
          case "eof":
            if (containsPoint(feasible, this.#host.lineCount)) {
              ranges.push({ lo: start, hi: clampEnd });
            }
            return;
        }
      case "pattern":
        this.collectPatternPreimage({
          step,
          spec: retry.spec,
          start,
          clampEnd,
          feasible,
          numericHeader: false,
          ranges,
        });
        return;
    }
  }

  private collectTieredPreimage(input: {
    readonly step: PlannedStep;
    readonly primary: PatternSpec;
    readonly feasible: readonly Interval[];
    readonly fallbackFeasible: readonly Interval[];
    readonly collectFallback: (start: number, clampEnd: number, ranges: Interval[]) => void;
  }): Interval[] {
    const ranges: Interval[] = [];
    let cursor = input.step.scope.start;
    const fuzzyStart = input.step.scope.eof
      ? 0
      : (this.#fuzzyStart ??= this.#host.fuzzyTailStart());
    const splitPrefix = cursor < fuzzyStart;
    if (splitPrefix) {
      cursor = this.collectExactPrefixPreimage({ ...input, start: cursor, fuzzyStart, ranges });
    }
    // An exact-only pattern cannot acquire a new tier at the fuzzy boundary.
    if (!splitPrefix || patternWithinCorrectionLimits(input.primary.pattern)) {
      cursor = this.collectPatternPreimage({
        step: input.step,
        spec: input.primary,
        start: cursor,
        clampEnd: this.#host.lineCount,
        feasible: input.feasible,
        fallbackFeasible: input.fallbackFeasible,
        numericHeader: false,
        ranges,
      });
    }
    input.collectFallback(cursor, this.#host.lineCount, ranges);
    return coalesceIntervals(ranges);
  }

  private collectExactPrefixPreimage(input: {
    readonly step: PlannedStep;
    readonly primary: PatternSpec;
    readonly start: number;
    readonly fuzzyStart: number;
    readonly feasible: readonly Interval[];
    readonly fallbackFeasible: readonly Interval[];
    readonly collectFallback: (start: number, clampEnd: number, ranges: Interval[]) => void;
    readonly ranges: Interval[];
  }): number {
    let cursor = input.start;
    if (
      cursor > lastFeasibleStart(input.feasible, input.primary.delta) &&
      !fallbackCanHit(input.step, cursor, input.fallbackFeasible, this.#host.lineCount)
    ) {
      return cursor;
    }
    const exact =
      cursor <= this.#host.lineCount - input.primary.pattern.length
        ? this.findForStep(input.step, input.primary.pattern, cursor, false)
        : undefined;
    if (exact !== undefined) {
      const end = exact.indices.at(-1) ?? exact.indices[0];
      const hit = maxFeasibleHit(exact.indices, input.primary.delta, input.feasible);
      if (hit !== undefined && hit >= cursor) {
        input.ranges.push({ lo: cursor, hi: hit });
      }
      cursor = end + 1;
    }
    if (cursor < input.fuzzyStart) {
      input.collectFallback(cursor, input.fuzzyStart - 1, input.ranges);
      cursor = input.fuzzyStart;
    }
    return cursor;
  }

  private preimageOfStep(
    step: PlannedStep,
    feasible: readonly Interval[],
    anchorFallbackFeasible: readonly Interval[] = feasible,
  ): Interval[] {
    if (feasible.length === 0) {
      return [];
    }
    switch (step.kind) {
      case "anchor":
        return this.collectTieredPreimage({
          step,
          primary: { pattern: step.primaryPattern, delta: step.delta },
          feasible,
          fallbackFeasible: anchorFallbackFeasible,
          collectFallback: (start, clampEnd, ranges) => {
            this.collectAnchorFallback({
              step,
              start,
              clampEnd,
              feasible: anchorFallbackFeasible,
              ranges,
            });
          },
        });
      case "context":
        return this.preimageOfContext(step, feasible);
    }
  }

  private preimageOfContext(step: PlannedContextStep, feasible: readonly Interval[]): Interval[] {
    switch (step.transition.kind) {
      case "addition":
        switch (step.transition.placement) {
          case "pinned":
            return [...feasible];
          case "eof": {
            const candidate = maxStartIndex(step);
            return containsPoint(feasible, candidate) ? [{ lo: 0, hi: candidate }] : [];
          }
        }
      case "match": {
        const { primary, retry } = step.transition;
        return this.collectTieredPreimage({
          step,
          primary,
          feasible,
          fallbackFeasible: feasible,
          collectFallback: (start, clampEnd, ranges) => {
            this.collectContextRetry({ step, retry, start, clampEnd, feasible, ranges });
          },
        });
      }
    }
  }

  private pruneBackwardStep(
    step: PlannedStep,
    nextStep: PlannedStep | undefined,
    feasible: readonly Interval[],
  ): PlannedStep | undefined {
    if (step.kind !== "context" || step.pinnedToAnchor || nextStep === undefined) {
      return undefined;
    }
    const filtered = filterIndicesByFeasible(step.indices, step.delta, feasible);
    if (!isNonEmptyIndices(filtered) || filtered.length >= step.indices.length) {
      return undefined;
    }
    return { ...step, indices: filtered };
  }

  private nextRecoveredFeasible(
    step: PlannedStep,
    feasible: readonly Interval[],
    current: readonly Interval[] | undefined,
  ): readonly Interval[] | undefined {
    if (
      step.kind === "context" &&
      step.transition.kind === "match" &&
      step.transition.retry.kind === "empty-addition"
    ) {
      return this.preimageOfContext(
        { ...step, transition: { ...step.transition, retry: { kind: "none" } } },
        feasible,
      );
    }
    return step.kind === "anchor" && current !== undefined
      ? this.preimageOfStep(step, current, current)
      : current;
  }

  private firstRecoverableAnchor(
    steps: readonly PlannedStep[],
    index: number,
    chunk: number,
  ): number {
    let first = index;
    for (let prior = index - 1; prior >= 0; prior--) {
      const step = steps[prior];
      if (step?.chunkNumber !== chunk) {
        break;
      }
      if (step.kind === "anchor" && step.fallback.kind !== "none") {
        first = prior;
      }
    }
    return first;
  }

  private pruneBackward(steps: readonly PlannedStep[], bestEffort: boolean): PlannedStep[] {
    const next = [...steps];
    if (next.length <= 1) {
      return next;
    }
    const firstAmbiguous = next.findIndex(
      (step) => step.kind === "context" && !step.pinnedToAnchor && step.indices.length > 1,
    );
    if (firstAmbiguous === -1) {
      return next;
    }
    let feasible: readonly Interval[] = [{ lo: 0, hi: this.#host.lineCount }];
    let recoveredChunkNumber: number | undefined;
    let recoveredFeasible: readonly Interval[] | undefined;
    let firstRecoverableAnchor = next.length;
    for (let index = next.length - 1; index >= firstAmbiguous; index--) {
      const step = next[index];
      if (step === undefined) {
        continue;
      }
      if (recoveredChunkNumber !== step.chunkNumber) {
        recoveredChunkNumber = step.chunkNumber;
        recoveredFeasible = undefined;
        firstRecoverableAnchor = index;
      }
      const narrowed = this.pruneBackwardStep(step, next[index + 1], feasible);
      if (narrowed !== undefined) {
        next[index] = narrowed;
      }
      if (index === firstAmbiguous) {
        break;
      }
      const anchorFallback =
        step.kind === "anchor" && recoveredFeasible !== undefined ? recoveredFeasible : feasible;
      const prior = this.preimageOfStep(step, feasible, anchorFallback);
      if (prior.length === 0) {
        if (!bestEffort) {
          break;
        }
        feasible = [{ lo: 0, hi: this.#host.lineCount }];
        recoveredFeasible = undefined;
        continue;
      }
      if (hasEmptyAdditionRetry(step)) {
        firstRecoverableAnchor = this.firstRecoverableAnchor(next, index, step.chunkNumber);
      }
      if (index > firstRecoverableAnchor) {
        recoveredFeasible = this.nextRecoveredFeasible(step, feasible, recoveredFeasible);
      }
      feasible = prior;
    }
    return next;
  }
}

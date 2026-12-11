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
  readonly retryPattern?: readonly string[] | undefined;
  readonly retryDelta?: number | undefined;
  readonly retryAllowsEmptyAddition?: boolean | undefined;
  readonly numericFallbackPattern?: readonly string[] | undefined;
  readonly numericFallbackAllowsEmpty?: boolean | undefined;
  readonly scope: MatchScope;
  readonly normalize: (text: string) => string;
  readonly indices: readonly number[];
  readonly replan?: ((start: number) => PlannedStep) | undefined;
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
 * Backward-forward feasibility narrowing over the ordered anchor/chunk sequence.
 * Walks each step's exact-first suffix tiers (at most 4-8 per step) to compute the sound
 * upper incoming-cursor bound in linear time without candidate-count cutoffs.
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

  private maxPatternStart(input: {
    readonly step: PlannedStep;
    readonly pattern: readonly string[];
    readonly delta: number;
    readonly start: number;
    readonly clampEnd: number;
    readonly limit: number;
    readonly numericHeader: boolean;
  }): { readonly best: number; readonly nextCursor: number } {
    let cursor = input.start;
    let best = -1;
    while (cursor <= input.clampEnd) {
      const found = this.findForStep(input.step, input.pattern, cursor, input.numericHeader);
      const end = found?.indices.at(-1);
      if (found === undefined || end === undefined) {
        break;
      }
      const hit = largestAtMost(found.indices, input.limit - input.delta);
      if (hit !== undefined && hit >= cursor) {
        best = Math.max(best, Math.min(hit, input.clampEnd));
      }
      if (end >= input.clampEnd) {
        return { best, nextCursor: input.clampEnd + 1 };
      }
      cursor = end + 1;
    }
    return { best, nextCursor: cursor };
  }

  private maxFallbackStart(
    step: PlannedStep,
    start: number,
    clampEnd: number,
    limit: number,
  ): number {
    if (start > clampEnd) {
      return -1;
    }
    if (step.kind === "anchor") {
      if (step.numericFallbackAllowsEmpty === true) {
        return Math.min(limit, clampEnd);
      }
      if (step.numericFallbackPattern !== undefined) {
        return this.maxPatternStart({
          step,
          pattern: step.numericFallbackPattern,
          delta: 1,
          start,
          clampEnd,
          limit,
          numericHeader: true,
        }).best;
      }
      return -1;
    }
    if (step.retryAllowsEmptyAddition === true) {
      return this.#host.lineCount <= limit ? clampEnd : -1;
    }
    if (step.retryPattern !== undefined && step.retryDelta !== undefined) {
      return this.maxPatternStart({
        step,
        pattern: step.retryPattern,
        delta: step.retryDelta,
        start,
        clampEnd,
        limit,
        numericHeader: false,
      }).best;
    }
    return -1;
  }

  private maxFeasibleStart(step: PlannedStep, limit: number): number {
    if (
      limit < 0 ||
      step.pinnedToPrevious ||
      (step.kind === "anchor" && step.pattern.length === 0)
    ) {
      return limit < 0 ? -1 : limit;
    }
    if (step.pattern.length === 0) {
      const candidate = maxStartIndex(step);
      return candidate >= 0 && candidate <= limit ? candidate : -1;
    }
    const fuzzyStart = this.#host.fuzzyTailStart();
    let cursor = step.scope.start;
    let best = -1;
    if (cursor < fuzzyStart) {
      const prefix = this.maxExactPrefixStart(step, cursor, fuzzyStart, limit);
      best = prefix.best;
      cursor = prefix.cursor;
    }
    const primary = this.maxPatternStart({
      step,
      pattern: step.pattern,
      delta: step.delta,
      start: cursor,
      clampEnd: this.#host.lineCount,
      limit,
      numericHeader: false,
    });
    best = Math.max(best, primary.best);
    return Math.max(
      best,
      this.maxFallbackStart(step, primary.nextCursor, this.#host.lineCount, limit),
    );
  }

  private maxExactPrefixStart(
    step: PlannedStep,
    start: number,
    fuzzyStart: number,
    limit: number,
  ): { readonly best: number; readonly cursor: number } {
    let cursor = start;
    let best = -1;
    const exact = this.findForStep(step, step.pattern, cursor, false);
    const end = exact?.indices.at(-1);
    if (exact !== undefined && end !== undefined) {
      const hit = largestAtMost(exact.indices, limit - step.delta);
      if (hit !== undefined && hit >= cursor) {
        best = hit;
      }
      cursor = end + 1;
    }
    if (cursor < fuzzyStart) {
      best = Math.max(best, this.maxFallbackStart(step, cursor, fuzzyStart - 1, limit));
      cursor = fuzzyStart;
    }
    return { best, cursor };
  }

  private pruneBackwardStep(
    step: PlannedStep,
    nextStep: PlannedStep | undefined,
    limit: number,
    bestEffort: boolean,
  ): PlannedStep | undefined {
    if (step.kind !== "context" || step.pinnedToPrevious || nextStep === undefined) {
      return undefined;
    }
    const filtered = sliceIndices(step.indices, Number.NEGATIVE_INFINITY, limit - step.delta);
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
    let limit = this.#host.lineCount;
    for (let index = next.length - 1; index >= 0; index--) {
      const step = next[index];
      if (step === undefined) {
        continue;
      }
      const narrowed = this.pruneBackwardStep(step, next[index + 1], limit, bestEffort);
      if (narrowed !== undefined) {
        next[index] = narrowed;
        changed = true;
      }
      if (index > 0) {
        const prior = this.maxFeasibleStart(step, limit);
        limit = bestEffort && prior < 0 ? this.#host.lineCount : prior;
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
        next[index] =
          step.replan === undefined ? this.throwNarrowedMissing(step, floor) : step.replan(floor);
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

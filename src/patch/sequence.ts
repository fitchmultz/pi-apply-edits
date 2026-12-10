import type { MatchScope, PatchMatcher } from "./matching.ts";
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
 * Forward-backward interval feasibility over the ordered anchor/chunk sequence.
 * Keeps only positions that belong to at least one valid strictly-ordered sequence under
 * exact-first matching rules, never pruning a candidate that could complete under a weaker
 * normalization tier or fallback in a later suffix.
 */
export class SequencePlanner {
  readonly #host: SequenceHost;

  constructor(host: SequenceHost) {
    this.#host = host;
  }

  prune(initialSteps: readonly PlannedStep[]): PlannedStep[] {
    let steps = [...initialSteps];
    if (steps.length <= 1) {
      return steps;
    }
    const upperBounds = this.hasAmbiguousContextStep(steps)
      ? this.computeUpperStartBounds(steps)
      : undefined;
    let changed = true;
    while (changed) {
      const backward = this.pruneBackward(steps, upperBounds, false);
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
    const upperBounds = this.computeUpperStartBounds(initialSteps);
    return this.pruneBackward(initialSteps, upperBounds, true).steps;
  }

  private hasAmbiguousContextStep(steps: readonly PlannedStep[]): boolean {
    return steps.some(
      (step) => step.kind === "context" && !step.pinnedToPrevious && step.indices.length > 1,
    );
  }

  private latestPatternStart(
    pattern: readonly string[] | undefined,
    delta: number | undefined,
    scope: MatchScope,
    limit: number,
    fuzzyTailStart: number,
  ): number {
    if (pattern === undefined || delta === undefined) {
      return -1;
    }
    const maxStart = limit - delta;
    if (maxStart < scope.start) {
      return -1;
    }
    return (
      this.#host.matcher.latestMatchAcrossAllPasses(pattern, scope, maxStart, fuzzyTailStart) ?? -1
    );
  }

  private maxValidStartForStep(step: PlannedStep, limit: number, fuzzyTailStart: number): number {
    if (
      step.pinnedToPrevious ||
      step.retryAllowsEmptyAddition === true ||
      step.numericFallbackAllowsEmpty === true
    ) {
      return Math.min(limit, this.#host.lineCount);
    }
    if (step.pattern.length === 0) {
      const candidate = maxStartIndex(step);
      return candidate >= 0 && candidate <= limit ? candidate : -1;
    }
    return Math.max(
      this.latestPatternStart(step.pattern, step.delta, step.scope, limit, fuzzyTailStart),
      this.latestPatternStart(
        step.retryPattern,
        step.retryDelta,
        step.scope,
        limit,
        fuzzyTailStart,
      ),
      this.latestPatternStart(step.numericFallbackPattern, 1, step.scope, limit, fuzzyTailStart),
    );
  }

  private computeUpperStartBounds(steps: readonly PlannedStep[]): readonly number[] {
    const bounds = Array.from<number>({ length: steps.length }).fill(this.#host.lineCount);
    const fuzzyTailStart = this.#host.fuzzyTailStart();
    let limit = this.#host.lineCount;
    for (let index = steps.length - 1; index >= 0; index--) {
      const step = steps[index];
      if (step === undefined) {
        continue;
      }
      const upper = this.maxValidStartForStep(step, limit, fuzzyTailStart);
      bounds[index] = upper;
      limit = upper;
    }
    return bounds;
  }

  private earliestStepAdvance(step: PlannedStep, start: number): number | undefined {
    if (step.pinnedToPrevious) {
      return start;
    }
    if (step.pattern.length === 0) {
      const candidate = maxStartIndex(step);
      return candidate >= start ? candidate : undefined;
    }
    const scope = this.#host.scope(
      step.scope.kind,
      step.scope.eof,
      step.chunkNumber,
      start,
      step.scope.numericHeader,
    );
    const primary = this.#host.matcher.findCandidates(step.pattern, scope);
    if (primary !== undefined && primary.indices[0] !== undefined) {
      return primary.indices[0] + step.delta;
    }
    return step.kind === "anchor"
      ? this.earliestAnchorFallback(step, start, scope)
      : this.earliestContextFallback(step, scope);
  }

  private earliestAnchorFallback(
    step: PlannedStep,
    start: number,
    scope: MatchScope,
  ): number | undefined {
    if (step.numericFallbackAllowsEmpty === true) {
      return start;
    }
    if (step.numericFallbackPattern === undefined) {
      return undefined;
    }
    const fallback = this.#host.matcher.findCandidates(step.numericFallbackPattern, {
      ...scope,
      numericHeader: true,
    });
    return fallback?.indices[0] === undefined ? undefined : fallback.indices[0] + 1;
  }

  private earliestContextFallback(step: PlannedStep, scope: MatchScope): number | undefined {
    if (step.retryAllowsEmptyAddition === true) {
      return this.#host.lineCount;
    }
    if (step.retryPattern === undefined || step.retryDelta === undefined) {
      return undefined;
    }
    const retry = this.#host.matcher.findCandidates(step.retryPattern, scope);
    return retry?.indices[0] === undefined ? undefined : retry.indices[0] + step.retryDelta;
  }

  private canCompleteFrom(
    steps: readonly PlannedStep[],
    startStep: number,
    startCursor: number,
  ): boolean {
    let cursor = startCursor;
    for (let index = startStep; index < steps.length; index++) {
      const step = steps[index];
      if (step === undefined) {
        continue;
      }
      const nextCursor = this.earliestStepAdvance(step, cursor);
      if (nextCursor === undefined) {
        return false;
      }
      cursor = nextCursor;
    }
    return true;
  }

  private filterBackwardCandidates(
    steps: readonly PlannedStep[],
    index: number,
    step: PlannedStep,
    nextStep: PlannedStep,
    soundLimit: number | undefined,
  ): readonly number[] {
    const candidateLimit = maxStartIndex(nextStep);
    if (soundLimit === undefined || soundLimit <= candidateLimit) {
      return sliceIndices(step.indices, Number.NEGATIVE_INFINITY, candidateLimit - step.delta);
    }
    const base = sliceIndices(step.indices, Number.NEGATIVE_INFINITY, candidateLimit - step.delta);
    const extra = sliceIndices(
      step.indices,
      candidateLimit - step.delta + 1,
      soundLimit - step.delta,
    );
    if (extra.length === 0) {
      return base;
    }
    // Keep conservative sound bounds on huge repeated bands to guarantee linear time.
    if (extra.length > 32) {
      return sliceIndices(step.indices, Number.NEGATIVE_INFINITY, soundLimit - step.delta);
    }
    const verifiedExtra = extra.filter((value) =>
      this.canCompleteFrom(steps, index + 1, value + step.delta),
    );
    return verifiedExtra.length === 0 ? base : [...base, ...verifiedExtra];
  }

  private pruneBackward(
    steps: readonly PlannedStep[],
    upperBounds: readonly number[] | undefined,
    bestEffort: boolean,
  ): { readonly steps: PlannedStep[]; readonly changed: boolean } {
    const next = [...steps];
    let changed = false;
    for (let index = next.length - 2; index >= 0; index--) {
      const step = next[index];
      const nextStep = next[index + 1];
      if (step === undefined || nextStep === undefined || step.kind === "anchor") {
        continue;
      }
      const filtered = this.filterBackwardCandidates(
        next,
        index,
        step,
        nextStep,
        upperBounds?.[index + 1],
      );
      if (filtered.length === 0) {
        if (bestEffort) {
          continue;
        }
        this.throwNarrowedMissing(nextStep, minNextCursor(step));
      }
      if (filtered.length < step.indices.length) {
        next[index] = { ...step, indices: filtered };
        changed = true;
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
        // shadowed a normalized match that exists after `floor`.
        next[index] = this.researchStepFrom(step, floor);
        changed = true;
        continue;
      }
      if (filtered.length < step.indices.length) {
        next[index] = { ...step, indices: filtered };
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
    if (found === undefined) {
      throw this.#host.matcher.missing(step.pattern, narrowed);
    }
    return {
      ...step,
      scope: narrowed,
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

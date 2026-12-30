// Adapted from OpenAI Codex's file_update; provenance and license in parser.ts.
import {
  FUZZY_CONTENT_CHARS,
  FUZZY_CONTENT_LINES,
  MAX_EDIT_EXPANSION_CHARS,
  MAX_REPORTED_FAILURES,
} from "../editing/contracts.ts";
import {
  PatchMatcher,
  mapNonEmptyIndices,
  type ContextMatch,
  type MatchCandidates,
  type MatchScope,
  type NonEmptyIndices,
} from "./matching.ts";
import {
  MAX_CHUNKS,
  splitLines,
  validateText,
  type PatchMatch,
  type ReadonlyPatchChunk,
  type ReadonlyPatchUpdate,
  type SourceLine,
} from "./source.ts";

import {
  chunkFailure,
  trimWhitespace,
  UNIFIED_DIFF_ANCHOR,
  type ChunkError,
} from "./diagnostics.ts";
import {
  SequencePlanner,
  chunkCursorDelta,
  isNonEmptyPattern,
  minNextCursor,
  oldSide,
  withoutFinalNewline,
  type AdditionPlacement,
  type AnchorFallback,
  type ChunkLine,
  type ContextRetry,
  type NonEmptyPattern,
  type PlannedAnchorStep,
  type PlannedContextStep,
  type PlannedStep,
} from "./sequence.ts";

interface Replacement {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}
interface ReplacementRun {
  readonly start: number;
  readonly end: number;
  readonly added: readonly string[];
  readonly includesBom: boolean;
}
interface MissingChunk {
  readonly chunkNumber: number;
  readonly message: () => string;
}
type AnchorPlanResult =
  | {
      readonly kind: "matched";
      readonly step: PlannedAnchorStep;
      readonly recoveredNumericHeader: boolean;
    }
  | { readonly kind: "discarded-numeric" }
  | { readonly kind: "error"; readonly message: () => string };
type ContextPlanResult =
  | { readonly kind: "matched"; readonly step: PlannedContextStep }
  | { readonly kind: "error"; readonly message: () => string };

/** Each call allocates a fresh result; ownership transfers to the caller. */
interface PatchUpdateResult {
  text: string;
  matches: PatchMatch[];
}

function anchorFallback(isNumeric: boolean, hasContext: boolean, trailing: string): AnchorFallback {
  if (!isNumeric || !hasContext) {
    return { kind: "none" };
  }
  return trailing.length > 0
    ? { kind: "trailing-numeric", pattern: [trailing] }
    : { kind: "discard-numeric" };
}

function additionPlacement(
  chunk: ReadonlyPatchChunk,
  previousAnchor: PlannedAnchorStep | undefined,
): AdditionPlacement {
  return previousAnchor !== undefined && !chunk.endOfFile ? "pinned" : "eof";
}

function contextRetry(
  chunk: ReadonlyPatchChunk,
  retryLines: readonly ChunkLine[] | undefined,
  recoveredAnchor: boolean,
  previousAnchor: PlannedAnchorStep | undefined,
): ContextRetry {
  if (retryLines === undefined) {
    return { kind: "none" };
  }
  const retryContext = oldSide(retryLines);
  if (isNonEmptyPattern(retryContext)) {
    return {
      kind: "pattern",
      spec: { pattern: retryContext, delta: chunkCursorDelta(retryLines) },
    };
  }
  return recoveredAnchor || !retryLines.some((line) => line.kind === "add")
    ? { kind: "none" }
    : { kind: "empty-addition", placement: additionPlacement(chunk, previousAnchor) };
}

/** A chunk needs one context and a unique match for every non-discarded anchor. */
function resolvedContexts(steps: readonly PlannedStep[]): Map<number, PlannedContextStep> {
  const resolved = new Map<number, PlannedContextStep>();
  let ambiguous: number | undefined;
  for (const step of steps) {
    if (step.indices.length > 1) {
      ambiguous = step.chunkNumber;
    } else if (step.kind === "context" && step.chunkNumber !== ambiguous) {
      resolved.set(step.chunkNumber, step);
    }
  }
  return resolved;
}

/** Plans against original bytes; only this owner advances scope and expansion accounting. */
class PatchUpdater {
  readonly #bom: string;
  readonly #body: string;
  readonly #lines: readonly SourceLine[];
  readonly #matcher: PatchMatcher;
  readonly #sequence: SequencePlanner;
  readonly #matches: PatchMatch[] = [];
  readonly #replacements: Replacement[] = [];
  #wroteAtStart = false;
  #projectedLength: number;

  constructor(original: string) {
    validateText(original, "Original text");
    this.#bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
    this.#body = original.slice(this.#bom.length);
    this.#lines = splitLines(this.#body);
    this.#matcher = new PatchMatcher(
      this.#lines.map((line) => line.text),
      this.#bom,
      (line) => this.#body.length - this.offsetAt(line),
    );
    this.#sequence = new SequencePlanner({
      lineCount: this.#lines.length,
      matcher: this.#matcher,
      fuzzyTailStart: () => this.fuzzyTailStart(),
      scope: (kind, eof, chunk, start, numericHeader) =>
        this.scope(kind, eof, chunk, start, numericHeader),
    });
    this.#projectedLength = this.#body.length;
  }

  apply(operation: ReadonlyPatchUpdate): PatchUpdateResult {
    if (operation.chunks.length > MAX_CHUNKS) {
      throw new Error(`update cannot contain more than ${MAX_CHUNKS} chunks`);
    }
    const { steps, errors, totalErrors } = this.planSteps(operation.chunks);
    const ambiguity = this.collectAmbiguousSteps(steps, operation.chunks, errors);
    if (totalErrors + ambiguity.total > 0) {
      const missing = errors.map(({ chunkNumber, message }) => ({
        chunkNumber,
        message: message(),
      }));
      throw chunkFailure([...missing, ...ambiguity.errors], totalErrors + ambiguity.total);
    }
    this.commitSteps(steps);
    return { text: this.reconstruct(), matches: this.#matches };
  }

  private offsetAt(line: number): number {
    return this.#lines[line]?.start ?? this.#body.length;
  }

  private lineAt(index: number): SourceLine | undefined {
    return index < 0 ? undefined : this.#lines.at(index);
  }

  private fuzzyTailStart(): number {
    if (this.#lines.length <= FUZZY_CONTENT_LINES && this.#body.length <= FUZZY_CONTENT_CHARS) {
      return 0;
    }
    const minByLines = Math.max(0, this.#lines.length - FUZZY_CONTENT_LINES);
    const minCharOffset = Math.max(0, this.#body.length - FUZZY_CONTENT_CHARS);
    let low = minByLines;
    let high = this.#lines.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.offsetAt(mid) < minCharOffset) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    return low;
  }

  private scope(
    kind: MatchScope["kind"],
    eof: boolean,
    chunk: number,
    start: number,
    numericHeader?: boolean,
  ): MatchScope {
    const precedingChars = this.offsetAt(start);
    return {
      start,
      eof,
      scopedChars: this.#body.length - precedingChars,
      precedingChars,
      kind,
      chunk,
      ...(numericHeader === true ? { numericHeader: true } : {}),
    };
  }

  private planAnchorStep(
    anchor: string,
    chunkNumber: number,
    hasContext: boolean,
    minStart: number,
  ): AnchorPlanResult {
    const scope = this.scope("anchor", false, chunkNumber, minStart);
    const numeric = UNIFIED_DIFF_ANCHOR.exec(anchor);
    const trailing = trimWhitespace(numeric?.[1] ?? "");
    const literal = this.#matcher.findCandidates([anchor], scope);
    if (literal !== undefined) {
      return {
        kind: "matched",
        step: this.buildAnchorStep({
          chunkNumber,
          primaryPattern: [anchor],
          scope,
          found: literal,
          fallback: anchorFallback(numeric !== null, hasContext, trailing),
        }),
        recoveredNumericHeader: false,
      };
    }
    return this.planNumericAnchorFallback({
      anchor,
      trailing,
      isNumeric: numeric !== null,
      hasContext,
      chunkNumber,
      minStart,
      scope,
    });
  }

  private planNumericAnchorFallback(input: {
    readonly anchor: string;
    readonly trailing: string;
    readonly isNumeric: boolean;
    readonly hasContext: boolean;
    readonly chunkNumber: number;
    readonly minStart: number;
    readonly scope: MatchScope;
  }): AnchorPlanResult {
    if (!input.isNumeric || !input.hasContext) {
      return {
        kind: "error",
        message: this.#matcher.missing([input.anchor], {
          ...input.scope,
          numericHeader: input.isNumeric,
        }),
      };
    }
    if (input.trailing.length === 0) {
      return { kind: "discarded-numeric" };
    }
    const trailingScope = this.scope("anchor", false, input.chunkNumber, input.minStart, true);
    const match = this.#matcher.findCandidates([input.trailing], trailingScope);
    if (match === undefined) {
      return {
        kind: "error",
        message: this.#matcher.missing([input.trailing], trailingScope),
      };
    }
    return {
      kind: "matched",
      step: this.buildAnchorStep({
        chunkNumber: input.chunkNumber,
        primaryPattern: [input.anchor],
        scope: trailingScope,
        found: match,
        fallback: { kind: "trailing-numeric", pattern: [input.trailing] },
      }),
      recoveredNumericHeader: true,
    };
  }

  private buildAnchorStep(input: {
    readonly chunkNumber: number;
    readonly primaryPattern: readonly [string];
    readonly scope: MatchScope;
    readonly found: MatchCandidates;
    readonly fallback: AnchorFallback;
  }): PlannedAnchorStep {
    return {
      kind: "anchor",
      chunkNumber: input.chunkNumber,
      primaryPattern: input.primaryPattern,
      delta: 1,
      strategy: input.found.strategy,
      includesBomAtZero: input.found.includesBomAtZero,
      fallback: input.fallback,
      scope: input.scope,
      normalize: input.found.normalize,
      indices: input.found.indices,
    };
  }

  private additionIndices(
    placement: AdditionPlacement,
    previousAnchor: PlannedAnchorStep | undefined,
  ): NonEmptyIndices {
    return placement === "pinned" && previousAnchor !== undefined
      ? mapNonEmptyIndices(previousAnchor.indices, (index) => index + previousAnchor.delta)
      : [this.#lines.length];
  }

  private planAdditionStep(
    chunk: ReadonlyPatchChunk,
    lines: readonly ChunkLine[],
    chunkNumber: number,
    minStart: number,
    previousAnchor: PlannedAnchorStep | undefined,
  ): PlannedContextStep {
    const placement = additionPlacement(chunk, previousAnchor);
    return {
      kind: "context",
      chunkNumber,
      lines,
      delta: 0,
      strategy: "exact",
      includesBomAtZero: false,
      pinnedToAnchor: placement === "pinned",
      transition: { kind: "addition", placement },
      scope: this.scope("context", chunk.endOfFile, chunkNumber, minStart),
      normalize: (text) => text,
      indices: this.additionIndices(placement, previousAnchor),
    };
  }

  private planContextStep(request: {
    readonly chunk: ReadonlyPatchChunk;
    readonly context: readonly string[];
    readonly chunkNumber: number;
    readonly minStart: number;
    readonly recoveredAnchor: boolean;
    readonly previousAnchor: PlannedAnchorStep | undefined;
  }): ContextPlanResult {
    const { chunk, context, chunkNumber, minStart, recoveredAnchor, previousAnchor } = request;
    if (!isNonEmptyPattern(context)) {
      return {
        kind: "matched",
        step: this.planAdditionStep(chunk, chunk.lines, chunkNumber, minStart, previousAnchor),
      };
    }
    const scope = this.scope("context", chunk.endOfFile, chunkNumber, minStart);
    const primary = { pattern: context, delta: chunkCursorDelta(chunk.lines) };
    const found = this.#matcher.findCandidates(context, scope);
    if (found !== undefined) {
      let retry: ContextRetry | undefined;
      return {
        kind: "matched",
        step: this.buildContextStep({
          chunkNumber,
          lines: chunk.lines,
          scope,
          found,
          delta: primary.delta,
          transition: {
            kind: "match",
            primary,
            get retry() {
              retry ??= contextRetry(
                chunk,
                context.at(-1) === "" ? withoutFinalNewline(chunk.lines) : undefined,
                recoveredAnchor,
                previousAnchor,
              );
              return retry;
            },
          },
        }),
      };
    }
    const retryLines = withoutFinalNewline(chunk.lines);
    return this.planContextRetry({
      chunk,
      primary,
      retry: contextRetry(chunk, retryLines, recoveredAnchor, previousAnchor),
      retryLines,
      chunkNumber,
      minStart,
      previousAnchor,
      scope,
    });
  }

  private planContextRetry(input: {
    readonly chunk: ReadonlyPatchChunk;
    readonly primary: { readonly pattern: NonEmptyPattern; readonly delta: number };
    readonly retry: ContextRetry;
    readonly retryLines: readonly ChunkLine[] | undefined;
    readonly chunkNumber: number;
    readonly minStart: number;
    readonly previousAnchor: PlannedAnchorStep | undefined;
    readonly scope: MatchScope;
  }): ContextPlanResult {
    const { primary, retry, retryLines, scope } = input;
    if (retryLines === undefined) {
      return { kind: "error", message: this.#matcher.missing(primary.pattern, scope) };
    }
    switch (retry.kind) {
      case "none":
        return { kind: "error", message: this.#matcher.missing(primary.pattern, scope) };
      case "empty-addition":
        return {
          kind: "matched",
          step: {
            kind: "context",
            chunkNumber: input.chunkNumber,
            lines: retryLines,
            delta: 0,
            strategy: "exact",
            includesBomAtZero: false,
            pinnedToAnchor: retry.placement === "pinned",
            transition: { kind: "match", primary, retry },
            scope,
            normalize: (text) => text,
            indices: this.additionIndices(retry.placement, input.previousAnchor),
          },
        };
      case "pattern": {
        const retryFound = this.#matcher.findCandidates(retry.spec.pattern, scope);
        if (retryFound === undefined) {
          return { kind: "error", message: this.#matcher.missing(primary.pattern, scope) };
        }
        return {
          kind: "matched",
          step: this.buildContextStep({
            chunkNumber: input.chunkNumber,
            lines: retryLines,
            scope,
            found: retryFound,
            delta: retry.spec.delta,
            transition: { kind: "match", primary, retry },
          }),
        };
      }
    }
  }

  private buildContextStep(input: {
    readonly chunkNumber: number;
    readonly lines: readonly ChunkLine[];
    readonly scope: MatchScope;
    readonly found: MatchCandidates;
    readonly delta: number;
    readonly transition: PlannedContextStep["transition"];
  }): PlannedContextStep {
    return {
      kind: "context",
      chunkNumber: input.chunkNumber,
      lines: input.lines,
      delta: input.delta,
      strategy: input.found.strategy,
      includesBomAtZero: input.found.includesBomAtZero,
      pinnedToAnchor: false,
      transition: input.transition,
      scope: input.scope,
      normalize: input.found.normalize,
      indices: input.found.indices,
    };
  }

  private planChunkAnchors(
    chunk: ReadonlyPatchChunk,
    chunkNumber: number,
    hasContext: boolean,
    start: number,
  ):
    | {
        readonly ok: true;
        readonly anchorSteps: readonly PlannedAnchorStep[];
        readonly minStart: number;
        readonly recoveredAnchor: boolean;
        readonly previousAnchor: PlannedAnchorStep | undefined;
      }
    | {
        readonly ok: false;
        readonly anchorSteps: readonly PlannedAnchorStep[];
        readonly minStart: number;
        readonly message: () => string;
      } {
    const anchorSteps: PlannedAnchorStep[] = [];
    let minStart = start;
    let recoveredAnchor = false;
    let previousAnchor: PlannedAnchorStep | undefined;
    for (const anchor of chunk.anchors) {
      const planned = this.planAnchorStep(anchor, chunkNumber, hasContext, minStart);
      switch (planned.kind) {
        case "error":
          return { ok: false, anchorSteps, minStart, message: planned.message };
        case "discarded-numeric":
          recoveredAnchor = true;
          break;
        case "matched":
          recoveredAnchor ||= planned.recoveredNumericHeader;
          anchorSteps.push(planned.step);
          previousAnchor = planned.step;
          minStart = minNextCursor(planned.step);
          break;
      }
    }
    return { ok: true, anchorSteps, minStart, recoveredAnchor, previousAnchor };
  }

  private planSteps(chunks: readonly ReadonlyPatchChunk[]): {
    readonly steps: PlannedStep[];
    readonly errors: readonly MissingChunk[];
    readonly totalErrors: number;
  } {
    const steps: PlannedStep[] = [];
    const errors: MissingChunk[] = [];
    let totalErrors = 0;
    let minStart = 0;
    const recordError = (chunkNumber: number, message: () => string): void => {
      totalErrors++;
      if (errors.length < MAX_REPORTED_FAILURES) {
        errors.push({ chunkNumber, message });
      }
    };
    for (const [index, chunk] of chunks.entries()) {
      const chunkNumber = index + 1;
      const context = oldSide(chunk.lines);
      const anchors = this.planChunkAnchors(chunk, chunkNumber, context.length > 0, minStart);
      for (const anchorStep of anchors.anchorSteps) {
        steps.push(anchorStep);
      }
      minStart = anchors.minStart;
      if (!anchors.ok) {
        recordError(chunkNumber, anchors.message);
        continue;
      }
      const plannedContext = this.planContextStep({
        chunk,
        context,
        chunkNumber,
        minStart,
        recoveredAnchor: anchors.recoveredAnchor,
        previousAnchor: anchors.previousAnchor,
      });
      if (plannedContext.kind === "error") {
        recordError(chunkNumber, plannedContext.message);
        continue;
      }
      steps.push(plannedContext.step);
      minStart = minNextCursor(plannedContext.step);
    }
    return {
      steps: totalErrors > 0 ? this.#sequence.pruneBestEffort(steps) : this.#sequence.prune(steps),
      errors,
      totalErrors,
    };
  }

  private collectAmbiguousSteps(
    steps: readonly PlannedStep[],
    chunks: readonly ReadonlyPatchChunk[],
    missing: readonly MissingChunk[],
  ): {
    readonly errors: readonly ChunkError[];
    readonly total: number;
  } {
    const errors: ChunkError[] = [];
    let total = 0;
    let earlierMissing = 0;
    let resolved: ReturnType<typeof resolvedContexts> | undefined;
    const getResolved = (): ReturnType<typeof resolvedContexts> => {
      resolved ??= resolvedContexts(steps);
      return resolved;
    };
    for (const [index, step] of steps.entries()) {
      if ((step.kind === "context" && step.pinnedToAnchor) || step.indices.length <= 1) {
        continue;
      }
      total++;
      // Missing and ambiguous failures share the cap in chunk order, with missing first on ties.
      while ((missing[earlierMissing]?.chunkNumber ?? Infinity) <= step.chunkNumber) {
        earlierMissing++;
      }
      if (earlierMissing + errors.length < MAX_REPORTED_FAILURES) {
        errors.push(this.ambiguity(step, steps[index - 1], chunks, getResolved));
      }
    }
    return { errors, total };
  }

  private ambiguity(
    step: PlannedStep,
    previous: PlannedStep | undefined,
    chunks: readonly ReadonlyPatchChunk[],
    getResolved: () => ReadonlyMap<number, PlannedContextStep>,
  ): ChunkError {
    const start = previous === undefined ? step.scope.start : minNextCursor(previous);
    const scope = this.scope(
      step.kind,
      step.scope.eof,
      step.chunkNumber,
      start,
      step.scope.numericHeader,
    );
    const chunk = chunks[step.chunkNumber - 1];
    if (step.kind === "anchor" || chunk === undefined) {
      return this.#matcher.ambiguous(step.indices, scope, step.normalize);
    }
    const matchLength = oldSide(step.lines).length;
    const anchorHint = {
      stacked: previous?.kind === "anchor" && previous.chunkNumber === step.chunkNumber,
      selects: (line: string, target: number) => {
        // The hint must resolve the prefix without redirecting an already resolved edit.
        const resolved = getResolved();
        // Narrowing can enable correction of the original hunk before its newline retry.
        const retry = { ...chunk, anchors: [...chunk.anchors, line] };
        const replay = resolvedContexts(
          this.planSteps(chunks.with(step.chunkNumber - 1, retry)).steps,
        );
        return chunks.every((_, index) => {
          const number = index + 1;
          const candidate = replay.get(number);
          if (number === step.chunkNumber) {
            return (
              candidate?.indices[0] === target && oldSide(candidate.lines).length === matchLength
            );
          }
          const original = resolved.get(number);
          if (original === undefined) {
            return number > step.chunkNumber || candidate !== undefined;
          }
          // A neighbor can match more trailing context without consuming any more source.
          return (
            candidate?.indices[0] === original.indices[0] && candidate.delta === original.delta
          );
        });
      },
    };
    return this.#matcher.ambiguous(
      step.indices,
      { ...scope, anchorHint },
      step.normalize,
      matchLength,
    );
  }

  private commitSteps(steps: readonly PlannedStep[]): void {
    for (const step of steps) {
      const index = step.indices[0];
      const match: ContextMatch = {
        index,
        strategy: step.strategy,
        includesBom: step.includesBomAtZero && index === 0,
      };
      switch (step.kind) {
        case "anchor":
          this.#matches.push({ line: match.index + 1, strategy: match.strategy });
          break;
        case "context":
          this.commitChunk(step.lines, match);
          break;
      }
    }
  }

  private commitChunk(lines: readonly ChunkLine[], start: ContextMatch): void {
    this.#matches.push({ line: start.index + 1, strategy: start.strategy });
    let position = start.index;
    let runStart = position;
    let added: string[] = [];
    for (const line of lines) {
      if (line.kind === "context") {
        this.replace({ start: runStart, end: position, added, includesBom: start.includesBom });
        position++;
        runStart = position;
        added = [];
      } else if (line.kind === "delete") {
        position++;
      } else {
        added.push(line.text);
      }
    }
    this.replace({ start: runStart, end: position, added, includesBom: start.includesBom });
  }

  private replacementEnding(start: number, end: number): string {
    return (
      [
        end > start ? this.lineAt(end - 1)?.ending : "",
        end > start + 1 ? this.lineAt(end - 2)?.ending : "",
        this.lineAt(start - 1)?.ending,
        this.lineAt(start)?.ending,
        this.lineAt(start - 2)?.ending,
      ].find((ending) => ending !== undefined && ending.length > 0) ?? "\n"
    );
  }

  private needsAppendSeparator(run: ReplacementRun): boolean {
    return (
      run.start === this.#lines.length &&
      run.start > 0 &&
      this.lineAt(run.start - 1)?.ending === "" &&
      run.added.length > 0 &&
      this.#replacements.at(-1)?.end !== this.#body.length
    );
  }

  private renderRun(run: ReplacementRun): string {
    const ending = this.replacementEnding(run.start, run.end);
    const parts: string[] = this.needsAppendSeparator(run) ? [ending] : [];
    for (const [index, line] of run.added.entries()) {
      // Restore the encoding BOM once; any further U+FEFF remains content.
      const text =
        !this.#wroteAtStart &&
        run.includesBom &&
        run.start === 0 &&
        index === 0 &&
        line.startsWith("\uFEFF")
          ? line.slice(1)
          : line;
      const originalEnding = this.originalEnding(run, index);
      parts.push(text, originalEnding.length > 0 ? originalEnding : ending);
    }
    return parts.join("");
  }

  private originalEnding(run: ReplacementRun, index: number): string {
    return index < run.end - run.start ? (this.lineAt(run.start + index)?.ending ?? "") : "";
  }

  private replace(run: ReplacementRun): void {
    if (run.start === run.end && run.added.length === 0) {
      return;
    }
    const text = this.renderRun(run);
    const start = this.offsetAt(run.start);
    this.#wroteAtStart ||= start === 0 && text.length > 0;
    const end = this.offsetAt(run.end);
    this.#projectedLength += text.length - (end - start);
    if (this.#projectedLength > this.#body.length + MAX_EDIT_EXPANSION_CHARS) {
      throw new Error(
        "Patch would expand the file by more than 8 MiB; use a whole-file write or smaller patches",
      );
    }
    this.#replacements.push({ start, end, text });
  }

  private reconstruct(): string {
    const parts: string[] = [];
    let offset = 0;
    for (const replacement of this.#replacements) {
      if (replacement.start < offset) {
        throw new Error("Patch projection overlaps an earlier replacement");
      }
      parts.push(this.#body.slice(offset, replacement.start), replacement.text);
      offset = replacement.end;
    }
    parts.push(this.#body.slice(offset));
    let text = parts.join("");
    // Preserve terminal-newline state even for tail deletion and append.
    if (this.#body.length > 0 && this.#lines.at(-1)?.ending === "") {
      text = text.replace(/(?:\r\n|\n|\r)$/, "");
    }
    if (this.#bom.length === 0 && text.startsWith("\uFEFF")) {
      throw new Error(
        "Patch would move or add U+FEFF to the start of a file without a BOM. " +
          "Use write_files with preserveFormatting: false for an exact encoding change. No changes were written.",
      );
    }
    return this.#bom + text;
  }
}

/** Anchors and edits advance the original-source suffix; untouched trailing context can overlap. */
export function applyPatchUpdate(
  original: string,
  operation: ReadonlyPatchUpdate,
): PatchUpdateResult {
  return new PatchUpdater(original).apply(operation);
}

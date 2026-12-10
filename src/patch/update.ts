// Adapted from OpenAI Codex's file_update; provenance and license in parser.ts.
import {
  FUZZY_CONTENT_CHARS,
  FUZZY_CONTENT_LINES,
  MAX_EDIT_EXPANSION_CHARS,
  MAX_REPORTED_FAILURES,
} from "../editing/contracts.ts";
import {
  PatchMatcher,
  type ContextMatch,
  type MatchCandidates,
  type MatchScope,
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
  SequencePlanner,
  chunkCursorDelta,
  formatChunkErrors,
  minNextCursor,
  oldSide,
  withoutFinalNewline,
  type ChunkError,
  type ChunkLine,
  type PlannedStep,
} from "./sequence.ts";

const UNIFIED_DIFF_ANCHOR = /^-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s*@@(?:\s+(\S.*)?)?$/;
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
interface IndependentChunk {
  readonly originalIndex: number;
  readonly chunk: ReadonlyPatchChunk;
  readonly spanStart: number;
  readonly spanEnd: number;
  readonly steps: readonly PlannedStep[];
}
/** Each call allocates a fresh result; ownership transfers to the caller. */
export interface PatchUpdateResult {
  text: string;
  matches: PatchMatch[];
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
  #projectedLength: number;

  constructor(original: string) {
    validateText(original, "Original text");
    this.#bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
    this.#body = original.slice(this.#bom.length);
    this.#lines = splitLines(this.#body);
    this.#matcher = new PatchMatcher(
      this.#lines.map((line) => line.text),
      this.#bom,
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
    const {
      steps: planned,
      errors: missingErrors,
      totalErrors: totalMissing,
    } = this.planSteps(operation.chunks);
    if (totalMissing > 0) {
      const reordered = this.tryReorderDisjointUniqueChunks(operation.chunks);
      if (reordered !== undefined) {
        this.commitSteps(reordered);
        return { text: this.reconstruct(), matches: this.#matches };
      }
      const narrowed = this.#sequence.pruneBestEffort(planned);
      const ambiguity = this.collectAmbiguousSteps(narrowed);
      const combined = [...missingErrors, ...ambiguity.errors];
      throw new Error(formatChunkErrors(combined, totalMissing + ambiguity.total));
    }
    const steps = this.#sequence.prune(planned);
    this.assertUniqueSteps(steps);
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
  ): {
    readonly step?: PlannedStep | undefined;
    readonly recoveredNumericHeader: boolean;
    readonly error?: string | undefined;
  } {
    const scope = this.scope("anchor", false, chunkNumber, minStart);
    const numeric = UNIFIED_DIFF_ANCHOR.exec(anchor);
    const trailing = numeric?.[1]?.trim() ?? "";
    const literal = this.#matcher.findCandidates([anchor], scope);
    if (literal !== undefined) {
      return {
        step: this.buildAnchorStep({
          chunkNumber,
          pattern: [anchor],
          scope,
          found: literal,
          numericFallbackPattern:
            numeric !== null && hasContext && trailing.length > 0 ? [trailing] : undefined,
          numericFallbackAllowsEmpty: numeric !== null && hasContext && trailing.length === 0,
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
  }): {
    readonly step?: PlannedStep | undefined;
    readonly recoveredNumericHeader: boolean;
    readonly error?: string | undefined;
  } {
    if (!input.isNumeric || !input.hasContext) {
      return {
        recoveredNumericHeader: false,
        error: this.#matcher.missing([input.anchor], {
          ...input.scope,
          numericHeader: input.isNumeric,
        }).message,
      };
    }
    if (input.trailing.length === 0) {
      return { recoveredNumericHeader: true };
    }
    const trailingScope = this.scope("anchor", false, input.chunkNumber, input.minStart, true);
    const match = this.#matcher.findCandidates([input.trailing], trailingScope);
    if (match === undefined) {
      return {
        recoveredNumericHeader: true,
        error: this.#matcher.missing([input.trailing], trailingScope).message,
      };
    }
    return {
      step: this.buildAnchorStep({
        chunkNumber: input.chunkNumber,
        pattern: [input.trailing],
        scope: trailingScope,
        found: match,
        numericFallbackPattern: undefined,
        numericFallbackAllowsEmpty: false,
      }),
      recoveredNumericHeader: true,
    };
  }

  private buildAnchorStep(input: {
    readonly chunkNumber: number;
    readonly pattern: readonly string[];
    readonly scope: MatchScope;
    readonly found: MatchCandidates;
    readonly numericFallbackPattern: readonly string[] | undefined;
    readonly numericFallbackAllowsEmpty: boolean;
  }): PlannedStep {
    return {
      kind: "anchor",
      chunkNumber: input.chunkNumber,
      pattern: input.pattern,
      delta: 1,
      strategy: input.found.strategy,
      includesBomAtZero: input.found.includesBomAtZero,
      pinnedToPrevious: false,
      numericFallbackPattern: input.numericFallbackPattern,
      numericFallbackAllowsEmpty: input.numericFallbackAllowsEmpty,
      scope: input.scope,
      normalize: input.found.normalize,
      indices: input.found.indices,
    };
  }

  private planAdditionStep(
    chunk: ReadonlyPatchChunk,
    lines: readonly ChunkLine[],
    chunkNumber: number,
    minStart: number,
    previousAnchor: PlannedStep | undefined,
  ): PlannedStep {
    const scope = this.scope("context", chunk.endOfFile, chunkNumber, minStart);
    const pinned = chunk.anchors.length > 0 && !chunk.endOfFile && previousAnchor !== undefined;
    const indices: readonly number[] = pinned
      ? previousAnchor.indices.map((index) => index + previousAnchor.delta)
      : [chunk.anchors.length > 0 && !chunk.endOfFile ? minStart : this.#lines.length];
    return {
      kind: "context",
      chunkNumber,
      lines,
      pattern: [],
      delta: 0,
      strategy: "exact",
      includesBomAtZero: false,
      pinnedToPrevious: pinned,
      scope,
      normalize: (text) => text,
      indices,
    };
  }

  private planContextStep(request: {
    readonly chunk: ReadonlyPatchChunk;
    readonly context: readonly string[];
    readonly chunkNumber: number;
    readonly minStart: number;
    readonly recoveredAnchor: boolean;
    readonly previousAnchor: PlannedStep | undefined;
  }): { readonly step?: PlannedStep | undefined; readonly error?: string | undefined } {
    const { chunk, context, chunkNumber, minStart, recoveredAnchor, previousAnchor } = request;
    if (context.length === 0) {
      return {
        step: this.planAdditionStep(chunk, chunk.lines, chunkNumber, minStart, previousAnchor),
      };
    }
    const scope = this.scope("context", chunk.endOfFile, chunkNumber, minStart);
    const retryLines = withoutFinalNewline(chunk.lines);
    const retryContext = retryLines === undefined ? undefined : oldSide(retryLines);
    const found = this.#matcher.findCandidates(context, scope);
    if (found !== undefined) {
      return {
        step: this.buildContextStep({
          chunkNumber,
          lines: chunk.lines,
          pattern: context,
          scope,
          found,
          retryLines,
          retryPattern:
            retryContext !== undefined && retryContext.length > 0 ? retryContext : undefined,
          retryDelta: retryLines === undefined ? undefined : chunkCursorDelta(retryLines),
          retryAllowsEmptyAddition: retryContext?.length === 0 && !recoveredAnchor,
        }),
      };
    }
    return this.planContextRetry({
      chunk,
      context,
      chunkNumber,
      minStart,
      recoveredAnchor,
      previousAnchor,
      scope,
      retryLines,
      retryContext,
    });
  }

  private planContextRetry(input: {
    readonly chunk: ReadonlyPatchChunk;
    readonly context: readonly string[];
    readonly chunkNumber: number;
    readonly minStart: number;
    readonly recoveredAnchor: boolean;
    readonly previousAnchor: PlannedStep | undefined;
    readonly scope: MatchScope;
    readonly retryLines: readonly ChunkLine[] | undefined;
    readonly retryContext: readonly string[] | undefined;
  }): { readonly step?: PlannedStep | undefined; readonly error?: string | undefined } {
    const { retryLines, retryContext, scope } = input;
    if (
      retryLines === undefined ||
      retryContext === undefined ||
      (input.recoveredAnchor && retryContext.length === 0)
    ) {
      return { error: this.#matcher.missing(input.context, scope).message };
    }
    if (retryContext.length === 0) {
      return {
        step: this.planAdditionStep(
          input.chunk,
          retryLines,
          input.chunkNumber,
          input.minStart,
          input.previousAnchor,
        ),
      };
    }
    const retryFound = this.#matcher.findCandidates(retryContext, scope);
    if (retryFound === undefined) {
      return { error: this.#matcher.missing(input.context, scope).message };
    }
    return {
      step: this.buildContextStep({
        chunkNumber: input.chunkNumber,
        lines: retryLines,
        pattern: retryContext,
        scope,
        found: retryFound,
      }),
    };
  }

  private buildContextStep(input: {
    readonly chunkNumber: number;
    readonly lines: readonly ChunkLine[];
    readonly pattern: readonly string[];
    readonly scope: MatchScope;
    readonly found: MatchCandidates;
    readonly retryLines?: readonly ChunkLine[] | undefined;
    readonly retryPattern?: readonly string[] | undefined;
    readonly retryDelta?: number | undefined;
    readonly retryAllowsEmptyAddition?: boolean | undefined;
  }): PlannedStep {
    return {
      kind: "context",
      chunkNumber: input.chunkNumber,
      lines: input.lines,
      pattern: input.pattern,
      delta: chunkCursorDelta(input.lines),
      strategy: input.found.strategy,
      includesBomAtZero: input.found.includesBomAtZero,
      pinnedToPrevious: false,
      retryLines: input.retryLines,
      retryPattern: input.retryPattern,
      retryDelta: input.retryDelta,
      retryAllowsEmptyAddition: input.retryAllowsEmptyAddition,
      scope: input.scope,
      normalize: input.found.normalize,
      indices: input.found.indices,
    };
  }

  private planSteps(chunks: readonly ReadonlyPatchChunk[]): {
    readonly steps: PlannedStep[];
    readonly errors: readonly ChunkError[];
    readonly totalErrors: number;
  } {
    const steps: PlannedStep[] = [];
    const errors: ChunkError[] = [];
    let totalErrors = 0;
    let minStart = 0;
    const recordError = (chunkNumber: number, message: string): void => {
      totalErrors++;
      if (errors.length < MAX_REPORTED_FAILURES) {
        errors.push({ chunkNumber, message });
      }
    };
    for (const [index, chunk] of chunks.entries()) {
      const chunkNumber = index + 1;
      const context = oldSide(chunk.lines);
      let recoveredAnchor = false;
      let anchorFailed = false;
      let previousAnchor: PlannedStep | undefined;
      for (const anchor of chunk.anchors) {
        const planned = this.planAnchorStep(anchor, chunkNumber, context.length > 0, minStart);
        recoveredAnchor ||= planned.recoveredNumericHeader;
        if (planned.error !== undefined) {
          recordError(chunkNumber, planned.error);
          anchorFailed = true;
          break;
        }
        if (planned.step !== undefined) {
          steps.push(planned.step);
          previousAnchor = planned.step;
          minStart = minNextCursor(planned.step);
        }
      }
      if (anchorFailed) {
        continue;
      }
      const plannedContext = this.planContextStep({
        chunk,
        context,
        chunkNumber,
        minStart,
        recoveredAnchor,
        previousAnchor,
      });
      if (plannedContext.error !== undefined) {
        recordError(chunkNumber, plannedContext.error);
        continue;
      }
      if (plannedContext.step !== undefined) {
        steps.push(plannedContext.step);
        minStart = minNextCursor(plannedContext.step);
      }
    }
    return { steps, errors, totalErrors };
  }

  private resolveIndependentAnchors(
    chunk: ReadonlyPatchChunk,
    chunkNumber: number,
    hasContext: boolean,
  ):
    | {
        readonly minStart: number;
        readonly recoveredAnchor: boolean;
        readonly firstAnchorStart: number | undefined;
        readonly previousAnchor: PlannedStep | undefined;
        readonly anchorSteps: readonly PlannedStep[];
      }
    | undefined {
    let minStart = 0;
    let recoveredAnchor = false;
    let firstAnchorStart: number | undefined;
    let previousAnchor: PlannedStep | undefined;
    const anchorSteps: PlannedStep[] = [];
    for (const anchor of chunk.anchors) {
      const planned = this.planAnchorStep(anchor, chunkNumber, hasContext, minStart);
      recoveredAnchor ||= planned.recoveredNumericHeader;
      if (planned.error !== undefined) {
        return undefined;
      }
      if (planned.step === undefined) {
        continue;
      }
      const anchorIndex = planned.step.indices[0];
      if (planned.step.indices.length !== 1 || anchorIndex === undefined) {
        return undefined;
      }
      firstAnchorStart ??= anchorIndex;
      previousAnchor = planned.step;
      anchorSteps.push(planned.step);
      minStart = minNextCursor(planned.step);
    }
    return { minStart, recoveredAnchor, firstAnchorStart, previousAnchor, anchorSteps };
  }

  private uniqueStart(step: PlannedStep | undefined): number | undefined {
    return step !== undefined && step.indices.length === 1 ? step.indices[0] : undefined;
  }

  private isReorderableChunk(chunk: ReadonlyPatchChunk, context: readonly string[]): boolean {
    return (
      chunk.lines.some((line) => line.kind !== "context") &&
      (context.length > 0 || chunk.anchors.length > 0 || chunk.endOfFile)
    );
  }

  private resolveIndependentChunk(
    chunk: ReadonlyPatchChunk,
    originalIndex: number,
  ): IndependentChunk | undefined {
    const context = oldSide(chunk.lines);
    if (!this.isReorderableChunk(chunk, context)) {
      return undefined;
    }
    const chunkNumber = originalIndex + 1;
    const anchors = this.resolveIndependentAnchors(chunk, chunkNumber, context.length > 0);
    if (anchors === undefined) {
      return undefined;
    }
    const plannedContext = this.planContextStep({
      chunk,
      context,
      chunkNumber,
      ...anchors,
    });
    const contextStep = plannedContext.step;
    const contextStart =
      plannedContext.error === undefined ? this.uniqueStart(contextStep) : undefined;
    if (contextStep === undefined || contextStart === undefined) {
      return undefined;
    }
    const spanStart = anchors.firstAnchorStart ?? contextStart;
    const unanchoredEmpty =
      contextStep.pattern.length === 0 &&
      anchors.firstAnchorStart === undefined &&
      !chunk.endOfFile;
    if (unanchoredEmpty) {
      return undefined;
    }
    return {
      originalIndex,
      chunk,
      spanStart,
      spanEnd: contextStart + contextStep.pattern.length,
      steps: [...anchors.anchorSteps, contextStep],
    };
  }

  private stepIdentity(step: PlannedStep): string | undefined {
    const start = this.uniqueStart(step);
    if (start === undefined) {
      return undefined;
    }
    const lineKey = (step.lines ?? []).map((line) => `${line.kind}:${line.text}`).join("\0");
    return `${step.kind}|${start}|${step.pattern.length}|${step.delta}|${step.strategy}|${String(step.includesBomAtZero)}|${lineKey}`;
  }

  private matchesExpectedSteps(
    sorted: readonly IndependentChunk[],
    actualSteps: readonly PlannedStep[],
  ): boolean {
    const expectedSteps = sorted.flatMap((item) => item.steps);
    if (expectedSteps.length !== actualSteps.length) {
      return false;
    }
    return expectedSteps.every((expected, index) => {
      const actual = actualSteps[index];
      const expectedId = this.stepIdentity(expected);
      return (
        actual !== undefined && expectedId !== undefined && expectedId === this.stepIdentity(actual)
      );
    });
  }

  private tryReorderDisjointUniqueChunks(
    chunks: readonly ReadonlyPatchChunk[],
  ): readonly PlannedStep[] | undefined {
    if (chunks.length < 2) {
      return undefined;
    }
    const resolved: IndependentChunk[] = [];
    for (const [originalIndex, chunk] of chunks.entries()) {
      const located = this.resolveIndependentChunk(chunk, originalIndex);
      if (located === undefined) {
        return undefined;
      }
      resolved.push(located);
    }
    const sorted = resolved.toSorted((left, right) => {
      if (left.spanStart !== right.spanStart) {
        return left.spanStart - right.spanStart;
      }
      if (left.spanEnd !== right.spanEnd) {
        return left.spanEnd - right.spanEnd;
      }
      return left.originalIndex - right.originalIndex;
    });
    if (sorted.every((item, index) => item.originalIndex === index)) {
      return undefined;
    }
    if (!this.areDisjointSpans(sorted)) {
      return undefined;
    }
    const replanned = this.planSteps(sorted.map((item) => item.chunk));
    if (replanned.totalErrors > 0) {
      return undefined;
    }
    try {
      const finalized = this.#sequence.prune(replanned.steps);
      return this.matchesExpectedSteps(sorted, finalized) ? finalized : undefined;
    } catch {
      return undefined;
    }
  }

  private areDisjointSpans(sorted: readonly IndependentChunk[]): boolean {
    for (let index = 1; index < sorted.length; index++) {
      const previous = sorted[index - 1];
      const current = sorted[index];
      if (previous === undefined || current === undefined) {
        continue;
      }
      if (previous.spanEnd > current.spanStart) {
        return false;
      }
      if (
        previous.spanEnd === current.spanStart &&
        previous.spanStart === previous.spanEnd &&
        current.spanStart === current.spanEnd
      ) {
        return false;
      }
    }
    return true;
  }

  private collectAmbiguousSteps(steps: readonly PlannedStep[]): {
    readonly errors: readonly ChunkError[];
    readonly total: number;
  } {
    const errors: ChunkError[] = [];
    let total = 0;
    for (const [index, step] of steps.entries()) {
      if (step.pinnedToPrevious || step.indices.length <= 1) {
        continue;
      }
      total++;
      if (errors.length < MAX_REPORTED_FAILURES) {
        const previous = steps[index - 1];
        const start = previous === undefined ? step.scope.start : minNextCursor(previous);
        const narrowed = this.scope(
          step.scope.kind,
          step.scope.eof,
          step.chunkNumber,
          start,
          step.scope.numericHeader,
        );
        errors.push({
          chunkNumber: step.chunkNumber,
          message: this.#matcher.ambiguous(step.indices, narrowed, step.normalize).message,
        });
      }
    }
    return { errors, total };
  }

  private assertUniqueSteps(steps: readonly PlannedStep[]): void {
    const ambiguity = this.collectAmbiguousSteps(steps);
    if (ambiguity.total > 0) {
      throw new Error(formatChunkErrors(ambiguity.errors, ambiguity.total));
    }
  }

  private commitSteps(steps: readonly PlannedStep[]): void {
    for (const step of steps) {
      const index = step.indices[0];
      if (index === undefined) {
        continue;
      }
      const match: ContextMatch = {
        index,
        strategy: step.strategy,
        includesBom: step.includesBomAtZero && index === 0,
      };
      if (step.kind === "anchor") {
        this.#matches.push({ line: match.index + 1, strategy: match.strategy });
        continue;
      }
      this.commitChunk(step.lines ?? [], match);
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
    const removed = end > start ? this.lineAt(start)?.ending : "";
    return (
      [
        removed,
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
        run.includesBom && run.start === 0 && index === 0 && line.startsWith("\uFEFF")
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

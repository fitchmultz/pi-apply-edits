// Adapted from OpenAI Codex's file_update; provenance and license in parser.ts.
import { PatchMatcher, type ContextMatch, type MatchScope } from "./matching.ts";
import {
  MAX_CHUNKS,
  splitLines,
  validateText,
  type PatchMatch,
  type ReadonlyPatchChunk,
  type ReadonlyPatchUpdate,
  type SourceLine,
} from "./source.ts";

const MAX_EXPANSION = 8 * 1024 * 1024;
const UNIFIED_DIFF_ANCHOR = /^-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s*@@(?:\s+(\S.*)?)?$/;
type ChunkLine = ReadonlyPatchChunk["lines"][number];
interface LocatedAnchor {
  readonly match?: ContextMatch;
  readonly recoveredNumericHeader: boolean;
}
interface LocatedChunk {
  readonly lines: readonly ChunkLine[];
  readonly start: ContextMatch;
}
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
/** Each call allocates a fresh result; ownership transfers to the caller. */
export interface PatchUpdateResult {
  text: string;
  matches: PatchMatch[];
}

const oldSide = (lines: readonly ChunkLine[]): string[] =>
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
function withoutFinalNewline(lines: readonly ChunkLine[]): ChunkLine[] | undefined {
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

/** Plans against original bytes; only this owner advances scope and expansion accounting. */
class PatchUpdater {
  readonly #bom: string;
  readonly #body: string;
  readonly #lines: readonly SourceLine[];
  readonly #matcher: PatchMatcher;
  readonly #matches: PatchMatch[] = [];
  readonly #replacements: Replacement[] = [];
  #cursor = 0;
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
    this.#projectedLength = this.#body.length;
  }

  apply(operation: ReadonlyPatchUpdate): PatchUpdateResult {
    if (operation.chunks.length > MAX_CHUNKS) {
      throw new Error(`update cannot contain more than ${MAX_CHUNKS} chunks`);
    }
    for (const [index, chunk] of operation.chunks.entries()) {
      this.applyChunk(chunk, index + 1);
    }
    return { text: this.reconstruct(), matches: this.#matches };
  }

  private offsetAt(line: number): number {
    return this.#lines[line]?.start ?? this.#body.length;
  }

  private lineAt(index: number): SourceLine | undefined {
    return index < 0 ? undefined : this.#lines.at(index);
  }

  private scope(kind: MatchScope["kind"], eof: boolean, chunk: number): MatchScope {
    const precedingChars = this.offsetAt(this.#cursor);
    return {
      start: this.#cursor,
      eof,
      scopedChars: this.#body.length - precedingChars,
      precedingChars,
      kind,
      chunk,
    };
  }

  private locateAnchor(anchor: string, scope: MatchScope, hasContext: boolean): LocatedAnchor {
    const literal = this.#matcher.search([anchor], scope);
    if (literal !== undefined) {
      return { match: literal, recoveredNumericHeader: false };
    }
    const numeric = UNIFIED_DIFF_ANCHOR.exec(anchor);
    if (numeric === null || !hasContext) {
      throw this.#matcher.missing([anchor], { ...scope, numericHeader: numeric !== null });
    }
    const trailing = numeric[1]?.trim() ?? "";
    if (trailing.length === 0) {
      return { recoveredNumericHeader: true };
    }
    const trailingScope = { ...scope, numericHeader: true };
    const match = this.#matcher.search([trailing], trailingScope);
    if (match === undefined) {
      throw this.#matcher.missing([trailing], trailingScope);
    }
    return { match, recoveredNumericHeader: true };
  }

  private applyAnchors(
    anchors: readonly string[],
    chunkNumber: number,
    hasContext: boolean,
  ): boolean {
    let recovered = false;
    for (const anchor of anchors) {
      const scope = this.scope("anchor", false, chunkNumber);
      const { match, recoveredNumericHeader } = this.locateAnchor(anchor, scope, hasContext);
      recovered ||= recoveredNumericHeader;
      if (match !== undefined) {
        this.#matches.push({ line: match.index + 1, strategy: match.strategy });
        this.#cursor = match.index + 1;
      }
    }
    return recovered;
  }

  private applyChunk(chunk: ReadonlyPatchChunk, chunkNumber: number): void {
    const context = oldSide(chunk.lines);
    const recoveredAnchor = this.applyAnchors(chunk.anchors, chunkNumber, context.length > 0);
    const { lines, start } = this.locate(chunk, context, chunkNumber, recoveredAnchor);
    this.#matches.push({ line: start.index + 1, strategy: start.strategy });
    let position = start.index;
    let runStart = position;
    let lastEditEnd: number | undefined;
    let added: string[] = [];
    for (const line of lines) {
      if (line.kind === "context") {
        this.replace({ start: runStart, end: position, added, includesBom: start.includesBom });
        position++;
        runStart = position;
        added = [];
      } else if (line.kind === "delete") {
        position++;
        lastEditEnd = position;
      } else {
        added.push(line.text);
        lastEditEnd = position;
      }
    }
    this.replace({ start: runStart, end: position, added, includesBom: start.includesBom });
    // Trailing context can be reused; an insertion consumes no original line at its boundary.
    this.#cursor = lastEditEnd ?? position;
  }

  private locate(
    chunk: ReadonlyPatchChunk,
    context: readonly string[],
    chunkNumber: number,
    recoveredAnchor: boolean,
  ): LocatedChunk {
    if (context.length === 0) {
      return { lines: chunk.lines, start: this.additionStart(chunk) };
    }
    const scope = this.scope("context", chunk.endOfFile, chunkNumber);
    const found = this.#matcher.search(context, scope);
    if (found !== undefined) {
      return { lines: chunk.lines, start: found };
    }
    const lines = withoutFinalNewline(chunk.lines);
    if (lines === undefined) {
      throw this.#matcher.missing(context, scope);
    }
    const retryContext = oldSide(lines);
    // A recovered numeric anchor must never substitute for matching an old source line.
    if (recoveredAnchor && retryContext.length === 0) {
      throw this.#matcher.missing(context, scope);
    }
    const start =
      retryContext.length === 0
        ? this.additionStart(chunk)
        : this.#matcher.search(retryContext, scope);
    if (start === undefined) {
      throw this.#matcher.missing(context, scope);
    }
    return { lines, start };
  }

  private additionStart(chunk: ReadonlyPatchChunk): ContextMatch {
    const start = chunk.anchors.length > 0 && !chunk.endOfFile ? this.#cursor : this.#lines.length;
    return { index: start, strategy: "exact", includesBom: false };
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
    if (this.#projectedLength > this.#body.length + MAX_EXPANSION) {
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

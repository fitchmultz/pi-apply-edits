import {
  FUZZY_CONTENT_CHARS,
  FUZZY_CONTENT_LINES,
  FUZZY_PATTERN_BYTES,
  FUZZY_PATTERN_LINES,
} from "../editing/contracts.ts";
import { normalizeTypography, utf8ByteLength } from "../editing/text.ts";
import type { MatchStrategy, PatchMatch } from "./source.ts";
import {
  ambiguousPatchChunk,
  missingPatchMessage,
  trimWhitespace,
  type ChunkError,
  type DiagnosticScope,
} from "./diagnostics.ts";

function trimEnd(text: string): string {
  const last = text.charCodeAt(text.length - 1);
  return last > 32 && last < 127 ? text : text.replace(/\p{White_Space}+$/u, "");
}
function typography(text: string): string {
  return /[^\x00-\x7f]/.test(text) ? trimWhitespace(normalizeTypography(text)) : text.trim();
}

function prefixTable(pattern: readonly string[]): Uint32Array {
  const prefix = new Uint32Array(pattern.length);
  for (let i = 1, j = 0; i < pattern.length; i++) {
    while (j > 0 && pattern[i] !== pattern[j]) {
      j = prefix[j - 1] ?? 0;
    }
    if (pattern[i] === pattern[j]) {
      j++;
    }
    prefix[i] = j;
  }
  return prefix;
}

interface ScanRange {
  readonly start: number;
  readonly end: number;
  readonly eof: boolean;
}

type SourceLineAt = (index: number) => string;

/** KMP keeps repeated, long exact context linear. */
function scanOccurrences(
  source: SourceLineAt,
  pattern: readonly string[],
  range: ScanRange,
  onMatch: (index: number) => void,
  normalize?: (text: string) => string,
): void {
  const first = range.eof ? Math.max(range.start, range.end - pattern.length) : range.start;
  const size = range.end - first;
  if (pattern.length === 0 || size < pattern.length) {
    return;
  }
  if (pattern.length === 1) {
    const target = normalizedTarget(pattern, 0, normalize);
    for (let i = first; i < range.end; i++) {
      if (source(i) === target) {
        onMatch(i);
      }
    }
    return;
  }
  if (size === pattern.length) {
    for (let offset = 0; offset < pattern.length; offset++) {
      if (source(first + offset) !== normalizedTarget(pattern, offset, normalize)) {
        return;
      }
    }
    onMatch(first);
    return;
  }
  const targets = normalize === undefined ? pattern : pattern.map(normalize);
  scanOverlappingWindows(source, targets, first, range.end, onMatch);
}

function normalizedTarget(
  pattern: readonly string[],
  offset: number,
  normalize: ((text: string) => string) | undefined,
): string {
  const line = pattern[offset] ?? "";
  return normalize === undefined ? line : normalize(line);
}

function scanOverlappingWindows(
  source: SourceLineAt,
  targets: readonly string[],
  first: number,
  end: number,
  onMatch: (index: number) => void,
): void {
  const prefix = prefixTable(targets);
  for (let i = first, j = 0; i < end; i++) {
    const line = source(i);
    while (j > 0 && line !== targets[j]) {
      j = prefix[j - 1] ?? 0;
    }
    if (line === targets[j]) {
      j++;
    }
    if (j === targets.length) {
      onMatch(i - targets.length + 1);
      j = prefix[j - 1] ?? 0;
    }
  }
}

export interface MatchScope extends DiagnosticScope {
  readonly precedingChars: number;
}
interface NormalizationPass {
  readonly normalize: (text: string) => string;
  readonly strategy: MatchStrategy;
}
export interface ContextMatch {
  /** Zero-based index of the first matched line; receipts add one when they report it. */
  readonly index: number;
  readonly strategy: PatchMatch["strategy"];
  readonly includesBom: boolean;
}
export type NonEmptyIndices = readonly [number, ...number[]];

export function isNonEmptyIndices(values: readonly number[]): values is NonEmptyIndices {
  return values.length > 0;
}

export function mapNonEmptyIndices(
  values: NonEmptyIndices,
  transform: (value: number) => number,
): NonEmptyIndices {
  const result: [number, ...number[]] = [transform(values[0])];
  for (let index = 1; index < values.length; index++) {
    const value = values[index];
    if (value !== undefined) {
      result.push(transform(value));
    }
  }
  return result;
}

export interface MatchCandidates {
  readonly indices: NonEmptyIndices;
  readonly strategy: PatchMatch["strategy"];
  readonly includesBomAtZero: boolean;
  readonly normalize: (text: string) => string;
}
const passes: readonly NormalizationPass[] = [
  { normalize: (text) => text, strategy: "exact" },
  { normalize: trimEnd, strategy: "whitespace" },
  { normalize: trimWhitespace, strategy: "whitespace" },
  { normalize: typography, strategy: "typography" },
];

export function patternWithinCorrectionLimits(pattern: readonly string[]): boolean {
  if (pattern.length > FUZZY_PATTERN_LINES) {
    return false;
  }
  if (pattern.length === 0) {
    return true;
  }
  const separators = pattern.length - 1;
  let chars = 0;
  for (const line of pattern) {
    chars += line.length;
  }
  if (separators + chars > FUZZY_PATTERN_BYTES) {
    return false;
  }
  if (separators + 3 * chars <= FUZZY_PATTERN_BYTES) {
    return true;
  }
  let bytes = separators;
  for (const line of pattern) {
    bytes += utf8ByteLength(line);
    if (bytes > FUZZY_PATTERN_BYTES) {
      return false;
    }
  }
  return true;
}

function withinCorrectionLimits(pattern: readonly string[], lines: number, chars: number): boolean {
  return (
    patternWithinCorrectionLimits(pattern) &&
    lines <= FUZZY_CONTENT_LINES &&
    chars <= FUZZY_CONTENT_CHARS
  );
}

/** Immutable source and explicit suffix scope keep anchors and chunk context consistent. */
export class PatchMatcher {
  readonly #source: readonly string[];
  readonly #bom: string;
  readonly #charsFromLine: ((line: number) => number) | undefined;
  readonly #exact: SourceLineAt;
  readonly #normalized = new Map<NormalizationPass, SourceLineAt>();
  readonly #results = new Map<string, MatchCandidates | undefined>();

  constructor(source: readonly string[], bom: string, charsFromLine?: (line: number) => number) {
    this.#source = source;
    this.#bom = bom;
    this.#charsFromLine = charsFromLine;
    this.#exact = (index) => source[index] ?? "";
  }

  /** Returns all hits from the highest-precedence matching pass, or undefined when none match. */
  findCandidates(pattern: readonly string[], scope: MatchScope): MatchCandidates | undefined {
    if (pattern.length === 0 || this.#source.length - scope.start < pattern.length) {
      return undefined;
    }
    // Include the scoped character budget as well as the suffix and EOF constraint:
    // identical patterns can have different correction eligibility. Chunk and anchor
    // metadata affect only diagnostics, which are never shared across probes.
    const patternKey =
      pattern.length === 1 ? `1:${pattern[0] ?? ""}` : `n:${JSON.stringify(pattern)}`;
    const effective = this.effectiveScope(pattern, scope);
    const key = `${effective.start}:${effective.scopedChars}:${Number(scope.eof)}:${patternKey}`;
    if (this.#results.has(key)) {
      return this.#results.get(key);
    }
    const result = this.search(pattern, effective);
    this.#results.set(key, result);
    return result;
  }

  private search(pattern: readonly string[], scope: MatchScope): MatchCandidates | undefined {
    let normalizationAllowed: boolean | undefined;
    for (const pass of passes) {
      if (
        pass.strategy !== "exact" &&
        !(normalizationAllowed ??= this.normalizationAllowed(pattern, scope))
      ) {
        break;
      }
      const lines: number[] = [];
      this.scan(
        pattern,
        { start: scope.start, end: this.#source.length, eof: scope.eof },
        pass,
        (index) => {
          lines.push(index);
        },
      );
      const includesBom = lines[0] !== 0 && this.matchesBom(pattern, scope, pass);
      if (includesBom) {
        lines.unshift(0);
      }
      if (isNonEmptyIndices(lines)) {
        return {
          indices: lines,
          strategy: pass.strategy,
          includesBomAtZero: includesBom,
          normalize: pass.normalize,
        };
      }
    }
    return undefined;
  }

  ambiguous(
    indices: readonly number[],
    scope: MatchScope,
    normalize: (text: string) => string,
    matchLength = 1,
  ): ChunkError {
    return ambiguousPatchChunk(this.#source, indices, scope, normalize, matchLength);
  }

  missing(pattern: readonly string[], scope: MatchScope): () => string {
    return () => {
      const limits = this.correctionLimits(pattern, scope);
      return missingPatchMessage(this.#source, pattern, scope, {
        patternLimited: limits.pattern,
        scopeLimited: limits.scope,
        earlierMatch: this.earlierMatch(pattern, scope),
        passes: limits.pattern || limits.scope ? passes.slice(0, 1) : passes,
        hasBom: this.#bom.length > 0,
      });
    };
  }

  private earlierMatch(pattern: readonly string[], scope: MatchScope): number | undefined {
    if (
      scope.chunk === 1 ||
      scope.start < pattern.length ||
      scope.eof ||
      scope.kind !== "context"
    ) {
      return undefined;
    }
    // Only complete matches wholly inside the consumed prefix qualify. Never score it.
    const prefix = { ...scope, start: 0 };
    const canNormalize = withinCorrectionLimits(pattern, scope.start, scope.precedingChars);
    for (const pass of passes) {
      if (pass.strategy !== "exact" && !canNormalize) {
        break;
      }
      const latest = this.latestInPrefix(pattern, scope.start, pass);
      if (latest !== undefined) {
        return latest;
      }
      if (this.matchesBom(pattern, prefix, pass)) {
        return 0;
      }
    }
    return undefined;
  }

  private latestInPrefix(
    pattern: readonly string[],
    end: number,
    pass: NormalizationPass,
  ): number | undefined {
    const line = pattern[0];
    if (pattern.length === 1 && line !== undefined) {
      const source = this.lineReader(pass);
      const target = pass.normalize(line);
      for (let index = end - 1; index >= 0; index--) {
        if (source(index) === target) {
          return index;
        }
      }
      return undefined;
    }
    let latest: number | undefined;
    this.scan(pattern, { start: 0, end, eof: false }, pass, (index) => {
      latest = index;
    });
    return latest;
  }

  private scan(
    pattern: readonly string[],
    range: ScanRange,
    pass: NormalizationPass,
    onMatch: (index: number) => void,
  ): void {
    scanOccurrences(
      this.lineReader(pass),
      pattern,
      range,
      onMatch,
      pass.strategy === "exact" ? undefined : pass.normalize,
    );
  }

  private lineReader(pass: NormalizationPass): SourceLineAt {
    if (pass.strategy === "exact") {
      return this.#exact;
    }
    let source = this.#normalized.get(pass);
    if (source === undefined) {
      // Dense on either side of the first probe. Isolated reads don't fill out-of-scope gaps.
      let base: number | undefined;
      const after: string[] = [];
      const before: string[] = [];
      source = (index) => {
        base ??= index;
        const offset = index - base;
        const lines = offset >= 0 ? after : before;
        const position = offset >= 0 ? offset : -offset - 1;
        const cached = lines[position];
        if (cached !== undefined) {
          return cached;
        }
        const normalized = pass.normalize(this.#exact(index));
        if (position === lines.length) {
          lines.push(normalized);
        }
        return normalized;
      };
      this.#normalized.set(pass, source);
    }
    return source;
  }

  private normalizationAllowed(pattern: readonly string[], scope: MatchScope): boolean {
    const limits = this.correctionLimits(pattern, scope);
    return !limits.pattern && !limits.scope;
  }

  private correctionLimits(
    pattern: readonly string[],
    scope: MatchScope,
  ): { readonly pattern: boolean; readonly scope: boolean } {
    const { start, scopedChars } = this.effectiveScope(pattern, scope);
    return {
      pattern: !patternWithinCorrectionLimits(pattern),
      scope: this.#source.length - start > FUZZY_CONTENT_LINES || scopedChars > FUZZY_CONTENT_CHARS,
    };
  }

  private effectiveScope(pattern: readonly string[], scope: MatchScope): MatchScope {
    const start = scope.eof
      ? Math.max(scope.start, this.#source.length - pattern.length)
      : scope.start;
    return start === scope.start
      ? scope
      : { ...scope, start, scopedChars: this.#charsFromLine?.(start) ?? scope.scopedChars };
  }

  private matchesBom(
    pattern: readonly string[],
    scope: MatchScope,
    pass: NormalizationPass,
  ): boolean {
    // Count a verbatim first-line BOM boundary match alongside literal interior matches.
    return (
      this.#bom.length > 0 &&
      scope.start === 0 &&
      pattern[0]?.startsWith("\uFEFF") === true &&
      pattern.length <= this.#source.length &&
      (!scope.eof || pattern.length === this.#source.length) &&
      pattern.every((line, index) => {
        const source = this.#source[index];
        return (
          source !== undefined &&
          pass.normalize(index === 0 ? line.slice(1) : line) === pass.normalize(source)
        );
      })
    );
  }
}

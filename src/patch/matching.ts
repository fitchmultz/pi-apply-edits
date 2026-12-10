import type { MatchStrategy, PatchMatch } from "./source.ts";
import { ambiguousPatchMessage, missingPatchMessage, type DiagnosticScope } from "./diagnostics.ts";

// Corrected-match ceilings mirror targeted edits; exact matching has no size ceiling.
const FUZZY_PATTERN_BYTES = 64 * 1024;
const FUZZY_PATTERN_LINES = 200;
export const FUZZY_CONTENT_CHARS = 1_000_000;
export const FUZZY_CONTENT_LINES = 50_000;

const trimEnd = (text: string): string => text.replace(/\p{White_Space}+$/u, "");
const trim = (text: string): string => text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
function typography(text: string): string {
  return trim(text)
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"')
    .replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, " ");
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

/** KMP keeps repeated, long exact context linear. */
function scanOccurrences(
  source: readonly string[],
  pattern: readonly string[],
  range: ScanRange,
  onMatch: (index: number) => void,
): void {
  const prefix = prefixTable(pattern);
  const first = range.eof ? Math.max(range.start, range.end - pattern.length) : range.start;
  for (let i = first, j = 0; i < range.end; i++) {
    while (j > 0 && source[i] !== pattern[j]) {
      j = prefix[j - 1] ?? 0;
    }
    if (source[i] === pattern[j]) {
      j++;
    }
    if (j === pattern.length) {
      onMatch(i - pattern.length + 1);
      j = prefix[j - 1] ?? 0;
    }
  }
}

/** Keeps every hit as ambiguity evidence. */
function occurrences(
  source: readonly string[],
  pattern: readonly string[],
  range: ScanRange,
): number[] {
  const found: number[] = [];
  scanOccurrences(source, pattern, range, (index) => {
    found.push(index);
  });
  return found;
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
export interface MatchCandidates {
  readonly indices: readonly number[];
  readonly strategy: PatchMatch["strategy"];
  readonly includesBomAtZero: boolean;
  readonly normalize: (text: string) => string;
}
const passes: readonly NormalizationPass[] = [
  { normalize: (text) => text, strategy: "exact" },
  { normalize: trimEnd, strategy: "whitespace" },
  { normalize: trim, strategy: "whitespace" },
  { normalize: typography, strategy: "typography" },
];

function withinCorrectionLimits(pattern: readonly string[], lines: number, chars: number): boolean {
  return (
    pattern.length <= FUZZY_PATTERN_LINES &&
    Buffer.byteLength(pattern.join("\n")) <= FUZZY_PATTERN_BYTES &&
    lines <= FUZZY_CONTENT_LINES &&
    chars <= FUZZY_CONTENT_CHARS
  );
}

/** Immutable source and explicit suffix scope keep anchors and chunk context consistent. */
export class PatchMatcher {
  readonly #source: readonly string[];
  readonly #bom: string;

  constructor(source: readonly string[], bom: string) {
    this.#source = source;
    this.#bom = bom;
  }

  /** Returns all hits from the highest-precedence matching pass, or undefined when none match. */
  findCandidates(pattern: readonly string[], scope: MatchScope): MatchCandidates | undefined {
    const normalizationAllowed = this.normalizationAllowed(pattern, scope);
    for (const pass of passes) {
      if (pass.strategy !== "exact" && !normalizationAllowed) {
        break;
      }
      const lines = this.candidates(pattern, scope, pass);
      const includesBom = this.matchesBom(pattern, scope, pass) && !lines.includes(0);
      if (includesBom) {
        lines.unshift(0);
      }
      if (lines.length > 0) {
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

  /**
   * Returns the latest start index `<= maxStart` that matches `pattern` under ANY
   * matching pass (exact, whitespace, typography, or BOM boundary) within `[scope.start, end)`.
   * Used to prove sequence disambiguation never prunes an alternative valid assignment that
   * relies on a weaker normalization tier in a later suffix.
   */
  latestMatchAcrossAllPasses(
    pattern: readonly string[],
    scope: MatchScope,
    maxStart: number,
    fuzzyTailStart: number,
  ): number | undefined {
    const end = Math.min(this.#source.length, maxStart + pattern.length);
    if (!this.canMatchInRange(pattern, scope, maxStart, end)) {
      return undefined;
    }
    const allowFuzzy =
      pattern.length <= FUZZY_PATTERN_LINES &&
      Buffer.byteLength(pattern.join("\n")) <= FUZZY_PATTERN_BYTES;
    let latest: number | undefined;
    for (const pass of passes) {
      const hit = this.latestForPass(pattern, scope, {
        pass,
        end,
        maxStart,
        fuzzyTailStart,
        allowFuzzy,
      });
      if (hit !== undefined && (latest === undefined || hit > latest)) {
        latest = hit;
      }
    }
    return latest;
  }

  private canMatchInRange(
    pattern: readonly string[],
    scope: MatchScope,
    maxStart: number,
    end: number,
  ): boolean {
    return (
      pattern.length > 0 &&
      maxStart >= scope.start &&
      end - scope.start >= pattern.length &&
      (!scope.eof || this.#source.length - pattern.length <= maxStart)
    );
  }

  private latestForPass(
    pattern: readonly string[],
    scope: MatchScope,
    options: {
      readonly pass: NormalizationPass;
      readonly end: number;
      readonly maxStart: number;
      readonly fuzzyTailStart: number;
      readonly allowFuzzy: boolean;
    },
  ): number | undefined {
    const { pass, end, maxStart, fuzzyTailStart, allowFuzzy } = options;
    const isExact = pass.strategy === "exact";
    const start = isExact ? scope.start : Math.max(scope.start, fuzzyTailStart);
    if (!isExact && (!allowFuzzy || end - start < pattern.length)) {
      return undefined;
    }
    const hit = this.latestInRange(pattern, { start, end, eof: scope.eof }, pass);
    if (hit !== undefined) {
      return hit;
    }
    return start === 0 && maxStart >= 0 && this.matchesBom(pattern, scope, pass) ? 0 : undefined;
  }

  /** Returns undefined when nothing matches; ambiguity still throws. */
  search(pattern: readonly string[], scope: MatchScope): ContextMatch | undefined {
    const found = this.findCandidates(pattern, scope);
    if (found === undefined) {
      return undefined;
    }
    if (found.indices.length > 1) {
      throw this.ambiguous(found.indices, scope, found.normalize);
    }
    const index = found.indices[0];
    if (index === undefined) {
      return undefined;
    }
    return {
      index,
      strategy: found.strategy,
      includesBom: found.includesBomAtZero && index === 0,
    };
  }

  ambiguous(
    indices: readonly number[],
    scope: MatchScope,
    normalize: (text: string) => string,
  ): Error {
    return new Error(ambiguousPatchMessage(this.#source, indices, scope, normalize));
  }

  missing(pattern: readonly string[], scope: MatchScope): Error {
    return new Error(
      missingPatchMessage(this.#source, pattern, scope, {
        sizeLimited: !this.normalizationAllowed(pattern, scope),
        earlierMatch: this.earlierMatch(pattern, scope),
      }),
    );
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
    return this.latestInRange(pattern, { start: 0, end, eof: false }, pass);
  }

  private latestInRange(
    pattern: readonly string[],
    range: ScanRange,
    pass: NormalizationPass,
  ): number | undefined {
    if (pass.strategy === "exact") {
      let latest: number | undefined;
      scanOccurrences(this.#source, pattern, range, (index) => {
        latest = index;
      });
      return latest;
    }
    const normalized = this.#source.slice(range.start, range.end).map(pass.normalize);
    let latest: number | undefined;
    scanOccurrences(
      normalized,
      pattern.map(pass.normalize),
      { start: 0, end: normalized.length, eof: range.eof },
      (index) => {
        latest = index + range.start;
      },
    );
    return latest;
  }

  private normalizationAllowed(pattern: readonly string[], scope: MatchScope): boolean {
    return withinCorrectionLimits(pattern, this.#source.length - scope.start, scope.scopedChars);
  }

  private candidates(
    pattern: readonly string[],
    scope: DiagnosticScope,
    pass: NormalizationPass,
  ): number[] {
    if (pass.strategy === "exact") {
      return occurrences(this.#source, pattern, {
        start: scope.start,
        end: this.#source.length,
        eof: scope.eof,
      });
    }
    const normalized = this.#source.slice(scope.start).map(pass.normalize);
    return occurrences(normalized, pattern.map(pass.normalize), {
      start: 0,
      end: normalized.length,
      eof: scope.eof,
    }).map((line) => line + scope.start);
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

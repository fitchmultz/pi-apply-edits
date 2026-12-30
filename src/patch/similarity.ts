import {
  EDIT_DIAGNOSTIC_WORK,
  MIN_SIMILARITY,
  diceSimilarityTo,
  normalizeForSimilarity,
  windowStart,
  windowScorer,
} from "../editing/similarity.ts";

// Heuristic cap on scored starts when short windows would otherwise allow thousands within EDIT_DIAGNOSTIC_WORK.
const MAX_CANDIDATES = 64;

interface WindowScope {
  readonly start: number;
  readonly scopedChars: number;
}
interface WindowSearch {
  readonly source: readonly string[];
  readonly length: number;
  readonly score: (start: number, best: number) => number;
}
interface ScoredWindow {
  readonly start: number;
  readonly score: number;
}

function distinctiveLines(pattern: readonly string[]): ReadonlyMap<string, number> {
  const anchors = new Map<string, number>();
  const shared = new Set<string>();
  for (const [index, line] of pattern.entries()) {
    const normalized = normalizeForSimilarity(line);
    if (normalized.length === 0 || shared.has(normalized)) {
      continue;
    }
    if (anchors.delete(normalized)) {
      shared.add(normalized);
    } else {
      anchors.set(normalized, index);
    }
  }
  return anchors;
}

function voteForStarts(
  search: WindowSearch,
  scopeStart: number,
  anchors: ReadonlyMap<string, number>,
): Uint16Array {
  const lastStart = search.source.length - search.length;
  const votes = new Uint16Array(lastStart - scopeStart + 1);
  let minAnchorLength = Infinity;
  for (const line of anchors.keys()) {
    minAnchorLength = Math.min(minAnchorLength, line.length);
  }
  for (let index = scopeStart; index < search.source.length; index++) {
    // The similarity normalizer only replaces or removes code units, never adds them.
    const raw = search.source[index] ?? "";
    if (raw.length < minAnchorLength) {
      continue;
    }
    const anchor = anchors.get(normalizeForSimilarity(raw));
    if (anchor === undefined) {
      continue;
    }
    const start = index - anchor - scopeStart;
    if (start >= 0 && start < votes.length) {
      votes[start] = (votes[start] ?? 0) + 1;
    }
  }
  return votes;
}

/** Bucket by vote count to rank candidates without sorting the whole file. */
function* topVotedStarts(
  votes: Uint16Array,
  scopeStart: number,
  maxVotes: number,
): IterableIterator<number> {
  const buckets: number[][] = Array.from({ length: maxVotes + 1 }, () => []);
  let maxSeen = 0;
  let threshold = 1;
  for (let offset = 0; offset < votes.length; offset++) {
    const count = votes[offset] ?? 0;
    const bucket = count >= threshold ? buckets[count] : undefined;
    if (bucket !== undefined && bucket.length < MAX_CANDIDATES) {
      bucket.push(scopeStart + offset);
      maxSeen = Math.max(maxSeen, count);
      if (bucket.length === MAX_CANDIDATES) {
        threshold = count;
      }
    }
  }
  let remaining = MAX_CANDIDATES;
  for (let count = maxSeen; count >= threshold && remaining > 0; count--) {
    for (const start of buckets[count] ?? []) {
      yield start;
      if (--remaining === 0) {
        return;
      }
    }
  }
}

function workForWindow(search: WindowSearch, start: number): number {
  let work = search.length - 1;
  for (let index = start; index < start + search.length; index++) {
    work += search.source[index]?.length ?? 0;
  }
  return Math.max(1, work);
}

interface ScoredWindowResult {
  readonly best: ScoredWindow | undefined;
  readonly allScored: boolean;
}

function betterScore(score: number, best: ScoredWindow | undefined, earlier: boolean): boolean {
  return (
    score >= MIN_SIMILARITY &&
    (best === undefined || score > best.score || (earlier && score === best.score))
  );
}

function bestScoredWindow(
  search: WindowSearch,
  starts: Iterable<number>,
  budget: number,
  scored: Set<number> | undefined,
  preferEarlier = false,
): ScoredWindowResult {
  let remaining = budget;
  let best: ScoredWindow | undefined;
  let allScored = true;
  for (const start of starts) {
    if (scored?.has(start) === true) {
      continue;
    }
    const work = workForWindow(search, start);
    if (work > remaining) {
      allScored = false;
      continue;
    }
    remaining -= work;
    scored?.add(start);
    const earlier = preferEarlier && best !== undefined && start < best.start;
    const score = search.score(start, earlier ? 0 : (best?.score ?? 0));
    if (betterScore(score, best, earlier)) {
      best = { start, score };
    }
  }
  return { best, allScored };
}

function* spreadStarts(scopeStart: number, total: number, count: number): IterableIterator<number> {
  if (count === 0) {
    return;
  }
  yield scopeStart;
  if (count === 1) {
    return;
  }
  yield scopeStart + total - 1;
  const gaps: Array<readonly [number, number]> = [[0, count - 1]];
  for (const [left, right] of gaps) {
    if (right - left > 1) {
      const middle = (left + right) >>> 1;
      yield scopeStart + windowStart(middle, total, count);
      gaps.push([left, middle], [middle, right]);
    }
  }
}

function* withBoundary(starts: Iterable<number>): IterableIterator<number> {
  yield 0;
  let remaining = MAX_CANDIDATES - 1;
  for (const start of starts) {
    if (start !== 0) {
      yield start;
      if (--remaining === 0) {
        return;
      }
    }
  }
}

function scopedLineChars(source: readonly string[], start: number): number {
  let chars = 0;
  for (let index = start; index < source.length; index++) {
    chars += source[index]?.length ?? 0;
  }
  return chars;
}

function bestAscendingWindow(
  score: (start: number, cutoff: number) => number,
  scopeStart: number,
  total: number,
  boundaryScore: (() => number) | undefined,
): ScoredWindow | undefined {
  let best: ScoredWindow | undefined;
  for (let offset = 0; offset < total; offset++) {
    const value =
      offset === 0 && boundaryScore !== undefined
        ? boundaryScore()
        : score(offset, best?.score ?? 0);
    if (betterScore(value, best, false)) {
      best = { start: scopeStart + offset, score: value };
    }
  }
  return best;
}

function exhaustiveBestWindow(
  source: readonly string[],
  wanted: string,
  scopeStart: number,
  length: number,
  total: number,
  boundaryScore: (() => number) | undefined,
): ScoredWindow | undefined {
  const score = windowScorer(wanted, scopeStart === 0 ? source : source.slice(scopeStart), length);
  return bestAscendingWindow(score, scopeStart, total, boundaryScore);
}

/**
 * A BOM-prefixed ASCII request can use the rolling ASCII counter when the source
 * has no literal BOM. The leading pair contributes to length, never overlap.
 */
function bomWindowScorer(
  source: readonly string[],
  wanted: string,
  length: number,
): ((start: number, cutoff: number) => number) | undefined {
  const ascii = wanted.slice(1);
  if (
    length <= 1 ||
    ascii.length < 2 ||
    !wanted.startsWith("\uFEFF") ||
    /[^\x00-\x7f]/.test(ascii)
  ) {
    return undefined;
  }
  const lengths = new Uint32Array(source.length + 1);
  let cumulative = 0;
  for (let index = 0; index < source.length; index++) {
    const line = source[index] ?? "";
    if (line.includes("\uFEFF")) {
      return undefined;
    }
    const normalized = normalizeForSimilarity(line);
    cumulative += normalized.length === 0 ? 0 : normalized.length + 1;
    lengths[index + 1] = cumulative;
  }
  const score = windowScorer(ascii, source, length);
  return (start, cutoff) => {
    const size = Math.max(0, (lengths[start + length] ?? 0) - (lengths[start] ?? 0) - 1);
    const denominator = ascii.length + size - 2;
    return Math.round(score(start, cutoff) * denominator) / (denominator + 1);
  };
}

export function closestPatchWindow(
  source: readonly string[],
  pattern: readonly string[],
  scope: WindowScope,
  boundaryPattern?: readonly string[],
): (ScoredWindow & { readonly sampled: boolean }) | undefined {
  const wanted = normalizeForSimilarity(pattern.join("\n"));
  if (wanted.length === 0) {
    return undefined;
  }
  const length = Math.min(pattern.length, source.length - scope.start);
  const total = source.length - scope.start - length + 1;
  const boundary =
    boundaryPattern === undefined ? undefined : normalizeForSimilarity(boundaryPattern.join("\n"));
  let boundaryScore: (() => number) | undefined;
  if (boundary === "") {
    boundaryScore = () => 0;
  } else if (boundary !== undefined) {
    const similarity = diceSimilarityTo(boundary);
    boundaryScore = () => similarity(normalizeForSimilarity(source.slice(0, length).join("\n")));
  }
  const scopedChars = scopedLineChars(source, scope.start);
  // ASCII multi-line windows use the linear rolling scorer; other windows re-score per start.
  const usesSlidingScorer = length > 1 && wanted.length >= 2 && !/[^\x00-\x7f]/.test(wanted);
  const exhaustiveWork = usesSlidingScorer
    ? scopedChars + total
    : scopedChars * length + total * length;
  if (exhaustiveWork <= EDIT_DIAGNOSTIC_WORK) {
    const best = exhaustiveBestWindow(source, wanted, scope.start, length, total, boundaryScore);
    return best === undefined ? undefined : { ...best, sampled: false };
  }
  if (boundaryScore !== undefined && scopedChars + total <= EDIT_DIAGNOSTIC_WORK) {
    const rolling = bomWindowScorer(source, wanted, length);
    if (rolling !== undefined) {
      const best = bestAscendingWindow(rolling, scope.start, total, boundaryScore);
      return best === undefined ? undefined : { ...best, sampled: false };
    }
  }
  return sampledBestWindow(source, pattern, scope.start, length, total, wanted, boundaryScore);
}

function sampledBestWindow(
  source: readonly string[],
  pattern: readonly string[],
  scopeStart: number,
  length: number,
  total: number,
  wanted: string,
  boundaryScore: (() => number) | undefined,
): (ScoredWindow & { readonly sampled: boolean }) | undefined {
  const similarity = diceSimilarityTo(wanted);
  const search: WindowSearch = {
    source,
    length,
    score: (start, cutoff) =>
      start === 0 && boundaryScore !== undefined
        ? boundaryScore()
        : similarity(
            normalizeForSimilarity(source.slice(start, start + length).join("\n")),
            cutoff,
          ),
  };
  const anchors = distinctiveLines(pattern);
  // Allow each pass to score even the largest in-limit window and reserve work for the fallback.
  const budget = EDIT_DIAGNOSTIC_WORK / 2;
  let scored: Set<number> | undefined;
  if (anchors.size > 0) {
    scored = new Set();
    const votes = voteForStarts(search, scopeStart, anchors);
    const starts = topVotedStarts(votes, scopeStart, anchors.size);
    const anchored = bestScoredWindow(
      search,
      boundaryScore === undefined ? starts : withBoundary(starts),
      budget,
      scored,
    );
    if (anchored.best !== undefined) {
      return { ...anchored.best, sampled: true };
    }
  }
  const samples = Math.min(
    total,
    MAX_CANDIDATES,
    Math.floor(budget / Math.max(wanted.length, length)),
  );
  const fallback = bestScoredWindow(
    search,
    spreadStarts(scopeStart, total, samples),
    budget,
    scored,
    true,
  );
  return fallback.best === undefined
    ? undefined
    : { ...fallback.best, sampled: !(samples === total && fallback.allScored) };
}

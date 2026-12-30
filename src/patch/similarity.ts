import {
  EDIT_DIAGNOSTIC_WORK,
  MIN_SIMILARITY,
  diceSimilarityTo,
  normalizeForSimilarity,
  sampleWindowStarts,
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
  if (anchors.size === 0) {
    return votes;
  }
  for (let index = scopeStart; index < search.source.length; index++) {
    const anchor = anchors.get(normalizeForSimilarity(search.source[index] ?? ""));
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
  for (const [offset, count] of votes.entries()) {
    if (count > 0) {
      buckets[count]?.push(scopeStart + offset);
    }
  }
  let remaining = MAX_CANDIDATES;
  for (let count = maxVotes; count > 0; count--) {
    const starts = buckets[count] ?? [];
    yield* starts.slice(0, remaining);
    remaining -= starts.length;
    if (remaining <= 0) {
      return;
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

function bestScoredWindow(
  search: WindowSearch,
  starts: Iterable<number>,
  budget: number,
): ScoredWindowResult {
  let remaining = budget;
  let best: ScoredWindow | undefined;
  let allScored = true;
  for (const start of starts) {
    const work = workForWindow(search, start);
    if (work > remaining) {
      allScored = false;
      continue;
    }
    remaining -= work;
    const score = search.score(start, best?.score ?? 0);
    if (score >= MIN_SIMILARITY && (best === undefined || score > best.score)) {
      best = { start, score };
    }
  }
  return { best, allScored };
}

function* scopedStarts(scopeStart: number, total: number, count: number): IterableIterator<number> {
  for (const offset of sampleWindowStarts(total, count)) {
    yield scopeStart + offset;
  }
}

function scopedLineChars(source: readonly string[], start: number): number {
  let chars = 0;
  for (let index = start; index < source.length; index++) {
    chars += source[index]?.length ?? 0;
  }
  return chars;
}

function exhaustiveBestWindow(
  source: readonly string[],
  wanted: string,
  scopeStart: number,
  length: number,
  total: number,
): ScoredWindow | undefined {
  const score = windowScorer(wanted, source.slice(scopeStart), length);
  let best: ScoredWindow | undefined;
  for (let offset = 0; offset < total; offset++) {
    const value = score(offset, best?.score ?? 0);
    if (value >= MIN_SIMILARITY && (best === undefined || value > best.score)) {
      best = { start: scopeStart + offset, score: value };
    }
  }
  return best;
}

export function closestPatchWindow(
  source: readonly string[],
  pattern: readonly string[],
  scope: WindowScope,
): (ScoredWindow & { readonly sampled: boolean }) | undefined {
  const wanted = normalizeForSimilarity(pattern.join("\n"));
  if (wanted.length === 0) {
    return undefined;
  }
  const length = Math.min(pattern.length, source.length - scope.start);
  const total = source.length - scope.start - length + 1;
  const scopedChars = scopedLineChars(source, scope.start);
  // ASCII multi-line windows use the linear rolling scorer; other windows re-score per start.
  const usesSlidingScorer = length > 1 && wanted.length >= 2 && !/[^\x00-\x7f]/.test(wanted);
  const exhaustiveWork = usesSlidingScorer
    ? scopedChars + total
    : scopedChars * length + total * length;
  if (exhaustiveWork <= EDIT_DIAGNOSTIC_WORK) {
    const best = exhaustiveBestWindow(source, wanted, scope.start, length, total);
    return best === undefined ? undefined : { ...best, sampled: false };
  }

  const similarity = diceSimilarityTo(wanted);
  const search: WindowSearch = {
    source,
    length,
    score: (start, cutoff) =>
      similarity(normalizeForSimilarity(source.slice(start, start + length).join("\n")), cutoff),
  };
  const anchors = distinctiveLines(pattern);
  const votes = voteForStarts(search, scope.start, anchors);
  // Allow each pass to score even the largest in-limit window and reserve work for the fallback.
  const budget = EDIT_DIAGNOSTIC_WORK / 2;
  const anchored = bestScoredWindow(
    search,
    topVotedStarts(votes, scope.start, anchors.size),
    budget,
  );
  if (anchored.best !== undefined) {
    return { ...anchored.best, sampled: true };
  }
  const samples = Math.min(
    total,
    MAX_CANDIDATES,
    Math.floor(budget / Math.max(wanted.length, length)),
  );
  const fallback = bestScoredWindow(search, scopedStarts(scope.start, total, samples), budget);
  return fallback.best === undefined
    ? undefined
    : { ...fallback.best, sampled: !(samples === total && fallback.allScored) };
}

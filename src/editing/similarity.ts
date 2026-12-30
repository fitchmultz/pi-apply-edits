import { normalizeTypography } from "./text.ts";

export const MIN_SIMILARITY = 0.35;
export const EDIT_DIAGNOSTIC_WORK = 2_000_000;

/** Normalization, bigram counts, and rounding can give a failed match a perfect score. */
export function failedMatchPercentage(score: number): number {
  return Math.min(99, Math.round(score * 100));
}

export function normalizeForSimilarity(value: string): string {
  if (!/[^\x00-\x7f]|[\t-\r]|^ | $|  /.test(value)) {
    return value;
  }
  const collapsed = /[^\x00-\x7f]/.test(value)
    ? normalizeTypography(value).replace(/\p{White_Space}+/gu, " ")
    : value.replace(/[ \t-\r]+/g, " ");
  return collapsed.replace(/^ | $/g, "");
}

/** Score ascending, possibly overlapping windows. Empty lines collapse into a single separator. */
export function windowScorer(
  wanted: string,
  lines: readonly string[],
  length: number,
): (start: number, bestScore: number) => number {
  if (length === 1 || wanted.length < 2 || /[^\x00-\x7f]/.test(wanted)) {
    const score = diceSimilarityTo(wanted);
    return (start, best) => {
      const text =
        length === 1 ? (lines[start] ?? "") : lines.slice(start, start + length).join("\n");
      return score(normalizeForSimilarity(text), best);
    };
  }
  const { text, offsets } = normalizedText(lines);
  const remaining = asciiCounts(wanted);
  let previousStart = 0;
  let previousEnd = 0;
  let lastOverlap = 0;
  return (start, bestScore) => {
    const first = offsets[start] ?? 0;
    // Half-open interval of *pair starts*, excluding the final separator.
    const end = Math.max(first, (offsets[start + length] ?? 0) - 2);
    const total = wanted.length - 1 + end - first;
    if ((2 * Math.min(wanted.length - 1, end - first)) / total <= bestScore) {
      return 0;
    }
    // Only advance the counter for scored windows. A pruned gap can be wider than one window.
    let overlap = lastOverlap;
    const removeEnd = Math.min(first, previousEnd);
    for (let index = previousStart; index < removeEnd; index++) {
      const pair = asciiPair(text.charCodeAt(index), text.charCodeAt(index + 1));
      const count = (remaining[pair] ?? 0) + 1;
      remaining[pair] = count;
      overlap -= Number(count > 0);
    }
    for (let index = Math.max(first, previousEnd); index < end; index++) {
      const pair = asciiPair(text.charCodeAt(index), text.charCodeAt(index + 1));
      const count = (remaining[pair] ?? 0) - 1;
      remaining[pair] = count;
      overlap += Number(count >= 0);
    }
    lastOverlap = overlap;
    previousStart = first;
    previousEnd = end;
    return (2 * overlap) / total;
  };
}

/** Enumerates evenly spaced window starts, including both ends when there are two or more. */
export function* sampleWindowStarts(total: number, count: number): IterableIterator<number> {
  for (let sample = 0; sample < count; sample++) {
    yield windowStart(sample, total, count);
  }
}

export function windowStart(sample: number, total: number, count: number): number {
  return count === total ? sample : Math.floor((sample * (total - 1)) / Math.max(1, count - 1));
}

type DiceScorer = (right: string, bestScore?: number) => number;

/** With a cutoff, return zero for candidates that cannot strictly improve on it. */
export function diceSimilarityTo(left: string): DiceScorer {
  const overlap = /[^\x00-\x7f]/.test(left) ? unicodeOverlap(left) : asciiOverlap(left);
  return (right, bestScore = 0) => {
    if (left === right) {
      return 1;
    }
    const total = left.length + right.length - 2;
    const maximum = Math.min(left.length, right.length) - 1;
    if (maximum <= 0 || (2 * maximum) / total <= bestScore) {
      return 0;
    }
    return (2 * overlap(right)) / total;
  };
}

function normalizedText(lines: readonly string[]): {
  readonly offsets: Uint32Array;
  readonly text: string;
} {
  const bodies: string[] = [];
  const offsets = new Uint32Array(lines.length + 1);
  let offset = 0;
  for (let index = 0; index < lines.length; index++) {
    const body = normalizeForSimilarity(lines[index] ?? "");
    if (body.length > 0) {
      bodies.push(body);
      offset += body.length + 1;
    }
    offsets[index + 1] = offset;
  }
  return { text: bodies.join(" "), offsets };
}

function asciiPair(a: number, b: number): number {
  // Non-ASCII pairs all count against one unused slot, never contributing overlap.
  return (a | b) < 128 ? a * 128 + b : 128 * 128;
}

function asciiCounts(left: string): Int32Array {
  const available = new Int32Array(128 * 128 + 1);
  for (let index = 0; index < left.length - 1; index++) {
    const pair = asciiPair(left.charCodeAt(index), left.charCodeAt(index + 1));
    available[pair] = (available[pair] ?? 0) + 1;
  }
  return available;
}

function asciiOverlap(left: string): (right: string) => number {
  const available = asciiCounts(left);
  const remaining = new Uint32Array(available.length);
  const stamps = new Uint32Array(available.length);
  let generation = 0;
  return (right) => {
    if (++generation > 0xffff_ffff) {
      stamps.fill(0);
      generation = 1;
    }
    let overlap = 0;
    for (let index = 0; index < right.length - 1; index++) {
      const pair = asciiPair(right.charCodeAt(index), right.charCodeAt(index + 1));
      const count = (stamps[pair] === generation ? remaining[pair] : available[pair]) ?? 0;
      if (count > 0) {
        stamps[pair] = generation;
        remaining[pair] = count - 1;
        overlap++;
      }
    }
    return overlap;
  };
}

function unicodeOverlap(left: string): (right: string) => number {
  const available = new Map<string, number>();
  for (let index = 0; index < left.length - 1; index++) {
    const pair = left.slice(index, index + 2);
    available.set(pair, (available.get(pair) ?? 0) + 1);
  }
  return (right) => {
    const matched = new Map<string, number>();
    let overlap = 0;
    for (let index = 0; index < right.length - 1; index++) {
      const pair = right.slice(index, index + 2);
      const count = matched.get(pair) ?? 0;
      if (count < (available.get(pair) ?? 0)) {
        overlap++;
        matched.set(pair, count + 1);
      }
    }
    return overlap;
  };
}

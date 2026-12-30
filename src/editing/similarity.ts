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
  const normalize = normalizedLineAt(lines);
  if (length === 1 || wanted.length < 2) {
    const score = diceSimilarityTo(wanted);
    return (start, best) => {
      const text = length === 1 ? normalize(start) : normalizedWindowText(normalize, start, length);
      return score(text, best);
    };
  }
  const remaining = pairCounts(wanted);
  let head = -1;
  let tail = -1;
  let size = 0;
  let previousEnd = 0;
  let overlap = 0;
  const changePair = (left: number, right: number, delta: 1 | -1) => {
    const pair = packedPair(left, right);
    const count = remaining.get(pair);
    if (count !== undefined) {
      remaining.set(pair, count - delta);
      if (delta === 1 ? count > 0 : count >= 0) {
        overlap += delta;
      }
    }
  };
  const changeLine = (line: string, delta: 1 | -1) => {
    for (let index = 1; index < line.length; index++) {
      changePair(line.charCodeAt(index - 1), line.charCodeAt(index), delta);
    }
  };
  const changeSeparator = (left: string, right: string, delta: 1 | -1) => {
    changePair(left.charCodeAt(left.length - 1), 32, delta);
    changePair(32, right.charCodeAt(0), delta);
  };
  return (start, bestScore) => {
    if (bestScore >= 1) {
      return 0;
    }
    const end = start + length;
    while (head !== -1 && head < start) {
      const body = normalize(head);
      changeLine(body, -1);
      size -= body.length;
      if (head === tail) {
        head = -1;
        tail = -1;
      } else {
        // The previous window still has a nonempty line at tail.
        do {
          head++;
        } while (normalize(head) === "");
        changeSeparator(body, normalize(head), -1);
        size--;
      }
    }
    for (let index = Math.max(start, previousEnd); index < end; index++) {
      const body = normalize(index);
      if (body === "") {
        continue;
      }
      if (tail === -1) {
        head = index;
      } else {
        changeSeparator(normalize(tail), body, 1);
        size++;
      }
      changeLine(body, 1);
      size += body.length;
      tail = index;
    }
    previousEnd = end;
    const pairs = Math.max(0, size - 1);
    const total = wanted.length - 1 + pairs;
    return (2 * Math.min(wanted.length - 1, pairs)) / total <= bestScore
      ? 0
      : (2 * overlap) / total;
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
      return bestScore < 1 ? 1 : 0;
    }
    const total = left.length + right.length - 2;
    const maximum = Math.min(left.length, right.length) - 1;
    if (maximum <= 0 || (2 * maximum) / total <= bestScore) {
      return 0;
    }
    return (2 * overlap(right)) / total;
  };
}

export function normalizedLineAt(lines: readonly string[]): (index: number) => string {
  const normalized: (string | undefined)[] = [];
  return (index) => {
    const prior = normalized[index];
    if (prior !== undefined) {
      return prior;
    }
    const line = normalizeForSimilarity(lines[index] ?? "");
    normalized[index] = line;
    return line;
  };
}

export function normalizedWindowText(
  normalize: (index: number) => string,
  start: number,
  length: number,
): string {
  let text = "";
  for (let index = start; index < start + length; index++) {
    const line = normalize(index);
    if (line.length > 0) {
      text = text === "" ? line : text + " " + line;
    }
  }
  return text;
}

function packedPair(a: number, b: number): number {
  return a * 65536 + b;
}

function pairCounts(left: string): Map<number, number> {
  const counts = new Map<number, number>();
  for (let index = 1; index < left.length; index++) {
    const pair = packedPair(left.charCodeAt(index - 1), left.charCodeAt(index));
    counts.set(pair, (counts.get(pair) ?? 0) + 1);
  }
  return counts;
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

// Scorers run synchronously; each call gets a generation in the shared ASCII scratch space.
const ASCII_REMAINING = new Uint32Array(128 * 128 + 1);
const ASCII_STAMPS = new Uint32Array(ASCII_REMAINING.length);
let asciiGeneration = 0;

function asciiOverlap(left: string): (right: string) => number {
  const dense = left.length >= 4096 ? asciiCounts(left) : undefined;
  const sparse = dense === undefined ? new Map<number, number>() : undefined;
  if (sparse !== undefined) {
    for (let index = 1; index < left.length; index++) {
      const pair = asciiPair(left.charCodeAt(index - 1), left.charCodeAt(index));
      sparse.set(pair, (sparse.get(pair) ?? 0) + 1);
    }
  }
  return (right) => {
    if (++asciiGeneration > 0xffff_ffff) {
      ASCII_STAMPS.fill(0);
      asciiGeneration = 1;
    }
    let overlap = 0;
    for (let index = 0; index < right.length - 1; index++) {
      const pair = asciiPair(right.charCodeAt(index), right.charCodeAt(index + 1));
      const count =
        (ASCII_STAMPS[pair] === asciiGeneration
          ? ASCII_REMAINING[pair]
          : (dense?.[pair] ?? sparse?.get(pair))) ?? 0;
      if (count > 0) {
        ASCII_STAMPS[pair] = asciiGeneration;
        ASCII_REMAINING[pair] = count - 1;
        overlap++;
      }
    }
    return overlap;
  };
}

function unicodeOverlap(left: string): (right: string) => number {
  const counts = pairCounts(left);
  const available = Uint32Array.from(counts.values());
  const slots = new Map<number, number>();
  for (const pair of counts.keys()) {
    slots.set(pair, slots.size);
  }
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
      const slot = slots.get(packedPair(right.charCodeAt(index), right.charCodeAt(index + 1)));
      if (slot === undefined) {
        continue;
      }
      const count = (stamps[slot] === generation ? remaining[slot] : available[slot]) ?? 0;
      if (count > 0) {
        stamps[slot] = generation;
        remaining[slot] = count - 1;
        overlap++;
      }
    }
    return overlap;
  };
}

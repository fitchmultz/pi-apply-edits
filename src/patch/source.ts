export interface PatchChunk {
  anchors: string[];
  lines: Array<{ kind: "context" | "add" | "delete"; text: string }>;
  endOfFile: boolean;
}

export type PatchOperation =
  | { kind: "add"; path: string; content: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; moveTo?: string | undefined; chunks: PatchChunk[] };

export type PatchUpdate = Extract<PatchOperation, { kind: "update" }>;
/** Read views for patch internals; parsed values remain owned by the caller. */
export type ReadonlyPatchChunk = Readonly<Omit<PatchChunk, "anchors" | "lines">> & {
  readonly anchors: readonly string[];
  readonly lines: readonly Readonly<PatchChunk["lines"][number]>[];
};
export type ReadonlyPatchUpdate = Readonly<Omit<PatchUpdate, "chunks">> & {
  readonly chunks: readonly ReadonlyPatchChunk[];
};
export type ReadonlyPatchOperation =
  | Readonly<Exclude<PatchOperation, PatchUpdate>>
  | ReadonlyPatchUpdate;
export type MatchStrategy = "exact" | "whitespace" | "typography";
export interface PatchMatch {
  line: number;
  strategy: MatchStrategy;
}

export interface SourceLine {
  readonly text: string;
  readonly ending: string;
  readonly start: number;
  readonly end: number;
}

export const MAX_FILES = 64;
export const MAX_CHUNKS = 100;

export function validateText(text: unknown, label: string): void {
  if (typeof text !== "string") {
    throw new Error(`${label} must be a string`);
  }
  if (text.includes("\0")) {
    throw new Error(`${label} cannot contain NUL bytes`);
  }
  if (!text.isWellFormed()) {
    throw new Error(`${label} must contain valid Unicode text`);
  }
}

export function splitLines(text: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = 0;
  let nextLf = text.indexOf("\n");
  let nextCr = text.indexOf("\r");
  // Advance only the cursor(s) consumed by this ending so sparse endings aren't searched again.
  while (nextLf !== -1 || nextCr !== -1) {
    let separator: number;
    let ending: string;
    if (nextLf !== -1 && (nextCr === -1 || nextLf < nextCr)) {
      separator = nextLf;
      ending = "\n";
      nextLf = text.indexOf("\n", separator + 1);
    } else {
      separator = nextCr;
      if (nextLf === separator + 1) {
        ending = "\r\n";
        nextLf = text.indexOf("\n", separator + 2);
      } else {
        ending = "\r";
      }
      nextCr = text.indexOf("\r", separator + ending.length);
    }
    const end = separator + ending.length;
    lines.push({ text: text.slice(start, separator), ending, start, end });
    start = end;
  }
  if (start < text.length) {
    lines.push({ text: text.slice(start), ending: "", start, end: text.length });
  }
  return lines;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

const GIT_EXTENDED_HEADER_PREFIXES = [
  "diff --git ",
  "index ",
  "new file mode ",
  "deleted file mode ",
  "similarity index ",
  "dissimilarity index ",
  "rename from ",
  "rename to ",
  "copy from ",
  "copy to ",
  "old mode ",
  "new mode ",
] as const;

function isFileHeader(raw: string): boolean {
  return raw.startsWith("--- ") || raw.startsWith("+++ ");
}

function isGitExtendedHeader(raw: string): boolean {
  return GIT_EXTENDED_HEADER_PREFIXES.some((prefix) => raw.startsWith(prefix));
}

export interface ParsedDiffLine {
  readonly kind: "add" | "remove" | "same" | "hunk";
  readonly sign: string;
  readonly code: string;
  readonly line: number | undefined;
  readonly oldLine: number | undefined;
  readonly oldIndex: number | undefined;
  readonly newIndex: number | undefined;
  readonly plain: boolean;
}

export interface ParsedUnifiedDiff {
  readonly lines: readonly ParsedDiffLine[];
  readonly contents: readonly string[];
  readonly oldText: string;
  readonly newText: string;
}

export function linesOf(text: string): readonly string[] {
  if (text.length === 0) {
    return [];
  }
  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
  return trimmed.split("\n");
}

export function parseUnifiedDiff(rawLines: readonly string[]): ParsedUnifiedDiff {
  const lines: ParsedDiffLine[] = [];
  const contents: string[] = [];
  const oldLines: string[] = [];
  const newLines: string[] = [];
  const state: {
    inHunk: boolean;
    seenHunk: boolean;
    headerlessBody: boolean;
    oldLine: number | undefined;
    newLine: number | undefined;
    oldRemaining: number | undefined;
    newRemaining: number | undefined;
  } = {
    inHunk: false,
    seenHunk: false,
    headerlessBody: false,
    oldLine: undefined,
    newLine: undefined,
    oldRemaining: undefined,
    newRemaining: undefined,
  };

  const pushLine = (entry: ParsedDiffLine): void => {
    lines.push(entry);
    contents.push(entry.code);
  };

  const finishIfCountedHunkComplete = (): void => {
    if (
      state.inHunk &&
      state.oldRemaining !== undefined &&
      state.newRemaining !== undefined &&
      state.oldRemaining <= 0 &&
      state.newRemaining <= 0
    ) {
      state.inHunk = false;
    }
  };

  const markBodyStarted = (): void => {
    if (!state.seenHunk) {
      state.headerlessBody = true;
    }
  };

  const pushHunk = (raw: string, match: RegExpExecArray | null): void => {
    state.inHunk = true;
    state.seenHunk = true;
    state.headerlessBody = false;
    if (match === null) {
      state.oldLine = undefined;
      state.newLine = undefined;
      state.oldRemaining = undefined;
      state.newRemaining = undefined;
    } else {
      state.oldLine = Number.parseInt(match[1] ?? "1", 10);
      state.oldRemaining = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
      state.newLine = Number.parseInt(match[3] ?? "1", 10);
      state.newRemaining = match[4] === undefined ? 1 : Number.parseInt(match[4], 10);
    }
    pushLine({
      kind: "hunk",
      sign: "",
      code: raw,
      line: undefined,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: undefined,
      plain: true,
    });
    finishIfCountedHunkComplete();
  };

  const pushAdd = (raw: string): void => {
    markBodyStarted();
    const code = raw.slice(1);
    const newIndex = newLines.length;
    newLines.push(code);
    pushLine({
      kind: "add",
      sign: "+",
      code,
      line: state.newLine,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex,
      plain: false,
    });
    if (state.newLine !== undefined) {
      state.newLine = state.newLine + 1;
    }
    if (state.newRemaining !== undefined && state.newRemaining > 0) {
      state.newRemaining = state.newRemaining - 1;
    }
    finishIfCountedHunkComplete();
  };

  const pushRemove = (raw: string): void => {
    markBodyStarted();
    const code = raw.slice(1);
    const oldIndex = oldLines.length;
    oldLines.push(code);
    pushLine({
      kind: "remove",
      sign: "-",
      code,
      line: undefined,
      oldLine: state.oldLine,
      oldIndex,
      newIndex: undefined,
      plain: false,
    });
    if (state.oldLine !== undefined) {
      state.oldLine = state.oldLine + 1;
    }
    if (state.oldRemaining !== undefined && state.oldRemaining > 0) {
      state.oldRemaining = state.oldRemaining - 1;
    }
    finishIfCountedHunkComplete();
  };

  const pushContext = (raw: string): void => {
    markBodyStarted();
    const code = raw.slice(1);
    const oldIndex = oldLines.length;
    const newIndex = newLines.length;
    oldLines.push(code);
    newLines.push(code);
    pushLine({
      kind: "same",
      sign: " ",
      code,
      line: state.newLine,
      oldLine: state.oldLine,
      oldIndex,
      newIndex,
      plain: false,
    });
    if (state.newLine !== undefined) {
      state.newLine = state.newLine + 1;
    }
    if (state.oldLine !== undefined) {
      state.oldLine = state.oldLine + 1;
    }
    if (state.newRemaining !== undefined && state.newRemaining > 0) {
      state.newRemaining = state.newRemaining - 1;
    }
    if (state.oldRemaining !== undefined && state.oldRemaining > 0) {
      state.oldRemaining = state.oldRemaining - 1;
    }
    finishIfCountedHunkComplete();
  };

  for (const raw of rawLines) {
    if (!state.headerlessBody && raw.startsWith("diff --git ")) {
      state.inHunk = false;
      continue;
    }
    if (!state.inHunk && !state.headerlessBody && (isFileHeader(raw) || isGitExtendedHeader(raw))) {
      continue;
    }
    const hunkMatch = HUNK_HEADER.exec(raw);
    if (hunkMatch !== null) {
      pushHunk(raw, hunkMatch);
      continue;
    }
    if (raw.startsWith("@@")) {
      pushHunk(raw, null);
      continue;
    }
    if (raw.startsWith("+")) {
      pushAdd(raw);
      continue;
    }
    if (raw.startsWith("-")) {
      pushRemove(raw);
      continue;
    }
    if (raw.startsWith(" ") || (state.inHunk && raw === "")) {
      pushContext(raw);
      continue;
    }
    pushLine({
      kind: "same",
      sign: "",
      code: raw,
      line: undefined,
      oldLine: undefined,
      oldIndex: undefined,
      newIndex: undefined,
      plain: true,
    });
  }

  return { lines, contents, oldText: oldLines.join("\n"), newText: newLines.join("\n") };
}

export function sliceParsedDiff(diff: ParsedUnifiedDiff, maxLines: number): ParsedUnifiedDiff {
  const lines = diff.lines.slice(0, maxLines);
  const contents = diff.contents.slice(0, maxLines);
  const oldLines: string[] = [];
  const newLines: string[] = [];
  const remapped: ParsedDiffLine[] = [];
  for (const entry of lines) {
    let oldIndex: number | undefined;
    let newIndex: number | undefined;
    if (!entry.plain && entry.oldIndex !== undefined) {
      oldIndex = oldLines.length;
      oldLines.push(entry.code);
    }
    if (!entry.plain && entry.newIndex !== undefined) {
      newIndex = newLines.length;
      newLines.push(entry.code);
    }
    remapped.push({ ...entry, oldIndex, newIndex });
  }
  return {
    lines: remapped,
    contents,
    oldText: oldLines.join("\n"),
    newText: newLines.join("\n"),
  };
}

// Adapted from OpenAI Codex's apply-patch parser, seek_sequence and file_update.
// Copyright 2025 OpenAI. Apache-2.0; see LICENSE-codex.
// Source: rust-v0.155.1, 4e21628f9ec9ee656650cd2b62ef92225725b5ac.
// This port retains strict envelopes, literal paths and byte-preserving reconstruction.
import { truncateUtf8 } from "../editing/text.ts";
import { trimWhitespace } from "./diagnostics.ts";
import {
  MAX_CHUNKS,
  MAX_FILES,
  splitLines,
  validateText,
  type PatchChunk,
  type PatchOperation,
  type ReadonlyPatchOperation,
  type SourceLine,
} from "./source.ts";

const DRIVE_ROOT = /^[A-Za-z]:[\\/]/u;
const EXTENDED_PREFIX = /^(?:\\\\|\/\/)\?[\\/]/u;
const EXTENDED_UNC_ROOT = /^(?:\\\\|\/\/)\?[\\/]UNC[\\/][^\\/]+[\\/][^\\/]+(?:[\\/]|$)/iu;
const UNC_ROOT = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+(?:[\\/]|$)/u;
const FILE_OPERATIONS = ["*** Add File:", "*** Delete File:", "*** Update File:"] as const;

function windowsVolumeRootLength(path: string): number {
  if (DRIVE_ROOT.test(path)) {
    return 3;
  }
  const extended = EXTENDED_PREFIX.exec(path)?.[0].length;
  if (extended !== undefined) {
    const volume = path.slice(extended);
    if (/^UNC(?:[\\/]|$)/iu.test(volume)) {
      return EXTENDED_UNC_ROOT.exec(path)?.[0].length ?? 0;
    }
    if (/^[A-Za-z]:/u.test(volume)) {
      return DRIVE_ROOT.test(volume) ? extended + 3 : 0;
    }
  }
  return UNC_ROOT.exec(path)?.[0].length ?? 0;
}

export function windowsRootLength(path: string): number {
  const volume = windowsVolumeRootLength(path);
  return volume > 0 ? volume : Number(path.startsWith("\\") || path.startsWith("/"));
}

export function isWindowsPathStyle(path: string): boolean {
  // A leading // is also valid POSIX syntax. Only infer unambiguous roots.
  return DRIVE_ROOT.test(path) || (path.startsWith("\\\\") && windowsVolumeRootLength(path) > 0);
}

/** Pure POSIX + Windows absolute-path check; Windows syntax only applies when `windows` is true. */
function isAbsolutePath(path: string, windows = false): boolean {
  if (windows) {
    return windowsRootLength(path) > 0;
  }
  return path.startsWith("/");
}

function isHomePath(path: string, windows: boolean): boolean {
  return path === "~" || path.startsWith("~/") || (windows && path.startsWith("~\\"));
}

/** Pure lexical path join matching `operationPath`; leaves `~`/`~/` unexpanded without a resolver. */
export function resolvePatchPath(input: string, cwd: string): string {
  const windows = isWindowsPathStyle(cwd);
  if (isHomePath(input, windows) || (windows && /^[A-Za-z]:(?![\\/])/u.test(input))) {
    return input;
  }
  if (isAbsolutePath(input, windows)) {
    return input;
  }
  const sep = windows ? "\\" : "/";
  const prefix = cwd.endsWith("/") || (windows && cwd.endsWith("\\")) ? cwd : `${cwd}${sep}`;
  return `${prefix}${input}`;
}

function displayBase(cwd: string, windows: boolean): string {
  const normalizedCwd = windows ? cwd.replaceAll("\\", "/") : cwd;
  if (normalizedCwd === "//") {
    return normalizedCwd;
  }
  // A drive or slash-only root needs its separator; a UNC share doesn't.
  const driveRoot = windows
    ? /^(?:\/\/[?.]\/)?[A-Za-z]:(?:\/|$)/u.exec(normalizedCwd)?.[0]
    : undefined;
  if (driveRoot !== undefined && !driveRoot.endsWith("/")) {
    return "";
  }
  const rootEnd = driveRoot?.length ?? Number(normalizedCwd.startsWith("/"));
  let baseEnd = normalizedCwd.length;
  while (baseEnd > rootEnd && normalizedCwd[baseEnd - 1] === "/") {
    baseEnd--;
  }
  return normalizedCwd.slice(0, baseEnd);
}

function windowsDisplayPrefix(path: string, base: string): number | undefined {
  const normalized = path.replaceAll("\\", "/");
  const rootEnd = windowsVolumeRootLength(normalized);
  const rootLength = rootEnd - Number(normalized[rootEnd - 1] === "/");
  const foldedBase = base.toLowerCase();
  let end = base.length;
  if (normalized.slice(0, end).toLowerCase() !== foldedBase) {
    // Case conversion can expand characters. Align on separators, not folded offsets.
    if (!normalized.toLowerCase().startsWith(foldedBase)) {
      return undefined;
    }
    end = 0;
    for (
      let separator = base.indexOf("/");
      separator !== -1;
      separator = base.indexOf("/", separator + 1)
    ) {
      end = normalized.indexOf("/", end) + 1;
    }
    if (!base.endsWith("/")) {
      const boundary = normalized.indexOf("/", end);
      end = boundary === -1 ? normalized.length : boundary;
    }
    if (normalized.slice(0, end).toLowerCase() !== foldedBase) {
      return undefined;
    }
  }
  return end >= rootLength ? end : undefined;
}

/** Pure portable display relativizer matching `displayPathFor` on POSIX and Windows. */
export function displayRelativePath(
  path: string,
  cwd: string,
  windows = isWindowsPathStyle(cwd),
): string {
  const base = displayBase(cwd, windows);
  if (base.length === 0 || (!windows && base === "/" && path.startsWith("//"))) {
    return path;
  }
  let end: number | undefined;
  if (windows) {
    end = windowsDisplayPrefix(path, base);
  } else if (path.startsWith(base)) {
    end = base.length;
  }
  if (end === undefined) {
    return path;
  }
  const suffix = path.slice(end);
  const separators = windows ? /^[\\/]+/u : /^\/+/u;
  const display = suffix.replace(separators, "");
  if (display.length === 0) {
    return ".";
  }
  if (display === suffix && !base.endsWith("/")) {
    return path;
  }
  if (isHomePath(display, windows)) {
    return display.startsWith("~\\") ? `.\\${display}` : `./${display}`;
  }
  return display;
}

export const PATCH_GRAMMAR = String.raw`start: "*** Begin Patch" NL operation+ "*** End Patch" NL?
operation: add | delete | update
add: "*** Add File: " PATH NL add_line*
delete: "*** Delete File: " PATH NL
update: "*** Update File: " PATH NL (move change? | change)
move: "*** Move to: " PATH NL
change: (change_line+ chunk* | chunk+) eof?
chunk: anchor+ change_line+
anchor: ("@@" | "@@ " PATH) NL
add_line: "+" TEXT? NL
change_line: ("+" | "-" | " ") TEXT? NL | NL
eof: "*** End of File" NL
PATH: /[^\r\n\x00]+/
TEXT: /[^\r\n\x00]+/
NL: /\r\n|\n|\r/
`;

interface PathSpan {
  start: number;
  end: number;
  path: string;
  /** Exact input text covered by the offsets, re-checked before binding splices it. */
  text: string;
}
/** Each parse allocates fresh operations and spans; ownership transfers to the caller. */
export interface ParsedPatch {
  operations: PatchOperation[];
  paths: PathSpan[];
}

/** Owns the cursor and header spans; operation readers consume exactly their body. */
class PatchParser {
  readonly #lines: readonly SourceLine[];
  readonly #paths: PathSpan[] = [];
  #index = 1;

  constructor(input: string) {
    validateText(input, "Patch");
    this.#lines = splitLines(input);
    const begin = this.#lines[0];
    if (begin?.text !== "*** Begin Patch") {
      this.failAt(0, `expected '*** Begin Patch', found ${foundLine(begin?.text)}`);
    }
    const lastIndex = this.#lines.length - 1;
    const last = this.#lines[lastIndex];
    if (last?.text !== "*** End Patch") {
      const earlierEnd = this.#lines.findIndex(
        (line, index) => index > 0 && index < lastIndex && line.text === "*** End Patch",
      );
      if (earlierEnd >= 0) {
        const followingIndex = earlierEnd + 1;
        this.failAt(followingIndex, unexpectedContentAfterEnd(this.#lines[followingIndex]?.text));
      }
      if (lastIndex > 0) {
        this.failAt(lastIndex, `expected '*** End Patch', found ${foundLine(last?.text)}`);
      }
      this.failAt(
        lastIndex + 1,
        "expected '*** End Patch' after '*** Begin Patch', found end of patch",
      );
    }
  }

  parse(): ParsedPatch {
    const operations: PatchOperation[] = [];
    while (!this.atEndPatchLine()) {
      operations.push(this.readOperation(operations.length));
    }
    if (operations.length === 0) {
      throw new Error("Patch must contain at least one file operation");
    }
    return { operations, paths: this.#paths };
  }

  private failAt(index: number, message: string): never {
    throw new Error(`Invalid patch at line ${index + 1}: ${message}`);
  }

  private fail(message: string): never {
    return this.failAt(this.#index, message);
  }

  private current(): SourceLine {
    const line = this.#lines.at(this.#index);
    if (!line) {
      return this.fail("unexpected end of patch");
    }
    return line;
  }

  /** Advances past the current line after its reader accepted it; the only cursor write. */
  private consume(): void {
    this.#index++;
  }

  /** True at the final End Patch line, which no reader may consume as a body line. */
  private atEndPatchLine(): boolean {
    return this.#index >= this.#lines.length - 1;
  }

  private readPath(header: string, role = "path"): string {
    const line = this.current();
    if (line.text === header) {
      this.fail("path must be non-empty");
    }
    const prefix = `${header} `;
    if (!line.text.startsWith(prefix)) {
      this.fail(`'${header}' must be followed by a space and ${role}`);
    }
    const path = line.text.slice(prefix.length);
    if (path.length === 0) {
      this.fail("path must be non-empty");
    }
    this.consume();
    this.#paths.push({
      start: line.start + prefix.length,
      end: line.end - line.ending.length,
      path,
      text: path,
    });
    return path;
  }

  private hasBody(): boolean {
    if (this.atEndPatchLine()) {
      return false;
    }
    const text = this.current().text;
    return !text.startsWith("*** ") || text === "*** End of File";
  }

  private readOperation(count: number): PatchOperation {
    const headerIndex = this.#index;
    const header = this.current().text;
    const operation = FILE_OPERATIONS.find((prefix) => header.startsWith(prefix));
    if (operation !== undefined) {
      const path = this.readPath(operation);
      if (count >= MAX_FILES) {
        this.failAt(headerIndex, `patch cannot contain more than ${MAX_FILES} file operations`);
      }
      switch (operation) {
        case "*** Add File:":
          return this.readAdd(path);
        case "*** Delete File:":
          return { kind: "delete", path };
        case "*** Update File:":
          return this.readUpdate(path, headerIndex);
      }
    }
    if (header.startsWith("*** Move to:")) {
      return this.failAt(
        headerIndex,
        "'*** Move to:' must immediately follow an '*** Update File:' header",
      );
    }
    if (header === "*** End Patch") {
      return this.failAt(
        headerIndex + 1,
        unexpectedContentAfterEnd(this.#lines[headerIndex + 1]?.text),
      );
    }
    if (header === "*** End of File") {
      return this.failAt(headerIndex, "'*** End of File' must follow a non-empty update chunk");
    }
    return this.failAt(headerIndex, "expected Add File, Delete File, or Update File header");
  }

  private readAdd(path: string): PatchOperation {
    const content: string[] = [];
    while (this.hasBody()) {
      const line = this.current();
      if (!line.text.startsWith("+")) {
        this.fail(
          "Add File lines must start with '+' (including blank lines); do not use @@ headers",
        );
      }
      this.consume();
      content.push(line.text.slice(1), line.ending);
    }
    return { kind: "add", path, content: content.join("") };
  }

  private readUpdate(path: string, headerIndex: number): PatchOperation {
    const next = this.#lines.at(this.#index)?.text;
    let moveTo: string | undefined;
    if (next?.startsWith("*** Move to:") === true) {
      moveTo = this.readPath("*** Move to:", "destination path");
    }
    const chunks: PatchChunk[] = [];
    while (this.hasBody()) {
      if (chunks.length >= MAX_CHUNKS) {
        this.fail(`update cannot contain more than ${MAX_CHUNKS} chunks`);
      }
      const chunk = this.readChunk();
      chunks.push(chunk);
    }
    if (chunks.length === 0 && moveTo === undefined) {
      this.failAt(headerIndex, "Update File requires changes or Move to");
    }
    return { kind: "update", path, chunks, ...(moveTo === undefined ? {} : { moveTo }) };
  }

  private readChunk(): PatchChunk {
    const chunkIndex = this.#index;
    const anchors: string[] = [];
    const lines: Array<PatchChunk["lines"][number]> = [];
    let endOfFile = false;
    while (this.hasBody()) {
      const text = this.current().text;
      const anchor = text === "@@" || text.startsWith("@@ ");
      if (anchor && lines.length > 0) {
        break;
      }
      if (text === "*** End of File") {
        const eofIndex = this.#index;
        if (lines.length === 0) {
          this.failAt(eofIndex, "End of File requires a non-empty chunk");
        }
        this.consume();
        if (this.hasBody()) {
          this.failAt(eofIndex, "End of File must be the last line of an update");
        }
        endOfFile = true;
        break;
      }
      if (anchor) {
        const named = this.readAnchor(text);
        if (named !== undefined) {
          anchors.push(named);
        }
      } else {
        lines.push(this.readChangeLine(text));
      }
      this.consume();
    }
    if (lines.length === 0) {
      this.failAt(chunkIndex, "update chunk must contain lines after its anchors");
    }
    return { anchors, lines, endOfFile };
  }

  private readAnchor(text: string): string | undefined {
    if (text === "@@") {
      return;
    }
    const anchor = text.slice(3);
    if (trimWhitespace(anchor).length === 0) {
      this.fail("named @@ anchor must be non-empty");
    }
    return anchor;
  }

  private readChangeLine(text: string): PatchChunk["lines"][number] {
    if (text.startsWith("+")) {
      return { kind: "add", text: text.slice(1) };
    }
    if (text.startsWith("-")) {
      return { kind: "delete", text: text.slice(1) };
    }
    if (text === "" || text.startsWith(" ")) {
      return { kind: "context", text: text.slice(1) };
    }
    return this.fail("Update File lines must start with ' ', '+', or '-'");
  }
}

function foundLine(text: string | undefined): string {
  if (text === undefined) {
    return "end of patch";
  }
  const excerpt = truncateUtf8(text, 256);
  return JSON.stringify(excerpt.truncated ? `${excerpt.text}...` : excerpt.text);
}

function unexpectedContentAfterEnd(text: string | undefined): string {
  return `unexpected content after earlier '*** End Patch': found ${foundLine(text)}`;
}

/** Path spans are UTF-16 offsets into untouched input, excluding header syntax/EOL. */
export function parsePatch(input: string): ParsedPatch {
  return new PatchParser(input).parse();
}

interface PatchView {
  readonly operations: readonly ReadonlyPatchOperation[];
  readonly paths: readonly Readonly<PathSpan>[];
}

// Keep just the raw and cwd-bound spellings of the latest patch. Pi renders the
// former even after preflight and execution have consumed the latter.
const patchViews = new Map<string, PatchView>();

/** Only internal read-only consumers share a parse. Public parsePatch callers own their result. */
export function readPatch(input: string): PatchView {
  const cached = patchViews.get(input);
  if (cached) {
    return cached;
  }
  const parsed = parsePatch(input);
  patchViews.clear();
  patchViews.set(input, parsed);
  return parsed;
}

/** Bind only parsed headers; body text and absolute path spellings are unchanged. */
export function bindPatchPaths(
  input: string,
  cwd: string,
  resolvePath?: (path: string, cwd: string) => string,
): string {
  validateText(cwd, "cwd");
  const windows = isWindowsPathStyle(cwd);
  if (!isAbsolutePath(cwd, windows)) {
    throw new Error("cwd must be absolute");
  }
  const parsed = readPatch(input);
  const resolver = resolvePath ?? resolvePatchPath;
  const parts: string[] = [];
  const paths: PathSpan[] = [];
  let changed = false;
  let cursor = 0;
  let shift = 0;
  for (const span of parsed.paths) {
    if (input.slice(span.start, span.end) !== span.text) {
      throw new Error(
        "Patch path offsets changed after parsing; refusing to bind a different path",
      );
    }
    const path = isAbsolutePath(span.path, windows) ? span.path : resolver(span.path, cwd);
    validateText(path, "Patch path");
    if (path.length === 0) {
      throw new Error("Patch path must be non-empty");
    }
    if (/[\r\n]/.test(path)) {
      throw new Error("Patch path contains a line break after working-directory binding");
    }
    const start = span.start + shift;
    if (path !== span.path) {
      changed = true;
      parts.push(input.slice(cursor, span.start), path);
      cursor = span.end;
      shift += path.length - span.text.length;
    }
    paths.push({ start, end: start + path.length, path, text: path });
  }
  if (!changed) {
    return input;
  }
  parts.push(input.slice(cursor));
  const result = parts.join("");
  let spanIndex = 0;
  const takePath = (): string => {
    const span = paths[spanIndex++];
    if (span === undefined) {
      throw new Error("Patch operation has no matching path span");
    }
    return span.path;
  };
  const operations = parsed.operations.map((operation) => {
    const path = takePath();
    if (operation.kind === "update" && operation.moveTo !== undefined) {
      return { ...operation, path, moveTo: takePath() };
    }
    return { ...operation, path };
  });
  patchViews.clear();
  patchViews.set(input, parsed);
  patchViews.set(result, { paths, operations });
  return result;
}

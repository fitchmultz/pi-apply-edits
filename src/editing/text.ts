export type LineEnding = "\n" | "\r\n" | "\r";
export interface TextLine {
  readonly start: number;
  readonly end: number;
  readonly bodyEnd: number;
  readonly body: string;
  readonly ending: LineEnding | "";
  readonly number: number;
}
const UTF8_BOM = new Uint8Array([0xef, 0xbb, 0xbf]);
const UTF8_ENCODER = new TextEncoder();
const UTF8_CHUNK_CODE_UNITS = 16 * 1024;
// Even when every code unit encodes to three bytes, the chunk fits in one call.
const UTF8_SCRATCH = new Uint8Array(3 * UTF8_CHUNK_CODE_UNITS);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const UNICODE_SPACES = "\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000";
const TYPOGRAPHIC_SPACES = new RegExp(`[${UNICODE_SPACES}]`, "g");
const BLANK_LINE = new RegExp(`^[ \t${UNICODE_SPACES}]*$`);
const LONG_OCCURRENCE_NEEDLE = 256;
export function splitLines(text: string): TextLine[] {
  const lines: TextLine[] = [];
  let start = 0;
  let number = 1;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char !== "\n" && char !== "\r") {
      continue;
    }
    const ending = char === "\r" && text[index + 1] === "\n" ? "\r\n" : char;
    const end = index + ending.length;
    lines.push({ start, end, bodyEnd: index, body: text.slice(start, index), ending, number });
    start = end;
    number++;
    if (ending === "\r\n") {
      index++;
    }
  }
  if (start < text.length) {
    lines.push({
      start,
      end: text.length,
      bodyEnd: text.length,
      body: text.slice(start),
      ending: "",
      number,
    });
  }
  return lines;
}
/** APFS-faithful case folding for respelling checks and mutation queue keys. */
export function foldName(name: string): string {
  if (!/[^\x00-\x7f]/.test(name)) {
    return name.toLowerCase();
  }
  return Array.from(name.normalize("NFD"))
    .map((character) => {
      // APFS distinguishes dotless i; both sharp-S spellings fold to ss.
      if (character === "ı") {
        return character;
      }
      if (character === "ẞ") {
        return "ss";
      }
      return character.toUpperCase().toLowerCase();
    })
    .join("")
    .normalize("NFC");
}

/** Normalize typographic punctuation and spaces without trimming content. */
export function normalizeTypography(text: string): string {
  if (!/[^\x00-\x7f]/.test(text)) {
    return text;
  }
  return text
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
    .replace(TYPOGRAPHIC_SPACES, " ");
}
/** Strip only matching spaces so content such as U+FEFF is never silently deleted. */
export function normalizeLine(line: string): string {
  return normalizeTypography(line).replace(/[ \t]+$/, "");
}
export function trimStartSpacesAndTabs(line: string): string {
  return line.replace(/^[ \t]+/, "");
}
export function isBlankLine(line: string): boolean {
  return BLANK_LINE.test(line);
}
export function hasFinalLineEnding(text: string): boolean {
  return text.endsWith("\n") || text.endsWith("\r");
}
function endsLineAt(text: string, index: number): boolean {
  return text[index] === "\n" || (text[index] === "\r" && text[index + 1] !== "\n");
}
/** Returns the physical line start only if it is within the bounded search. */
export function lineStartAt(text: string, offset: number, floor: number): number | undefined {
  for (let start = offset; start > floor; start--) {
    if (endsLineAt(text, start - 1)) {
      return start;
    }
  }
  return floor === 0 || endsLineAt(text, floor - 1) ? floor : undefined;
}
function countLf(text: string): number {
  let count = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    count++;
  }
  return count;
}
export function countTextLines(text: string): number {
  let lines = text.length === 0 ? 0 : 1 + countLf(text);
  for (let i = text.indexOf("\r"); i !== -1; i = text.indexOf("\r", i + 1)) {
    if (text[i + 1] !== "\n") {
      lines++;
    }
  }
  return lines;
}
export function findOccurrences(
  content: string,
  search: string,
  limit = Number.POSITIVE_INFINITY,
): number[] {
  const offsets: number[] = [];
  if (search.length === 0) {
    return offsets;
  }
  let from = 0;
  while (from <= content.length - search.length && offsets.length < limit) {
    const index = content.indexOf(search, from);
    if (index < 0) {
      break;
    }
    const previous = from - 1;
    offsets.push(index);
    // Overlapping matches must remain visible to uniqueness and overlap checks.
    from = index + 1;
    if (
      search.length >= LONG_OCCURRENCE_NEEDLE &&
      previous >= 0 &&
      index - previous < search.length &&
      offsets.length < limit &&
      from <= content.length - search.length
    ) {
      // Native searches are fast until they repeatedly compare mostly the same long match.
      appendOverlappingOccurrences(content, search, index + search.length, limit, offsets);
      break;
    }
  }
  return offsets;
}
function appendOverlappingOccurrences(
  content: string,
  search: string,
  from: number,
  limit: number,
  offsets: number[],
): void {
  const prefix = new Uint32Array(search.length);
  let matched = 0;
  for (let i = 1; i < search.length; i++) {
    const code = search.charCodeAt(i);
    while (matched > 0 && code !== search.charCodeAt(matched)) {
      matched = prefix[matched - 1] ?? 0;
    }
    matched += Number(code === search.charCodeAt(matched));
    prefix[i] = matched;
  }
  // Continue from the last complete match, retaining the suffix that can start the next match.
  matched = prefix[search.length - 1] ?? 0;
  for (let i = from; i < content.length && offsets.length < limit; i++) {
    const code = content.charCodeAt(i);
    while (matched > 0 && code !== search.charCodeAt(matched)) {
      matched = prefix[matched - 1] ?? 0;
    }
    matched += Number(code === search.charCodeAt(matched));
    if (matched === search.length) {
      offsets.push(i + 1 - matched);
      matched = prefix[matched - 1] ?? 0;
    }
  }
}
export function lineNumbersAt(content: string, offsets: readonly number[]): number[] {
  const lines: number[] = [];
  if (offsets.length === 0) {
    return lines;
  }
  let line = 1;
  let lf = content.indexOf("\n");
  let cr = content.indexOf("\r");
  for (const offset of offsets) {
    while (lf !== -1 && lf < offset) {
      line++;
      lf = content.indexOf("\n", lf + 1);
    }
    while (cr !== -1 && cr < offset) {
      if (content[cr + 1] !== "\n") {
        line++;
      }
      cr = content.indexOf("\r", cr + 1);
    }
    lines.push(line);
  }
  return lines;
}
export function lineEndingsAt(
  content: string,
  offsets: readonly number[],
  preferredFallback?: (index: number) => LineEnding | undefined,
): LineEnding[] {
  const endings: LineEnding[] = [];
  const fallback = lazyLineEnding(content);
  let cursor = 0;
  for (const [index, offset] of offsets.entries()) {
    if (content[offset] === "\n" && content[offset - 1] === "\r") {
      endings.push("\r\n");
      continue;
    }
    cursor = Math.max(cursor, offset);
    while (cursor < content.length && content[cursor] !== "\r" && content[cursor] !== "\n") {
      cursor++;
    }
    const char = content[cursor];
    if (char === "\r") {
      endings.push(content[cursor + 1] === "\n" ? "\r\n" : "\r");
    } else {
      endings.push(char === "\n" ? "\n" : (preferredFallback?.(index) ?? fallback()));
    }
  }
  return endings;
}
export function lastLineEndingWithin(
  content: string,
  start: number,
  end: number,
): LineEnding | undefined {
  for (let index = end - 1; index >= start; index--) {
    if (content[index] === "\n") {
      return index > 0 && content[index - 1] === "\r" ? "\r\n" : "\n";
    }
    if (content[index] === "\r") {
      return "\r";
    }
  }
  return undefined;
}
export function uniformLineEnding(text: string): LineEnding | undefined {
  let cr = text.indexOf("\r");
  let lf = text.indexOf("\n");
  if (cr === -1) {
    return lf === -1 ? undefined : "\n";
  }
  if (lf === -1) {
    return "\r";
  }
  while (cr !== -1 || lf !== -1) {
    if (cr === -1 || cr + 1 !== lf) {
      return;
    }
    cr = text.indexOf("\r", lf + 1);
    lf = text.indexOf("\n", lf + 1);
  }
  return "\r\n";
}
export function detectLineEnding(text: string): LineEnding {
  let crlf = 0;
  let cr = 0;
  let lf = 0;
  const endings = /\r\n?|\n/g;
  while (endings.test(text)) {
    const last = endings.lastIndex - 1;
    if (text[last] === "\r") {
      cr++;
    } else if (text[last - 1] === "\r") {
      crlf++;
    } else {
      lf++;
    }
  }
  if (crlf > 0 && crlf >= lf && crlf >= cr) {
    return "\r\n";
  }
  return cr > lf ? "\r" : "\n";
}
export function lazyLineEnding(text: string): () => LineEnding {
  // Detection scans the whole text, but only a match without a local line ending needs it.
  let ending: LineEnding | undefined;
  return () => {
    ending ??= detectLineEnding(text);
    return ending;
  };
}
export function convertLineEndings(text: string, ending: LineEnding): string {
  if ((ending === "\n" && !text.includes("\r")) || !/[\r\n]/.test(text)) {
    return text;
  }
  return text.replace(/\r\n|\r|\n/g, ending);
}
export function countLeadingBomCharacters(text: string): number {
  let count = 0;
  while (text[count] === "\uFEFF") {
    count++;
  }
  return count;
}
function hasUtf8Bom(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= UTF8_BOM.byteLength &&
    bytes[0] === UTF8_BOM[0] &&
    bytes[1] === UTF8_BOM[1] &&
    bytes[2] === UTF8_BOM[2]
  );
}
export function encodeUtf8(text: string): Uint8Array {
  return UTF8_ENCODER.encode(text);
}
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + UTF8_CHUNK_CODE_UNITS, text.length);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        end--;
      }
    }
    bytes += UTF8_ENCODER.encodeInto(text.slice(start, end), UTF8_SCRATCH).written;
    start = end;
  }
  return bytes;
}
export function decodeText(
  bytes: Uint8Array,
  path: string,
): { readonly text: string; readonly body: string; readonly hadBom: boolean } {
  const hadBom = hasUtf8Bom(bytes);
  const content = hadBom ? bytes.subarray(3) : bytes;
  let body: string;
  try {
    // Only the encoding BOM is removed; a second U+FEFF is ordinary content.
    body = UTF8_DECODER.decode(content);
  } catch (cause) {
    throw new Error(`Cannot edit non-UTF-8 file: ${path}`, { cause });
  }
  if (body.includes("\0")) {
    throw new Error(`Cannot edit file containing NUL bytes: ${path}`);
  }
  return { text: `${hadBom ? "\uFEFF" : ""}${body}`, body, hadBom };
}
export function truncateUtf8(
  value: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (value.length * 3 <= maxBytes) {
    return { text: value, truncated: false };
  }
  const size = Math.max(0, maxBytes);
  const buffer =
    size <= UTF8_SCRATCH.byteLength ? UTF8_SCRATCH.subarray(0, size) : new Uint8Array(size);
  const { read } = UTF8_ENCODER.encodeInto(value, buffer);
  return read === value.length
    ? { text: value, truncated: false }
    : { text: value.slice(0, read), truncated: true };
}

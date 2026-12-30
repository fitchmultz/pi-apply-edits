import { FUZZY_CONTENT_LINES, required, type Replacement } from "./contracts.ts";
import { prepareCorrectionLine } from "./indentation.ts";
import { trimStartSpacesAndTabs, type TextLine } from "./text.ts";

type CandidateLine = ReturnType<typeof prepareCorrectionLine>;

/** Index physical offsets once, then normalize only lines reached by a probe. */
export class CorrectionLines {
  private readonly starts: number[] = [0];
  private readonly prepared: (CandidateLine | undefined)[] = [];
  private readonly rows = new Map<string, Set<number>>();
  private readonly scanned = new Set<string>();
  private preparedCount = 0;
  private content: string;

  constructor(content: string) {
    this.content = content;
    let lf = content.indexOf("\n");
    let cr = content.indexOf("\r");
    while ((lf !== -1 || cr !== -1) && this.starts.length <= FUZZY_CONTENT_LINES) {
      if (cr !== -1 && (lf === -1 || cr < lf)) {
        if (cr + 1 !== lf) {
          this.starts.push(cr + 1);
        }
        cr = content.indexOf("\r", cr + 1);
      } else {
        this.starts.push(lf + 1);
        lf = content.indexOf("\n", lf + 1);
      }
    }
  }

  get overBudget(): boolean {
    return this.length > FUZZY_CONTENT_LINES;
  }

  get length(): number {
    return this.starts.length - Number(this.starts.at(-1) === this.content.length);
  }

  line(index: number): TextLine {
    const start = required(this.starts[index]);
    const end = this.starts[index + 1] ?? this.content.length;
    let ending: TextLine["ending"] = "";
    if (this.content[end - 1] === "\n") {
      ending = this.content[end - 2] === "\r" ? "\r\n" : "\n";
    } else if (this.content[end - 1] === "\r") {
      ending = "\r";
    }
    const bodyEnd = end - ending.length;
    return {
      start,
      end,
      bodyEnd,
      body: this.content.slice(start, bodyEnd),
      ending,
      number: index + 1,
    };
  }

  at(index: number): CandidateLine {
    const prior = this.prepared[index];
    if (prior !== undefined) {
      return prior;
    }
    const { body } = this.line(index);
    const candidate = prepareCorrectionLine(body);
    this.prepared[index] = candidate;
    this.preparedCount++;
    const key = trimStartSpacesAndTabs(candidate.normalized);
    const rows = this.rows.get(key);
    if (rows === undefined) {
      this.rows.set(key, new Set([index]));
    } else {
      rows.add(index);
    }
    return candidate;
  }

  /** Both correction passes require equal trimmed bodies, but still verify indentation. */
  candidates(
    probe: { readonly literal: string; readonly key: string; readonly offset: number },
    first: number,
    last: number,
  ): number[] {
    const { literal, key, offset } = probe;
    if (this.preparedCount < this.length && !this.scanned.has(literal) && !this.scanned.has("")) {
      this.scan(literal);
      this.scanned.add(literal);
    }
    const rows = this.rows.get(key);
    if (rows === undefined) {
      return [];
    }
    // An edit can move a row into an existing bucket out of order.
    return [...rows]
      .map((row) => row - offset)
      .filter((start) => start >= first && start <= last)
      .sort((a, b) => a - b);
  }

  /** A literal inside a probe can occur many times on one line; visit that line once. */
  private scan(literal: string): void {
    const length = this.length;
    for (let index = 0; index < length; index++) {
      if (literal !== "") {
        const hit = this.content.indexOf(literal, this.starts[index]);
        if (hit < 0) {
          break;
        }
        index = this.lineAt(hit, index);
      }
      this.at(index);
    }
  }

  private lineAt(position: number, from: number): number {
    let low = from;
    let high = this.starts.length;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if (required(this.starts[mid]) <= position) {
        low = mid;
      } else {
        high = mid;
      }
    }
    return low;
  }

  private isInline(edit: Replacement, delta: number): boolean {
    const line = this.line(edit.line - 1);
    // Emptying a line can join a bare CR and LF or remove the final unterminated row.
    return (
      edit.start >= line.start &&
      edit.end <= line.bodyEnd &&
      line.body.length + delta > 0 &&
      !/[\r\n]/.test(edit.text)
    );
  }

  /** Preserve unaffected rows for an inline edit; rebuild lazily for structural changes. */
  update(content: string, edits: readonly Replacement[]): CorrectionLines | undefined {
    const [edit] = edits;
    const delta = content.length - this.content.length;
    if (
      this.overBudget ||
      edits.length !== 1 ||
      edit === undefined ||
      !this.isInline(edit, delta)
    ) {
      return;
    }
    const row = edit.line - 1;
    if (delta !== 0) {
      for (let i = row + 1; i < this.starts.length; i++) {
        this.starts[i] = required(this.starts[i]) + delta;
      }
    }
    const previous = this.prepared[row];
    if (previous !== undefined) {
      this.rows.get(trimStartSpacesAndTabs(previous.normalized))?.delete(row);
      this.preparedCount--;
    }
    this.prepared[row] = undefined;
    this.content = content;
    // A changed row may newly contain a literal whose scan already completed.
    this.at(row);
    return this;
  }
}

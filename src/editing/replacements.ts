import { MAX_EDIT_EXPANSION_CHARS, type Replacement } from "./contracts.ts";

export function hasOverlaps(replacements: readonly Replacement[]): boolean {
  const ordered = replacements.toSorted((left, right) => left.matchStart - right.matchStart);
  return ordered.some(
    (item, index) => index > 0 && item.matchStart < (ordered[index - 1]?.matchEnd ?? 0),
  );
}
/** Selects matches left to right, skipping any that overlap an earlier selection, like `replaceAll`. */
export function nonOverlapping(replacements: readonly Replacement[]): Replacement[] {
  const ordered = replacements.toSorted((left, right) => left.matchStart - right.matchStart);
  const selected: Replacement[] = [];
  let end = 0;
  for (const item of ordered) {
    if (item.matchStart >= end) {
      selected.push(item);
      end = item.matchEnd;
    }
  }
  return selected;
}
export class EditExpansionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EditExpansionError";
  }
}

export function throwExpansionError(): never {
  throw new EditExpansionError(
    `Ordered edits would expand the result by more than ${MAX_EDIT_EXPANSION_CHARS.toLocaleString()} characters. Use write_files or smaller edits. No changes were written.`,
  );
}
export function applyReplacements(
  content: string,
  replacements: readonly Replacement[],
  maxResultLength: number,
): string {
  const ordered = replacements.toSorted((left, right) => {
    const start = left.start - right.start;
    return start === 0 ? left.end - right.end : start;
  });
  let projectedLength = content.length;
  let cursor = 0;
  for (const { start, end, text } of ordered) {
    if (!(cursor <= start && start <= end && end <= content.length)) {
      throw new Error("Invalid replacement range. No changes were written.");
    }
    projectedLength += text.length - (end - start);
    cursor = end;
  }
  if (projectedLength > maxResultLength) {
    throwExpansionError();
  }
  const parts: string[] = [];
  cursor = 0;
  for (const replacement of ordered) {
    parts.push(content.slice(cursor, replacement.start), replacement.text);
    cursor = replacement.end;
  }
  parts.push(content.slice(cursor));
  return parts.join("");
}

import type { Rule } from "eslint";

const directivePattern = /^\s*oxlint-disable-next-line\s+([\w/-]+)\s+-- (QX-\d+):\s+\S.*$/su;
const lintDirectivePrefix = /^(?:oxlint(?:-|\s)|eslint(?:-|\s))/u;

export interface CommentDirectiveEntry {
  readonly lineOffset: number;
  readonly text: string;
}

export function lintDirective(
  text: string,
): { readonly rule: string; readonly id: string } | undefined {
  const match = directivePattern.exec(text.trim());
  const rule = match?.[1];
  const id = match?.[2];
  return rule === undefined || id === undefined ? undefined : { rule, id };
}

export function normalizedCommentLines(comment: {
  readonly type: string;
  readonly value: string;
}): readonly string[] {
  return comment.value.split(/\r?\n/u).map((rawLine) => {
    const trimmed = rawLine.trim();
    return comment.type === "Block" ? trimmed.replace(/^\*\s*/u, "") : trimmed;
  });
}

export function commentDirectiveEntries(comment: {
  readonly type: string;
  readonly value: string;
}): readonly CommentDirectiveEntry[] {
  const lines = normalizedCommentLines(comment);
  const entries: CommentDirectiveEntry[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || !lintDirectivePrefix.test(line)) {
      continue;
    }
    if (comment.type !== "Block") {
      entries.push({ lineOffset: index, text: line });
      continue;
    }
    const startIndex = index;
    const parts = [line];
    while (index + 1 < lines.length) {
      const next = lines[index + 1];
      if (next === undefined || lintDirectivePrefix.test(next)) {
        break;
      }
      if (next.length > 0) {
        parts.push(next);
      }
      index += 1;
    }
    entries.push({ lineOffset: startIndex, text: parts.join("\n") });
  }
  return entries;
}

function isConditionalDirectiveText(text: string): boolean {
  const directive = lintDirective(text);
  return directive?.rule === "node-test/no-conditional-assertions" && directive.id === "QX-003";
}

export function hasConditionalDirective(
  source: Readonly<Rule.RuleContext["sourceCode"]>,
  line: number,
): boolean {
  return source.getAllComments().some((comment) => {
    if (comment.loc?.end.line !== line - 1) {
      return false;
    }
    return commentDirectiveEntries(comment).some((entry) => isConditionalDirectiveText(entry.text));
  });
}

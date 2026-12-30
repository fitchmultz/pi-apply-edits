import type { Rule } from "eslint";

const directivePattern = /^\s*oxlint-disable-next-line\s+([\w/-]+)\s+-- (QX-\d+): \s*\S.*$/su;

export function lintDirective(
  text: string,
): { readonly rule: string; readonly id: string } | undefined {
  const match = directivePattern.exec(text.trim());
  const rule = match?.[1];
  const id = match?.[2];
  return rule === undefined || id === undefined ? undefined : { rule, id };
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
    if (comment.type !== "Block") {
      return isConditionalDirectiveText(comment.value);
    }
    const lines = comment.value
      .split(/\r?\n/u)
      .map((rawLine) => rawLine.trim().replace(/^\*\s*/u, ""));
    return isConditionalDirectiveText(lines.join("\n")) || lines.some(isConditionalDirectiveText);
  });
}

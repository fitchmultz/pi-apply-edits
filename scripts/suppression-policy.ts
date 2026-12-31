import { parseSync } from "oxc-parser";
import { isNegativeTypeTest, normalizedCommentLines } from "./lint-directives.ts";

export interface PolicyFinding {
  readonly path: string;
  readonly line: number;
  readonly message: string;
}

/** Inspect parser comments so directive examples in fixture strings are not flagged. */
export function checkSuppressions(path: string, source: string): readonly PolicyFinding[] {
  const parsed = parseSync(path, source);
  const findings: PolicyFinding[] = parsed.errors.map((error) => ({
    path,
    line: 1,
    message: `Cannot audit invalid source: ${error.message}`,
  }));
  for (const comment of parsed.comments) {
    const startLine = source.slice(0, comment.start).split(/\r\n?|[\n\u2028\u2029]/u).length;
    for (const [index, { text, leadingBom }] of normalizedCommentLines(comment.value).entries()) {
      const message = suppressionError(path, text, leadingBom);
      if (message !== undefined) {
        findings.push({ path, line: startLine + index, message });
      }
    }
  }
  return findings;
}

function suppressionError(path: string, text: string, leadingBom: boolean): string | undefined {
  const lint = /^(eslint|oxlint)-disable/iu.exec(text)?.[1];
  if (lint !== undefined) {
    return `${lint.toLowerCase()} disable directives are forbidden in maintained source`;
  }
  if (/^@ts-(?:ignore|nocheck)/iu.test(text)) {
    return "Compiler suppression is forbidden in maintained source";
  }
  if (/^@ts-expect-error/iu.test(text)) {
    if (leadingBom) {
      return "Compiler suppressions preceded by U+FEFF are forbidden";
    }
    const description = /^@ts-expect-error(?:\s+|:\s*)(.+)$/u.exec(text)?.[1]?.trim();
    if (!isNegativeTypeTest(path) || description === undefined || description.length < 10) {
      return "Expected compiler errors require a dedicated type test and a description of at least 10 characters";
    }
  }
  return undefined;
}

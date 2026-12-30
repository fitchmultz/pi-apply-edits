export function isNegativeTypeTest(path: string): boolean {
  return /\.(?:test|spec)-d\.(?:tsx?|[cm]ts)$/u.test(path);
}

export function normalizedCommentLines(comment: string): readonly string[] {
  return comment
    .split(/\r\n?|[\n\u2028\u2029]/u)
    .map((line) => line.replace(/^[\s*/]+/u, "").trimEnd());
}

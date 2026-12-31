export function isNegativeTypeTest(path: string): boolean {
  return /\.(?:test|spec)-d\.(?:tsx?|[cm]ts)$/u.test(path);
}

export function normalizedCommentLines(
  comment: string,
): readonly { readonly text: string; readonly leadingBom: boolean }[] {
  return comment.split(/\r\n?|[\n\u2028\u2029]/u).map((line) => {
    const prefix = /^[\s*/]+/u.exec(line)?.[0] ?? "";
    return { text: line.slice(prefix.length).trimEnd(), leadingBom: prefix.includes("\ufeff") };
  });
}

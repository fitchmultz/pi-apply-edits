import { isWindowsPathStyle, windowsRootLength } from "../patch/parser.ts";

export function hasExactLeadingDoubleSlash(path: string): boolean {
  return path.startsWith("//") && !path.startsWith("///");
}

export function pathRootLength(path: string, windows: boolean): number {
  if (windows) {
    return windowsRootLength(path);
  }
  if (hasExactLeadingDoubleSlash(path)) {
    return 2;
  }
  return path.startsWith("/") ? 1 : 0;
}

export function stripTrailingSeparators(path: string, windows: boolean): string {
  const minLength = pathRootLength(path, windows);
  let end = path.length;
  while (end > minLength) {
    const char = path[end - 1];
    if (char !== "/" && (!windows || char !== "\\")) {
      break;
    }
    end--;
  }
  return end === path.length ? path : path.slice(0, end);
}

export function normalizeRoot(root: string, windows: boolean): string {
  if (root.length === 0) {
    return ".";
  }
  if (windows && !/[\\/]$/.test(root)) {
    return root.startsWith("//") ? `${root}/` : `${root}\\`;
  }
  return root;
}

export function normalizePosixComparablePath(path: string): string {
  const preserveDouble = hasExactLeadingDoubleSlash(path);
  const collapsed = preserveDouble
    ? `//${path.slice(2).replace(/\/+/gu, "/")}`
    : path.replace(/\/+/gu, "/");
  let minLength = 0;
  if (preserveDouble) {
    minLength = 2;
  } else if (collapsed.startsWith("/")) {
    minLength = 1;
  }
  let end = collapsed.length;
  while (end > minLength && collapsed[end - 1] === "/") {
    end--;
  }
  return end === collapsed.length ? collapsed : collapsed.slice(0, end);
}

export function normalizeWindowsComparablePath(path: string): string {
  const unified = path.replaceAll("\\", "/");
  const collapsed = unified.startsWith("//")
    ? `//${unified.slice(2).replace(/\/+/gu, "/")}`
    : unified.replace(/\/+/gu, "/");
  const stripped = stripTrailingSeparators(collapsed, true);
  const rootLength = windowsRootLength(stripped);
  if (rootLength > 0 && stripped.length === rootLength && !stripped.endsWith("/")) {
    return `${stripped}/`;
  }
  return stripped;
}

export function normalizeEnvComparisonKey(
  path: string,
  windows = isWindowsPathStyle(path),
): string {
  if (!windows) {
    return normalizePosixComparablePath(path);
  }
  const unified = path.replace(/\//gu, "\\");
  const isUnc = unified.startsWith("\\\\");
  const body = isUnc
    ? `\\\\${unified.slice(2).replace(/\\+/gu, "\\")}`
    : unified.replace(/\\+/gu, "\\");
  const stripped = stripTrailingSeparators(body, true);
  const rootLength = windowsRootLength(stripped);
  const normalized =
    rootLength > 0 && stripped.length === rootLength ? normalizeRoot(stripped, true) : stripped;
  return normalized.toLowerCase().normalize("NFC");
}

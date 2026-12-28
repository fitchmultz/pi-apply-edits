import { inspectEntryInfo } from "./fs-io.ts";
import { displayRelativePath, isWindowsPathStyle, windowsRootLength } from "../patch/parser.ts";
import type { EnvContext, EnvExecutionEnv, EnvFileInfo } from "./types.ts";

export function isWindowsEnv(
  env: Pick<EnvExecutionEnv, "cwd" | "os">,
  paths: readonly string[],
): boolean {
  return env.os !== undefined
    ? env.os === "win32"
    : isWindowsPathStyle(env.cwd) || paths.some(isWindowsPathStyle);
}

function pathRootLength(path: string, windows: boolean): number {
  if (windows) {
    return windowsRootLength(path);
  }
  return path.startsWith("/") ? 1 : 0;
}

function stripTrailingSeparators(path: string, windows: boolean): string {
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

function normalizeRoot(root: string, windows: boolean): string {
  if (root.length === 0) {
    return ".";
  }
  if (windows && !/[\\/]$/.test(root)) {
    return root.startsWith("//") ? `${root}/` : `${root}\\`;
  }
  return root;
}

export function envParentDir(path: string, windows = isWindowsPathStyle(path)): string {
  const rootLength = pathRootLength(path, windows);
  const trimmed = stripTrailingSeparators(path, windows);
  if (trimmed.length <= rootLength) {
    return normalizeRoot(trimmed, windows);
  }
  for (let index = trimmed.length - 1; index >= rootLength; index--) {
    const char = trimmed[index];
    if (char === "/" || (windows && char === "\\")) {
      return stripTrailingSeparators(trimmed.slice(0, index), windows);
    }
  }
  return rootLength > 0 ? normalizeRoot(trimmed.slice(0, rootLength), windows) : ".";
}

export function envBaseName(path: string, windows = isWindowsPathStyle(path)): string {
  const rootLength = pathRootLength(path, windows);
  const trimmed = stripTrailingSeparators(path, windows);
  if (trimmed.length <= rootLength) {
    return "";
  }
  for (let index = trimmed.length - 1; index >= rootLength; index--) {
    const char = trimmed[index];
    if (char === "/" || (windows && char === "\\")) {
      return trimmed.slice(index + 1);
    }
  }
  return trimmed.slice(rootLength);
}

export function envDisplayPath(
  path: string,
  cwd: string,
  windows = isWindowsPathStyle(cwd),
): string {
  const normalizedPath = stripTrailingSeparators(path, windows);
  const normalizedCwd = stripTrailingSeparators(cwd, windows);
  const samePath = windows
    ? normalizedPath.replaceAll("\\", "/").toLowerCase() ===
      normalizedCwd.replaceAll("\\", "/").toLowerCase()
    : normalizedPath === normalizedCwd;
  if (samePath && normalizedCwd.length > 0) {
    return ".";
  }
  return displayRelativePath(path, cwd, windows);
}

function normalizeEnvComparisonKey(path: string, windows = isWindowsPathStyle(path)): string {
  if (!windows) {
    const collapsed = path.replace(/\/+/gu, "/");
    return stripTrailingSeparators(collapsed, false);
  }
  const unified = path.replace(/\//gu, "\\");
  const isUnc = unified.startsWith("\\\\");
  const body = isUnc
    ? `\\\\${unified.slice(2).replace(/\\+/gu, "\\")}`
    : unified.replace(/\\+/gu, "\\");
  return stripTrailingSeparators(body, true).toLowerCase();
}

export function isEnvAncestorKey(
  ancestorKey: string,
  candidateKey: string,
  windows: boolean,
): boolean {
  const sep = windows ? "\\" : "/";
  const prefix = ancestorKey.endsWith(sep) ? ancestorKey : `${ancestorKey}${sep}`;
  return candidateKey !== ancestorKey && candidateKey.startsWith(prefix);
}

export async function resolveEnvAbsolutePath(
  env: EnvExecutionEnv,
  rawPath: string,
  context: EnvContext,
): Promise<string> {
  const result = await env.absolutePath(rawPath, context);
  if (!result.ok) {
    throw result.error;
  }
  return result.value;
}

export async function joinEnvPath(
  env: EnvExecutionEnv,
  parts: readonly string[],
  context: EnvContext,
): Promise<string> {
  const result = await env.joinPath([...parts], context);
  if (!result.ok) {
    throw result.error;
  }
  return result.value;
}

/** Probe only existing names. Cache within a resolution pass, never beyond a remount. */
async function foldsCase(
  env: EnvExecutionEnv,
  directory: string,
  context: EnvContext,
  cache: Map<string, boolean>,
  knownChild: string | undefined,
): Promise<boolean> {
  const cached = cache.get(directory);
  if (cached !== undefined) {
    return cached;
  }
  // Existing canonical targets are themselves probes. Node's listDir stats every child.
  const children = knownChild === undefined ? await env.listDir?.(directory, context) : undefined;
  const child =
    children?.ok === true
      ? children.value.find((item) => item.kind !== "symlink" && /[A-Za-z]/u.test(item.name))
      : undefined;
  const candidate = knownChild ?? child?.name;
  const name = candidate ?? envBaseName(directory, false);
  const flipped = name.replace(/[A-Za-z]/u, (letter) =>
    letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase(),
  );
  const parent = candidate === undefined ? envParentDir(directory, false) : directory;
  let insensitive = false;
  if (flipped !== name) {
    const probe = await joinEnvPath(env, [parent, flipped], context);
    const resolved = await env.canonicalPath(probe, context);
    if (resolved.ok) {
      const existing =
        candidate === undefined ? directory : await joinEnvPath(env, [parent, name], context);
      insensitive = resolved.value === existing;
    }
    cache.set(directory, insensitive);
  }
  return insensitive;
}

export interface EnvTarget {
  readonly inputPath: string;
  readonly canonicalTarget: string;
  readonly targetKey: string;
  readonly needsCreateLock: boolean;
  readonly windows: boolean;
}

async function canonicalExistingPath(
  env: EnvExecutionEnv,
  current: string,
  info: EnvFileInfo,
  parent: boolean,
  context: EnvContext,
): Promise<string> {
  const resolved = await env.canonicalPath(current, context);
  if (!resolved.ok && resolved.error.code !== "not_supported") {
    if (resolved.error.code === "not_found" && info.kind === "symlink") {
      throw new Error(`Cannot mutate dangling symbolic link: ${current}`);
    }
    throw resolved.error;
  }
  const canonical = resolved.ok ? resolved.value : current;
  if (parent) {
    const target =
      info.kind === "symlink" ? await inspectEntryInfo(env, canonical, current, context) : info;
    if (target?.kind !== "directory") {
      throw new Error(`Parent path is not a directory: ${current}`);
    }
  }
  return canonical;
}

/** Walk to the deepest existing directory and append missing names without probing by creation. */
export async function resolveCanonicalEnvPath(
  env: EnvExecutionEnv,
  inputPath: string,
  context: EnvContext,
  cache: Map<string, boolean>,
  {
    entry,
    windows = isWindowsEnv(env, [inputPath]),
  }: {
    readonly entry?: boolean;
    readonly windows?: boolean;
  } = {},
): Promise<EnvTarget> {
  const names: string[] = [];
  let current = inputPath;
  let info = await inspectEntryInfo(env, current, current, context);
  const needsCreateLock = info === undefined;
  if (entry === true && info?.kind === "symlink") {
    info = undefined;
  }
  while (info === undefined) {
    const parent = envParentDir(current, windows);
    if (parent === current) {
      throw new Error(`No existing parent directory: ${inputPath}`);
    }
    names.unshift(envBaseName(current, windows));
    current = parent;
    info = await inspectEntryInfo(env, current, current, context);
  }
  const canonical = await canonicalExistingPath(env, current, info, names.length > 0, context);
  const canonicalTarget =
    names.length === 0 ? canonical : await joinEnvPath(env, [canonical, ...names], context);
  const directory = names.length === 0 ? envParentDir(canonical, windows) : canonical;
  const existingName = names.length === 0 ? envBaseName(canonical, windows) : undefined;
  const insensitive = windows || (await foldsCase(env, directory, context, cache, existingName));
  const key = normalizeEnvComparisonKey(canonicalTarget, windows);
  return {
    inputPath,
    canonicalTarget,
    targetKey: insensitive ? key.normalize("NFC").toLowerCase() : key,
    windows,
    needsCreateLock,
  };
}

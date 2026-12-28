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
  return stripTrailingSeparators(body, true).toLowerCase().normalize("NFC");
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

interface FoldProbeState {
  readonly authoritative: Map<string, Promise<boolean>>;
  readonly fallback: Map<string, Promise<boolean>>;
  readonly fallbackSettled: Set<string>;
  readonly authoritativeSettled: Set<string>;
}

const foldProbeStates = new WeakMap<Map<string, boolean>, FoldProbeState>();

function foldStateFor(cache: Map<string, boolean>): FoldProbeState {
  let state = foldProbeStates.get(cache);
  if (state === undefined) {
    state = {
      authoritative: new Map(),
      fallback: new Map(),
      fallbackSettled: new Set(),
      authoritativeSettled: new Set(),
    };
    foldProbeStates.set(cache, state);
  }
  return state;
}

function flipFirstAsciiLetter(name: string): string | undefined {
  const flipped = name.replace(/[A-Za-z]/u, (letter) =>
    letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase(),
  );
  return flipped === name ? undefined : flipped;
}

async function probeCaseFold(
  env: EnvExecutionEnv,
  context: EnvContext,
  parent: string,
  flippedName: string,
  existingPath: string,
): Promise<boolean> {
  const probe = await joinEnvPath(env, [parent, flippedName], context);
  const probeInfo = await env.fileInfo(probe, context);
  if (!probeInfo.ok || probeInfo.value.kind === "symlink") {
    return false;
  }
  const existingInfo = await env.fileInfo(existingPath, context);
  if (!existingInfo.ok || existingInfo.value.kind !== probeInfo.value.kind) {
    return false;
  }
  const resolved = await env.canonicalPath(probe, context);
  return resolved.ok && resolved.value === existingPath;
}

async function probeChildCase(
  env: EnvExecutionEnv,
  directory: string,
  context: EnvContext,
  name: string,
  flipped: string,
): Promise<boolean> {
  const existing = await joinEnvPath(env, [directory, name], context);
  return probeCaseFold(env, context, directory, flipped, existing);
}

async function resolveAuthoritativeFold(
  directory: string,
  cache: Map<string, boolean>,
  state: FoldProbeState,
  probe: () => Promise<boolean>,
): Promise<boolean> {
  const pending = state.authoritative.get(directory);
  if (pending !== undefined) {
    return pending;
  }
  const running = (async (): Promise<boolean> => {
    const insensitive = await probe();
    state.authoritativeSettled.add(directory);
    state.fallbackSettled.delete(directory);
    cache.set(directory, insensitive);
    return insensitive;
  })();
  state.authoritative.set(directory, running);
  try {
    return await running;
  } finally {
    state.authoritative.delete(directory);
  }
}

async function resolveFallbackFold(
  directory: string,
  cache: Map<string, boolean>,
  state: FoldProbeState,
  probe: () => Promise<boolean>,
): Promise<boolean> {
  const pending = state.fallback.get(directory);
  if (pending !== undefined) {
    return pending;
  }
  const running = (async (): Promise<boolean> => {
    const insensitive = await probe();
    if (!state.authoritativeSettled.has(directory)) {
      state.fallbackSettled.add(directory);
      cache.set(directory, insensitive);
    }
    return insensitive;
  })();
  state.fallback.set(directory, running);
  try {
    return await running;
  } finally {
    state.fallback.delete(directory);
  }
}

async function listChildFold(
  env: EnvExecutionEnv,
  directory: string,
  context: EnvContext,
): Promise<boolean | undefined> {
  const children = await env.listDir?.(directory, context);
  if (children?.ok !== true) {
    return;
  }
  const child = children.value.find(
    (item) => item.kind !== "symlink" && /[A-Za-z]/u.test(item.name),
  );
  if (child === undefined) {
    return;
  }
  const flipped = flipFirstAsciiLetter(child.name);
  if (flipped === undefined) {
    return;
  }
  return probeChildCase(env, directory, context, child.name, flipped);
}

/** Probe only existing names. Cache within a resolution pass, never beyond a remount. */
async function foldsCase(
  env: EnvExecutionEnv,
  directory: string,
  context: EnvContext,
  cache: Map<string, boolean>,
  knownChild: string | undefined,
): Promise<boolean> {
  const state = foldStateFor(cache);
  const knownFlipped = knownChild === undefined ? undefined : flipFirstAsciiLetter(knownChild);
  if (knownChild !== undefined && knownFlipped !== undefined) {
    if (!state.fallbackSettled.has(directory)) {
      const cached = cache.get(directory);
      if (cached !== undefined) {
        return cached;
      }
    }
    return resolveAuthoritativeFold(directory, cache, state, () =>
      probeChildCase(env, directory, context, knownChild, knownFlipped),
    );
  }
  const cached = cache.get(directory);
  if (cached !== undefined) {
    return cached;
  }
  return resolveFallbackFold(directory, cache, state, async () => {
    // The directory may be a mount point with different rules from its parent.
    const childFold = await listChildFold(env, directory, context);
    if (childFold !== undefined) {
      return childFold;
    }
    let ancestor = directory;
    for (;;) {
      const flipped = flipFirstAsciiLetter(envBaseName(ancestor, false));
      const parent = envParentDir(ancestor, false);
      if (flipped !== undefined) {
        return probeCaseFold(env, context, parent, flipped, ancestor);
      }
      if (parent === ancestor) {
        return false;
      }
      ancestor = parent;
    }
  });
}

function foldName(name: string): string {
  return Array.from(name.normalize("NFC"))
    .map((character) => {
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
  const key = normalizeEnvComparisonKey(canonicalTarget, windows);
  const insensitive = !windows && (await foldsCase(env, directory, context, cache, existingName));
  return {
    inputPath,
    canonicalTarget,
    targetKey: insensitive ? foldName(key) : key,
    windows,
    needsCreateLock,
  };
}

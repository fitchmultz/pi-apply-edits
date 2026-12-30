import { inspectEntryInfo } from "./fs-io.ts";
import { foldName } from "../editing/text.ts";
import { displayRelativePath, isWindowsPathStyle, windowsRootLength } from "../patch/parser.ts";
import {
  throwIfEnvAborted,
  type EnvContext,
  type EnvExecutionEnv,
  type EnvFileInfo,
} from "./types.ts";

export function isWindowsEnv(
  env: { readonly cwd: string; readonly os?: string | undefined },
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

function normalizeWindowsComparablePath(path: string): string {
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

export function envDisplayPath(
  path: string,
  cwd: string,
  windows = isWindowsPathStyle(cwd),
): string {
  const normalizedPath = windows
    ? normalizeWindowsComparablePath(path)
    : stripTrailingSeparators(path, false);
  const normalizedCwd = windows
    ? normalizeWindowsComparablePath(cwd)
    : stripTrailingSeparators(cwd, false);
  const samePath = windows
    ? normalizedPath.toLowerCase() === normalizedCwd.toLowerCase()
    : normalizedPath === normalizedCwd;
  if (samePath && normalizedCwd.length > 0) {
    return ".";
  }
  return displayRelativePath(path, cwd, windows);
}

export function normalizeEnvComparisonKey(
  path: string,
  windows = isWindowsPathStyle(path),
): string {
  if (!windows) {
    const collapsed = path.replace(/\/+/gu, "/");
    return stripTrailingSeparators(collapsed, false);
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

export function assertEnvFileAddress(path: string, windows: boolean): void {
  const trailingSep = path.endsWith("/") || (windows && path.endsWith("\\"));
  const bareDrive = windows && /^[A-Za-z]:$/u.test(path);
  const base = trailingSep || bareDrive ? "" : envBaseName(path, windows);
  if (trailingSep || bareDrive || base === "" || base === "." || base === "..") {
    throw new Error(
      `Target is a directory path, not a regular file: ${path}. No changes were written.`,
    );
  }
}

function decodeRawFileUrlPath(rawPath: string, windows: boolean): string | undefined {
  if (!/^file:\/\//iu.test(rawPath)) {
    return undefined;
  }
  const queryOrHash = rawPath.search(/[?#]/u);
  const body = (queryOrHash === -1 ? rawPath : rawPath.slice(0, queryOrHash)).slice(7);
  const slash = body.indexOf("/");
  if (slash === -1) {
    return undefined;
  }
  const host = body.slice(0, slash);
  const rawRest = body.slice(slash);
  let decodedSegments: string[];
  try {
    decodedSegments = rawRest.split("/").map((segment) => decodeURIComponent(segment));
  } catch {
    return undefined;
  }
  const decodedRest = decodedSegments.join("/");
  if (host.length === 0 || host.toLowerCase() === "localhost") {
    if (windows && /^\/[A-Za-z]:(?:\/|$)/u.test(decodedRest)) {
      return decodedRest.slice(1).replaceAll("/", "\\");
    }
    return windows ? decodedRest.replaceAll("/", "\\") : decodedRest;
  }
  return windows ? `\\\\${host}${decodedRest.replaceAll("/", "\\")}` : undefined;
}

function splitPathParts(
  path: string,
  windows: boolean,
): { readonly root: string; readonly segments: string[] } {
  const rootLength = pathRootLength(path, windows);
  const root = rootLength > 0 ? normalizeRoot(path.slice(0, rootLength), windows) : "";
  const rest = path.slice(rootLength);
  const segments = rest.split(windows ? /[\\/]+/u : /\/+/u).filter((segment) => segment.length > 0);
  return { root, segments };
}

function normalizeLexicalStack(segments: readonly string[]): string[] {
  const stack: string[] = [];
  for (const segment of segments) {
    if (segment === ".") {
      continue;
    }
    if (segment === "..") {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack;
}

function joinLexicalPrefix(root: string, stack: readonly string[], windows: boolean): string {
  const sep = windows ? "\\" : "/";
  const body = stack.join(sep);
  if (root.length === 0) {
    return body;
  }
  return root.endsWith("/") || (windows && root.endsWith("\\"))
    ? `${root}${body}`
    : `${root}${sep}${body}`;
}

/**
 * Extract every intermediate path prefix immediately preceding a `..` segment from a raw
 * path (resolved lexically against `cwd` or `~`) before `env.absolutePath` collapses it.
 */
export async function extractEnvTraversalPrefixes(
  env: EnvExecutionEnv,
  rawPath: string,
  cwd: string,
  windows: boolean,
  context: EnvContext,
): Promise<string[]> {
  let effectivePath = rawPath;
  let pathWindows = windows;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(rawPath)) {
    const decoded = decodeRawFileUrlPath(rawPath, windows);
    if (decoded === undefined) {
      return [];
    }
    effectivePath = decoded;
    pathWindows = windows || isWindowsPathStyle(decoded);
  }
  const rawParts = splitPathParts(effectivePath, pathWindows);
  if (!rawParts.segments.includes("..")) {
    return [];
  }
  let root: string;
  let stack: string[];
  let segments: readonly string[];
  if (rawParts.root.length > 0) {
    root = rawParts.root;
    stack = [];
    segments = rawParts.segments;
  } else if (effectivePath.startsWith("~/") || (pathWindows && effectivePath.startsWith("~\\"))) {
    const home = await env.absolutePath("~", context);
    if (!home.ok) {
      return [];
    }
    const homeParts = splitPathParts(home.value, pathWindows);
    root = homeParts.root;
    stack = normalizeLexicalStack(homeParts.segments);
    segments = rawParts.segments.slice(1);
  } else {
    const cwdParts = splitPathParts(cwd, pathWindows);
    root = cwdParts.root;
    stack = normalizeLexicalStack(cwdParts.segments);
    segments = rawParts.segments;
  }
  const collected: { readonly depth: number; readonly path: string }[] = [];
  const seen = new Set<string>();
  for (const segment of segments) {
    if (segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (stack.length > 0) {
        const prefix = joinLexicalPrefix(root, stack, pathWindows);
        if (!seen.has(prefix)) {
          seen.add(prefix);
          collected.push({ depth: stack.length, path: prefix });
        }
        stack.pop();
      }
      continue;
    }
    stack.push(segment);
  }
  collected.sort((left, right) => left.depth - right.depth);
  return collected.map((entry) => entry.path);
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
): Promise<boolean | undefined> {
  throwIfEnvAborted(context.abortSignal);
  const probe = await joinEnvPath(env, [parent, flippedName], context);
  const probeInfo = await env.fileInfo(probe, context);
  if (!probeInfo.ok) {
    if (probeInfo.error.code === "aborted") {
      throw probeInfo.error;
    }
    return probeInfo.error.code === "not_found" ? false : undefined;
  }
  if (probeInfo.value.kind === "symlink") {
    return false;
  }
  const existingInfo = await env.fileInfo(existingPath, context);
  if (!existingInfo.ok) {
    if (existingInfo.error.code === "aborted") {
      throw existingInfo.error;
    }
    return existingInfo.error.code === "not_found" ? false : undefined;
  }
  if (existingInfo.value.kind !== probeInfo.value.kind) {
    return false;
  }
  const resolved = await env.canonicalPath(probe, context);
  if (!resolved.ok) {
    if (resolved.error.code === "aborted") {
      throw resolved.error;
    }
    return resolved.error.code === "not_found" || resolved.error.code === "not_supported"
      ? false
      : undefined;
  }
  return resolved.value === existingPath;
}

async function probeChildCase(
  env: EnvExecutionEnv,
  directory: string,
  context: EnvContext,
  name: string,
  flipped: string,
): Promise<boolean | undefined> {
  const existing = await joinEnvPath(env, [directory, name], context);
  return probeCaseFold(env, context, directory, flipped, existing);
}

async function resolveAuthoritativeFold(
  directory: string,
  cache: Map<string, boolean>,
  state: FoldProbeState,
  probe: () => Promise<boolean | undefined>,
): Promise<boolean> {
  const pending = state.authoritative.get(directory);
  if (pending !== undefined) {
    return pending;
  }
  const running = (async (): Promise<boolean> => {
    const insensitive = await probe();
    if (insensitive !== undefined) {
      state.authoritativeSettled.add(directory);
      state.fallbackSettled.delete(directory);
      cache.set(directory, insensitive);
    }
    return insensitive ?? false;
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
  probe: () => Promise<boolean | undefined>,
): Promise<boolean> {
  const pending = state.fallback.get(directory);
  if (pending !== undefined) {
    return pending;
  }
  const running = (async (): Promise<boolean> => {
    const insensitive = await probe();
    if (insensitive !== undefined && !state.authoritativeSettled.has(directory)) {
      state.fallbackSettled.add(directory);
      cache.set(directory, insensitive);
    }
    return insensitive ?? false;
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
): Promise<{ readonly found: boolean; readonly result: boolean | undefined }> {
  const children = await env.listDir?.(directory, context);
  if (children === undefined) {
    return { found: false, result: undefined };
  }
  if (!children.ok) {
    if (children.error.code === "aborted") {
      throw children.error;
    }
    return { found: false, result: undefined };
  }
  const child = children.value.find(
    (item) => item.kind !== "symlink" && /[A-Za-z]/u.test(item.name),
  );
  if (child === undefined) {
    return { found: false, result: undefined };
  }
  const flipped = flipFirstAsciiLetter(child.name);
  if (flipped === undefined) {
    return { found: false, result: undefined };
  }
  return {
    found: true,
    result: await probeChildCase(env, directory, context, child.name, flipped),
  };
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
  const pendingAuthoritative = state.authoritative.get(directory);
  if (pendingAuthoritative !== undefined) {
    return pendingAuthoritative;
  }
  const cached = cache.get(directory);
  if (cached !== undefined) {
    return cached;
  }
  return resolveFallbackFold(directory, cache, state, async () => {
    // The directory may be a mount point with different rules from its parent.
    const childFold = await listChildFold(env, directory, context);
    if (childFold.found) {
      return childFold.result;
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

export interface EnvTarget {
  readonly inputPath: string;
  readonly canonicalTarget: string;
  readonly targetKey: string;
  readonly existingAncestor: string;
  readonly missingSegments: readonly string[];
  readonly caseInsensitive: boolean;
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
    if (!resolved.ok && info.kind === "symlink") {
      throw new Error(
        `Cannot resolve symbolic link parent path because canonicalPath is not supported: ${current}`,
      );
    }
    const target =
      info.kind === "symlink" ? await inspectEntryInfo(env, canonical, current, context) : info;
    if (target?.kind !== "directory") {
      throw new Error(`Parent path is not a directory: ${current}`);
    }
  }
  return canonical;
}

interface TargetKeyParams {
  readonly canonical: string;
  readonly canonicalTarget: string;
  readonly directory: string;
  readonly existingName: string | undefined;
  readonly kind: EnvFileInfo["kind"];
  readonly names: readonly string[];
  readonly windows: boolean;
  readonly insensitive: boolean;
}

function buildTargetKey(params: TargetKeyParams): string {
  const { canonical, canonicalTarget, directory, existingName, kind, names, windows, insensitive } =
    params;
  if (windows) {
    return normalizeEnvComparisonKey(canonicalTarget, true);
  }
  if (names.length === 0) {
    if (insensitive && kind === "file" && existingName !== undefined && existingName.length > 0) {
      const parentKey = normalizeEnvComparisonKey(directory, false);
      const folded = foldName(existingName);
      return parentKey === "/" ? `/${folded}` : `${parentKey}/${folded}`;
    }
    return normalizeEnvComparisonKey(canonical, false);
  }
  const baseKey = normalizeEnvComparisonKey(canonical, false);
  const suffix = names.map((name) => (insensitive ? foldName(name) : name)).join("/");
  return baseKey === "/" ? `/${suffix}` : `${baseKey}/${suffix}`;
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
  const insensitive = !windows && (await foldsCase(env, directory, context, cache, existingName));
  return {
    inputPath,
    canonicalTarget,
    targetKey: buildTargetKey({
      canonical,
      canonicalTarget,
      directory,
      existingName,
      kind: info.kind,
      names,
      windows,
      insensitive,
    }),
    existingAncestor: canonical,
    missingSegments: needsCreateLock ? names : [],
    caseInsensitive: windows || insensitive,
    windows,
    needsCreateLock,
  };
}

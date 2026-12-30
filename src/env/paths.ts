import { inspectEntryInfo } from "./fs-io.ts";
import { foldName } from "../editing/text.ts";
import { displayRelativePath, isWindowsPathStyle, windowsRootLength } from "../patch/parser.ts";
import {
  createAbortError,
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

function hasExactLeadingDoubleSlash(path: string): boolean {
  return path.startsWith("//") && !path.startsWith("///");
}

function pathRootLength(path: string, windows: boolean): number {
  if (windows) {
    return windowsRootLength(path);
  }
  if (hasExactLeadingDoubleSlash(path)) {
    return 2;
  }
  return path.startsWith("/") ? 1 : 0;
}

function normalizePosixComparablePath(path: string): string {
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

export function isEnvRoot(path: string, windows: boolean): boolean {
  const rootLength = pathRootLength(path, windows);
  if (rootLength === 0) {
    return false;
  }
  return stripTrailingSeparators(path, windows).length <= rootLength;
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
    : normalizePosixComparablePath(path);
  const normalizedCwd = windows
    ? normalizeWindowsComparablePath(cwd)
    : normalizePosixComparablePath(cwd);
  const samePath = windows
    ? normalizedPath.toLowerCase() === normalizedCwd.toLowerCase()
    : normalizedPath === normalizedCwd;
  if (samePath && normalizedCwd.length > 0) {
    return ".";
  }
  return windows
    ? displayRelativePath(path, cwd, true)
    : displayRelativePath(normalizedPath, normalizedCwd, false);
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

function assertNormalizedFileAddress(target: string, rawPath: string, windows: boolean): void {
  const trailingSep = target.endsWith("/") || (windows && target.endsWith("\\"));
  const bareDrive = windows && /^[A-Za-z]:(?:\.|\.\.)?$/u.test(target);
  const homeDir = target === "~";
  const base = trailingSep || bareDrive || homeDir ? "" : envBaseName(target, windows);
  if (trailingSep || bareDrive || homeDir || base === "" || base === "." || base === "..") {
    throw new Error(
      `Target is a directory path, not a regular file: ${rawPath}. No changes were written.`,
    );
  }
}

export function assertEnvFileAddress(path: string, windows: boolean): void {
  const decoded = decodeRawFileUrlPath(path, windows);
  if (decoded !== undefined) {
    assertNormalizedFileAddress(decoded, path, windows || isWindowsPathStyle(decoded));
    return;
  }
  assertNormalizedFileAddress(path, path, windows);
}

export function decodeRawFileUrlPath(rawPath: string, windows: boolean): string | undefined {
  if (!rawPath.startsWith("file://")) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawPath);
  } catch {
    return undefined;
  }
  const host = parsed.hostname;
  const isLocalHost = host.length === 0 || host.toLowerCase() === "localhost";
  if (!windows && !isLocalHost) {
    return undefined;
  }
  const queryOrHash = rawPath.search(/[?#]/u);
  const body = (queryOrHash === -1 ? rawPath : rawPath.slice(0, queryOrHash))
    .slice(7)
    .replaceAll("\\", "/");
  const slash = body.indexOf("/");
  const rawRest = slash === -1 ? "/" : body.slice(slash);
  let decodedSegments: string[];
  try {
    decodedSegments = rawRest.split("/").map((segment) => {
      if (/%2f/iu.test(segment) || (windows && /%5c/iu.test(segment))) {
        throw new Error("Encoded path separator in file URL");
      }
      return decodeURIComponent(segment);
    });
  } catch {
    return undefined;
  }
  const decodedRest = decodedSegments.join("/");
  if (isLocalHost) {
    if (windows && /^\/[A-Za-z]:(?:\/|$)/u.test(decodedRest)) {
      return decodedRest.slice(1).replaceAll("/", "\\");
    }
    return windows ? decodedRest.replaceAll("/", "\\") : decodedRest;
  }
  return `\\\\${host}${decodedRest.replaceAll("/", "\\")}`;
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

async function resolveTraversalBase(
  env: EnvExecutionEnv,
  effectivePath: string,
  rawParts: { readonly root: string; readonly segments: string[] },
  cwd: string,
  pathWindows: boolean,
  context: EnvContext,
): Promise<
  | { readonly root: string; readonly stack: string[]; readonly segments: readonly string[] }
  | undefined
> {
  if (rawParts.root.length > 0) {
    let root = rawParts.root;
    if (pathWindows && (root === "\\" || root === "/")) {
      const cwdParts = splitPathParts(cwd, true);
      if (cwdParts.root.length > 1) {
        root = cwdParts.root;
      }
    }
    return { root, stack: [], segments: rawParts.segments };
  }
  if (pathWindows && /^[A-Za-z]:(?![\\/])/u.test(effectivePath)) {
    const drive = effectivePath[0]?.toLowerCase();
    const cwdDrive = /^([A-Za-z]):[\\/]/u.exec(cwd)?.[1]?.toLowerCase();
    if (drive !== cwdDrive) {
      return undefined;
    }
    const cwdParts = splitPathParts(cwd, true);
    const relativeParts = splitPathParts(effectivePath.slice(2), true);
    return {
      root: cwdParts.root,
      stack: normalizeLexicalStack(cwdParts.segments),
      segments: relativeParts.segments,
    };
  }
  if (effectivePath.startsWith("~/") || (pathWindows && effectivePath.startsWith("~\\"))) {
    const home = await resolveEnvAbsolutePath(env, "~", context);
    const homeParts = splitPathParts(home, pathWindows);
    return {
      root: homeParts.root,
      stack: normalizeLexicalStack(homeParts.segments),
      segments: rawParts.segments.slice(1),
    };
  }
  const cwdParts = splitPathParts(cwd, pathWindows);
  return {
    root: cwdParts.root,
    stack: normalizeLexicalStack(cwdParts.segments),
    segments: rawParts.segments,
  };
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
  if (rawPath.startsWith("file://")) {
    const decoded = decodeRawFileUrlPath(rawPath, windows);
    if (decoded !== undefined) {
      effectivePath = decoded;
      pathWindows = windows || isWindowsPathStyle(decoded);
    }
  }
  const rawParts = splitPathParts(effectivePath, pathWindows);
  if (!rawParts.segments.includes("..")) {
    return [];
  }
  const base = await resolveTraversalBase(env, effectivePath, rawParts, cwd, pathWindows, context);
  if (base === undefined) {
    return [];
  }
  const { root, stack, segments } = base;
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

interface PendingFoldProbe {
  readonly token: symbol;
  readonly promise: Promise<boolean | undefined>;
}

interface FoldProbeState {
  readonly authoritative: Map<string, PendingFoldProbe>;
  readonly fallback: Map<string, PendingFoldProbe>;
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

function waitForPromiseOrAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(
      createAbortError(signal, "Operation aborted while probing filesystem case sensitivity"),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(
        createAbortError(signal, "Operation aborted while probing filesystem case sensitivity"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function awaitPendingFold(
  pending: PendingFoldProbe,
  signal: AbortSignal | undefined,
): Promise<{ readonly ok: true; readonly value: boolean } | { readonly ok: false }> {
  try {
    const value = await waitForPromiseOrAbort(pending.promise, signal);
    return value === undefined ? { ok: false } : { ok: true, value };
  } catch {
    throwIfEnvAborted(signal);
    return { ok: false };
  }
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
  const existingInfo = await env.fileInfo(existingPath, context);
  if (!existingInfo.ok) {
    if (existingInfo.error.code === "aborted") {
      throw existingInfo.error;
    }
    return undefined;
  }
  if (existingInfo.value.kind !== probeInfo.value.kind) {
    return false;
  }
  if (probeInfo.value.kind === "symlink") {
    return undefined;
  }
  const resolved = await env.canonicalPath(probe, context);
  if (!resolved.ok) {
    if (resolved.error.code === "aborted") {
      throw resolved.error;
    }
    return resolved.error.code === "not_supported" ? false : undefined;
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
  signal: AbortSignal | undefined,
  probe: () => Promise<boolean | undefined>,
): Promise<boolean> {
  const pending = state.authoritative.get(directory);
  if (pending !== undefined) {
    const joined = await awaitPendingFold(pending, signal);
    if (joined.ok) {
      return joined.value;
    }
    if (!state.fallbackSettled.has(directory)) {
      const cached = cache.get(directory);
      if (cached !== undefined) {
        return cached;
      }
    }
  }
  const token = Symbol("authoritative-fold");
  const promise = (async (): Promise<boolean | undefined> => {
    try {
      const insensitive = await probe();
      if (insensitive !== undefined) {
        state.authoritativeSettled.add(directory);
        state.fallbackSettled.delete(directory);
        cache.set(directory, insensitive);
      }
      return insensitive;
    } finally {
      if (state.authoritative.get(directory)?.token === token) {
        state.authoritative.delete(directory);
      }
    }
  })();
  if (!state.authoritative.has(directory)) {
    state.authoritative.set(directory, { token, promise });
  }
  return (await promise) ?? false;
}

async function resolveFallbackFold(
  directory: string,
  cache: Map<string, boolean>,
  state: FoldProbeState,
  signal: AbortSignal | undefined,
  probe: () => Promise<boolean | undefined>,
): Promise<boolean> {
  const pending = state.fallback.get(directory);
  if (pending !== undefined) {
    const joined = await awaitPendingFold(pending, signal);
    if (joined.ok) {
      return joined.value;
    }
    const cached = cache.get(directory);
    if (cached !== undefined) {
      return cached;
    }
  }
  const token = Symbol("fallback-fold");
  const promise = (async (): Promise<boolean | undefined> => {
    try {
      const insensitive = await probe();
      if (insensitive !== undefined && !state.authoritativeSettled.has(directory)) {
        state.fallbackSettled.add(directory);
        cache.set(directory, insensitive);
      }
      return insensitive;
    } finally {
      if (state.fallback.get(directory)?.token === token) {
        state.fallback.delete(directory);
      }
    }
  })();
  if (!state.fallback.has(directory)) {
    state.fallback.set(directory, { token, promise });
  }
  return (await promise) ?? false;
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
  let attempted = false;
  for (const child of children.value) {
    if (child.kind === "symlink") {
      continue;
    }
    const flipped = flipFirstAsciiLetter(child.name);
    if (flipped === undefined) {
      continue;
    }
    attempted = true;
    const result = await probeChildCase(env, directory, context, child.name, flipped);
    if (result !== undefined) {
      return { found: true, result };
    }
  }
  return { found: attempted, result: undefined };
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
    return resolveAuthoritativeFold(directory, cache, state, context.abortSignal, () =>
      probeChildCase(env, directory, context, knownChild, knownFlipped),
    );
  }
  const pendingAuthoritative = state.authoritative.get(directory);
  if (pendingAuthoritative !== undefined) {
    const joined = await awaitPendingFold(pendingAuthoritative, context.abortSignal);
    if (joined.ok) {
      return joined.value;
    }
  }
  const cached = cache.get(directory);
  if (cached !== undefined) {
    return cached;
  }
  return resolveFallbackFold(directory, cache, state, context.abortSignal, async () => {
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
  readonly darwin: boolean;
}

function normalizeDarwinComponents(key: string): string {
  return key
    .split("/")
    .map((part) => part.normalize("NFC"))
    .join("/");
}

function buildTargetKey(params: TargetKeyParams): string {
  const {
    canonical,
    canonicalTarget,
    directory,
    existingName,
    kind,
    names,
    windows,
    insensitive,
    darwin,
  } = params;
  if (windows) {
    return normalizeEnvComparisonKey(canonicalTarget, true);
  }
  let key: string;
  if (names.length === 0) {
    if (
      insensitive &&
      (kind === "file" || kind === "directory") &&
      existingName !== undefined &&
      existingName.length > 0
    ) {
      const parentKey = normalizeEnvComparisonKey(directory, false);
      const folded = foldName(existingName);
      key = parentKey === "/" ? `/${folded}` : `${parentKey}/${folded}`;
    } else {
      key = normalizeEnvComparisonKey(canonical, false);
    }
  } else {
    const baseKey = normalizeEnvComparisonKey(canonical, false);
    const suffix = names.map((name) => (insensitive ? foldName(name) : name)).join("/");
    key = baseKey === "/" ? `/${suffix}` : `${baseKey}/${suffix}`;
  }
  return darwin ? normalizeDarwinComponents(key) : key;
}

async function walkToExistingAncestor(
  env: EnvExecutionEnv,
  inputPath: string,
  entry: boolean | undefined,
  windows: boolean,
  context: EnvContext,
): Promise<{
  readonly current: string;
  readonly info: EnvFileInfo;
  readonly names: string[];
  readonly needsCreateLock: boolean;
}> {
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
  return { current, info, names, needsCreateLock };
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
  const { current, info, names, needsCreateLock } = await walkToExistingAncestor(
    env,
    inputPath,
    entry,
    windows,
    context,
  );
  const canonical = await canonicalExistingPath(env, current, info, names.length > 0, context);
  const canonicalTarget =
    names.length === 0 ? canonical : await joinEnvPath(env, [canonical, ...names], context);
  const directory = names.length === 0 ? envParentDir(canonical, windows) : canonical;
  const existingName = names.length === 0 ? envBaseName(canonical, windows) : undefined;
  const skipRootProbe = names.length === 0 && (existingName === undefined || existingName === "");
  const insensitive =
    !windows && !skipRootProbe && (await foldsCase(env, directory, context, cache, existingName));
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
      darwin: env.os === "darwin",
    }),
    existingAncestor: canonical,
    missingSegments: needsCreateLock ? names : [],
    caseInsensitive: windows || insensitive,
    windows,
    needsCreateLock,
  };
}

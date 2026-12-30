import type { BigIntStats } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { isCode, isMissingPathError } from "./fs/errors.ts";
import { displayRelativePath } from "./patch/parser.ts";

function expandTilde(input: string): string {
  if (input === "~") {
    return homedir();
  }
  if (input.startsWith("~/") || (sep === "\\" && input.startsWith("~\\"))) {
    const home = homedir();
    const prefix = home.endsWith(sep) ? home : `${home}${sep}`;
    return `${prefix}${input.slice(2)}`;
  }
  return input;
}

export function relativePath(input: string, directory: string): string {
  const prefix = directory.endsWith(sep) ? directory : `${directory}${sep}`;
  return isAbsolute(input) ? input : `${prefix}${input}`;
}

export function displayPathFor(path: string, cwd: string): string {
  return displayRelativePath(path, cwd);
}

export function resolveInputPath(input: string, cwd: string): string {
  if (typeof input !== "string" || input.length === 0) {
    throw new Error("path must be a non-empty string");
  }
  return operationPath(input, cwd);
}

export function operationPath(input: string, cwd = process.cwd()): string {
  const urlPath = localFileUrlPath(input);
  if (urlPath !== undefined) {
    return windowsShellPath(urlPath);
  }
  const expanded = windowsShellPath(expandTilde(input));
  if (isAbsolute(expanded)) {
    return expanded;
  }
  const normalizedCwd = windowsShellPath(cwd);
  const directory = isAbsolute(normalizedCwd) ? normalizedCwd : operationPath(cwd);
  return relativePath(expanded, directory);
}

function decodeFileUrlSegments(rawPath: string, windows: boolean): string[] | undefined {
  const decoded: string[] = [];
  for (const segment of rawPath.split("/")) {
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return;
    }
    if (value.includes("/") || (windows && value.includes("\\"))) {
      return;
    }
    decoded.push(value);
  }
  return decoded;
}

function localFileUrlPath(input: string): string | undefined {
  if (!/^file:\/\//iu.test(input)) {
    return;
  }
  const windows = process.platform === "win32";
  const queryOrFragment = input.search(/[?#]/u);
  const rest = (queryOrFragment === -1 ? input : input.slice(0, queryOrFragment)).slice(7);
  if (rest.toLowerCase() === "localhost") {
    return windows ? undefined : "/";
  }
  const slash = rest.indexOf("/");
  if (slash === -1) {
    return;
  }
  const host = rest.slice(0, slash);
  let rawPath = rest.slice(slash);
  if (/^[A-Za-z][:|]$/u.test(host)) {
    rawPath = `/${host}${rawPath}`;
  } else if (host !== "" && host.toLowerCase() !== "localhost") {
    return;
  }
  const decodedSegments = decodeFileUrlSegments(rawPath, windows);
  if (!decodedSegments) {
    return;
  }
  if (windows) {
    const drive = decodedSegments[1];
    if (drive === undefined || !/^[A-Za-z][:|]$/u.test(drive) || decodedSegments.length < 3) {
      return;
    }
    return `${drive.slice(0, 1)}:\\${decodedSegments.slice(2).join("\\")}`;
  }
  return decodedSegments.join("/");
}

function windowsShellPath(path: string): string {
  if (process.platform !== "win32") {
    return path;
  }
  const match = /^\/(?:mnt\/)?([A-Za-z])(?:\/(.*))?$/u.exec(path);
  if (match === null) {
    return path;
  }
  const drive = match[1];
  const rest = match[2];
  if (drive === undefined) {
    return path;
  }
  return `${drive.toUpperCase()}:\\${rest === undefined ? "" : rest.replaceAll("/", "\\")}`;
}

export async function nativeRealpath(path: string): Promise<string> {
  // macOS realpath alone accepts file/ and file/..; stat enforces native traversal.
  const resolved = await realpath(path);
  await stat(path);
  return resolved;
}

async function existingDirectory(
  path: string,
): Promise<{ readonly path: string; readonly stats: BigIntStats }> {
  const info = await stat(path, { bigint: true });
  if (!info.isDirectory()) {
    throw Object.assign(new Error(`A parent path is not a directory: ${path}`), {
      code: "ENOTDIR",
    });
  }
  const resolved = await realpath(path);
  const verified = await lstat(resolved, { bigint: true });
  if (!verified.isDirectory() || verified.dev !== info.dev || verified.ino !== info.ino) {
    throw new Error(`Parent directory changed during path resolution: ${path}`);
  }
  return { path: resolved, stats: verified };
}

export interface ProspectiveDirectory {
  readonly path: string;
  readonly missing: ReadonlySet<string>;
  readonly existing: ReadonlyMap<string, BigIntStats>;
}

/** Owns discovery state; resolution never creates the missing directories. */
class DirectoryDiscovery {
  readonly #missing = new Set<string>();
  readonly #existing = new Map<string, BigIntStats>();

  private recordExisting(directory: {
    readonly path: string;
    readonly stats: BigIntStats;
  }): string {
    const previous = this.#existing.get(directory.path);
    if (
      previous !== undefined &&
      (previous.dev !== directory.stats.dev || previous.ino !== directory.stats.ino)
    ) {
      throw new Error(`Parent directory changed during path resolution: ${directory.path}`);
    }
    this.#existing.set(directory.path, directory.stats);
    return directory.path;
  }

  async resolve(path: string): Promise<string> {
    try {
      return this.recordExisting(await existingDirectory(path));
    } catch (error) {
      if (!isCode(error, "ENOENT")) {
        throw error;
      }
      await assertNotDanglingSymbolicLink(path);
    }
    const parent = dirname(path);
    if (parent === path) {
      throw new Error(`No existing parent directory: ${path}`);
    }
    const candidate = join(await this.resolve(parent), basename(path));
    try {
      return this.recordExisting(await existingDirectory(candidate));
    } catch (error) {
      if (!isCode(error, "ENOENT")) {
        throw error;
      }
      await assertNotDanglingSymbolicLink(candidate);
      this.#missing.add(candidate);
      return candidate;
    }
  }

  async discover(path: string): Promise<ProspectiveDirectory> {
    return { path: await this.resolve(path), missing: this.#missing, existing: this.#existing };
  }
}

/** Resolve components, revisiting links after prospective missing/.. traversal. */
export async function discoverProspectiveDirectory(path: string): Promise<ProspectiveDirectory> {
  return new DirectoryDiscovery().discover(path);
}

export async function prospectiveDirectory(path: string): Promise<string> {
  return new DirectoryDiscovery().resolve(path);
}

// Resolve parents before retrying the target; detects dangling ancestors before queue acquisition.
export async function prospectiveTarget(path: string): Promise<string> {
  const parent = dirname(path);
  if (parent === path) {
    return path;
  }
  let canonicalParent: string;
  try {
    canonicalParent = await nativeRealpath(parent);
  } catch (error) {
    if (!isCode(error, "ENOENT")) {
      throw error;
    }
    await assertNotDanglingSymbolicLink(parent);
    canonicalParent = await prospectiveTarget(parent);
  }
  const candidate = join(canonicalParent, basename(path));
  try {
    return await nativeRealpath(candidate);
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
    await assertNotDanglingSymbolicLink(candidate);
  }
  return candidate;
}

export async function assertNotDanglingSymbolicLink(path: string): Promise<void> {
  const entry = await lstat(path).catch((failure: unknown) => {
    if (!isMissingPathError(failure)) {
      throw failure;
    }
  });
  if (entry?.isSymbolicLink() === true) {
    throw new Error(`Cannot mutate dangling symbolic link ${path}. No changes were written.`);
  }
}

const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:$/u;
const WINDOWS_EXTENDED_DRIVE_ROOT = /^\\\\\?\\[A-Za-z]:[\\/]?$/u;
const WINDOWS_EXTENDED_UNC_ROOT = /^\\\\\?\\UNC\\[^\\/]+\\[^\\/]+[\\/]?$/iu;
const WINDOWS_UNC_SHARE_ROOT = /^\\\\[^\\/]+\\[^\\/]+[\\/]?$/u;

function isWindowsRootAddress(path: string): boolean {
  return (
    WINDOWS_DRIVE_ROOT.test(path) ||
    WINDOWS_EXTENDED_DRIVE_ROOT.test(path) ||
    WINDOWS_EXTENDED_UNC_ROOT.test(path) ||
    WINDOWS_UNC_SHARE_ROOT.test(path) ||
    (process.platform === "win32" &&
      /^(?:\\\\|\/\/)\?[\\/]UNC[\\/][^\\/]+[\\/][^\\/]+[\\/]?$/iu.test(path))
  );
}

export function assertFileAddress(path: string): void {
  if (
    path.length === 0 ||
    path.endsWith(sep) ||
    (process.platform === "win32" && path.endsWith("/")) ||
    dirname(path) === path ||
    isWindowsRootAddress(path) ||
    basename(path) === "." ||
    basename(path) === ".."
  ) {
    throw new Error(
      `Target is a directory path, not a regular file: ${path}. No changes were written.`,
    );
  }
}

import { lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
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

function localFileUrlPath(input: string): string | undefined {
  if (!/^file:\/\//iu.test(input)) {
    return;
  }
  try {
    const url = new URL(input);
    if (
      url.protocol !== "file:" ||
      (url.hostname !== "" && url.hostname.toLowerCase() !== "localhost")
    ) {
      return;
    }
    return fileURLToPath(url);
  } catch {
    // Malformed and non-local file URLs remain literal local paths.
    return;
  }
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
  await stat(path);
  return realpath(path);
}

async function existingDirectory(path: string): Promise<string> {
  const info = await stat(path);
  if (!info.isDirectory()) {
    throw Object.assign(new Error(`A parent path is not a directory: ${path}`), {
      code: "ENOTDIR",
    });
  }
  return realpath(path);
}

export interface ProspectiveDirectory {
  readonly path: string;
  readonly missing: ReadonlySet<string>;
}

/** Owns discovery state; resolution never creates the missing directories. */
class DirectoryDiscovery {
  readonly #missing = new Set<string>();

  async resolve(path: string): Promise<string> {
    try {
      return await existingDirectory(path);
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
      return await existingDirectory(candidate);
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
    return { path: await this.resolve(path), missing: this.#missing };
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
    canonicalParent = await realpath(parent);
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
    await assertNotDanglingSymbolicLink(parent);
    canonicalParent = await prospectiveTarget(parent);
  }
  const candidate = join(canonicalParent, basename(path));
  try {
    return await realpath(candidate);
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

export function assertFileAddress(path: string): void {
  if (
    path.endsWith(sep) ||
    (process.platform === "win32" && path.endsWith("/")) ||
    basename(path) === "." ||
    basename(path) === ".."
  ) {
    throw new Error(
      `Target is a directory path, not a regular file: ${path}. No changes were written.`,
    );
  }
}

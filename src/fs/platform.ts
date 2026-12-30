import { execFile } from "node:child_process";
import { constants, type BigIntStats } from "node:fs";
import { access, mkdtemp, open, readFile, rm, unlink, writeFile, link } from "node:fs/promises";
import { delimiter, dirname, join, resolve as resolvePath } from "node:path";
import type { AndroidReplacementSupport, ReplacementSupport } from "./contracts.ts";
import {
  AtomicMoveUncertainError,
  errorMessage,
  isCode,
  PrivateEntryChangedError,
  throwIfAborted,
} from "./errors.ts";
import { copyMacosFile, macosAddon, macosSystemError, transferMacosAcl } from "./macos-acl.ts";
import {
  androidMetadata,
  assertAndroidAttributes,
  hasCapabilities,
  linuxAddon,
  tryAndroidMove,
} from "./linux-fs.ts";
import { lstatIfExists, sameIdentity, sameSnapshotStats, volumeCacheKey } from "./observation.ts";
import { notifyUnsupportedFilesystem } from "./support.ts";

type SupportedReplacement = Exclude<ReplacementSupport, { readonly supported: false }>;

export function execText(
  executable: string,
  args: readonly string[],
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  if (signal?.aborted === true) {
    return Promise.reject(
      Object.assign(new Error("The operation was aborted", { cause: signal.reason }), {
        name: "AbortError",
        code: "ABORT_ERR",
      }),
    );
  }
  return new Promise((resolve, reject) => {
    let closed = false;
    let settle: (() => void) | undefined;
    const child = execFile(executable, args, { encoding: "utf8", signal, env }, (error, stdout) => {
      settle = () => {
        if (error instanceof Error) {
          reject(error);
        } else if (error !== null) {
          reject(new Error(errorMessage(error), { cause: error }));
        } else {
          resolve(stdout);
        }
      };
      if (closed) {
        settle();
      }
    });
    // execFile reports aborts and spawn failures before its child closes. Settle only after the
    // native process has exited, so a stopped writer cannot outlive its caller's cleanup.
    child.once("close", () => {
      closed = true;
      settle?.();
    });
  });
}

let cachedReplacementSupport: Promise<ReplacementSupport> | undefined;

export async function supportsExistingFileReplacement(): Promise<boolean> {
  return (await replacementSupportInfo()).supported;
}

export async function replacementSupportInfo(): Promise<ReplacementSupport> {
  let pending = cachedReplacementSupport;
  if (pending === undefined) {
    pending = detectReplacementSupport();
    cachedReplacementSupport = pending;
  }
  let support: ReplacementSupport;
  try {
    support = await pending;
  } catch (error) {
    if (cachedReplacementSupport === pending) {
      cachedReplacementSupport = undefined;
    }
    throw error;
  }
  if (!support.supported) {
    if (cachedReplacementSupport === pending) {
      cachedReplacementSupport = undefined;
    }
    notifyUnsupportedFilesystem();
  }
  return support;
}

async function executableAvailable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function firstExecutable(candidates: readonly string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await executableAvailable(candidate)) {
      return candidate;
    }
  }
  return;
}

async function detectReplacementSupport(): Promise<ReplacementSupport> {
  if (process.platform === "android") {
    return detectAndroidReplacementSupport();
  }
  if (process.platform === "darwin") {
    try {
      macosAddon();
    } catch (error) {
      return { supported: false, reason: errorMessage(error) };
    }
    return { supported: true, strategy: "hard-link", copy: "macos-copyfile" };
  }
  if (process.platform !== "linux") {
    return {
      supported: false,
      reason: `Atomic metadata-preserving replacement is not supported on ${process.platform}`,
    };
  }
  if (!(await executableAvailable("/bin/cp"))) {
    return { supported: false, reason: "Atomic replacement requires executable /bin/cp" };
  }
  return detectLinuxReplacementSupport();
}

async function detectLinuxReplacementSupport(): Promise<ReplacementSupport> {
  const capabilities =
    linuxAddon() ??
    (await firstExecutable(["/usr/sbin/getcap", "/sbin/getcap", "/usr/bin/getcap", "/bin/getcap"]));
  if (capabilities === undefined) {
    return {
      supported: false,
      reason: "Cannot verify Linux file capabilities because getcap is unavailable",
    };
  }
  try {
    const version = await execText("/bin/cp", ["--version"]);
    if (!version.includes("GNU coreutils")) {
      return { supported: false, reason: "Atomic replacement on Linux requires GNU cp" };
    }
  } catch {
    return { supported: false, reason: "Atomic replacement on Linux requires GNU cp" };
  }
  return { supported: true, strategy: "hard-link", copy: "cp", cp: "/bin/cp", capabilities };
}

function androidToolDirectories(): readonly string[] {
  const prefix = process.env["PREFIX"];
  const nodeBin = dirname(process.execPath);
  if (prefix === undefined || prefix.length === 0) {
    const path = process.env["PATH"]?.split(delimiter).filter((directory) => directory.length > 0);
    return [nodeBin, ...(path ?? [])];
  }
  return [join(prefix, "bin"), nodeBin];
}

async function androidExecutable(bins: readonly string[], name: string): Promise<string> {
  const executable = await firstExecutable(bins.map((directory) => resolvePath(directory, name)));
  if (executable === undefined) {
    throw new Error(`Atomic replacement on Android/Termux requires executable ${name}`);
  }
  return executable;
}

async function detectAndroidReplacementSupport(): Promise<ReplacementSupport> {
  const bins = androidToolDirectories();
  try {
    const [cp, mv] = await Promise.all([
      androidExecutable(bins, "cp"),
      androidExecutable(bins, "mv"),
    ]);
    const metadata = linuxAddon() ?? {
      getfacl: await androidExecutable(bins, "getfacl"),
      getfattr: await androidExecutable(bins, "getfattr"),
    };
    return await qualifyAndroidTools({
      supported: true,
      strategy: "exchange",
      copy: "cp",
      cp,
      mv,
      metadata,
    });
  } catch (error) {
    return { supported: false, reason: errorMessage(error) };
  }
}

async function qualifyAndroidTools(tools: AndroidReplacementSupport): Promise<ReplacementSupport> {
  const { cp, mv } = tools;
  try {
    const [cpVersion, mvVersion] = await Promise.all([
      execText(cp, ["--version"]),
      execText(mv, ["--version"]),
    ]);
    if (!cpVersion.includes("GNU coreutils") || !mvVersion.includes("GNU coreutils")) {
      throw new Error("GNU coreutils cp and mv are required");
    }
  } catch (error) {
    return {
      supported: false,
      reason: `Atomic replacement on Android/Termux is unavailable: ${errorMessage(error)}`,
    };
  }
  return tools;
}

async function androidMove(
  support: AndroidReplacementSupport,
  operation: "exchange" | "noReplace",
  source: string,
  target: string,
): Promise<void> {
  if (
    "exchange" in support.metadata &&
    (await tryAndroidMove(support.metadata, operation, source, target))
  ) {
    return;
  }
  const allLocale = process.env["LC_ALL"];
  await execText(
    support.mv,
    [operation === "exchange" ? "--exchange" : "--no-clobber", "--", source, target],
    undefined,
    {
      ...process.env,
      LC_ALL: undefined,
      LC_CTYPE:
        allLocale === undefined || allLocale.length === 0 ? process.env["LC_CTYPE"] : allLocale,
      LC_MESSAGES: "C",
    },
  );
}

const androidMoveProbes = new Map<string, Promise<void>>();

class AndroidMoveCapabilityError extends Error {}

function isTransientAndroidMoveError(error: unknown): boolean {
  if (error instanceof Error && "signal" in error && typeof error.signal === "string") {
    return true;
  }
  return (
    [
      "EACCES",
      "EPERM",
      "ENOSPC",
      "EIO",
      "EDQUOT",
      "ENOMEM",
      "EAGAIN",
      "EBUSY",
      "EMFILE",
      "ENFILE",
      "EROFS",
      "ESTALE",
    ].some((code) => isCode(error, code)) ||
    (error instanceof Error &&
      "code" in error &&
      typeof error.code === "number" &&
      transientAndroidMoveMessages.has(error.message.trimEnd().split(": ").at(-1) ?? ""))
  );
}

const transientAndroidMoveMessages = new Set([
  "Permission denied",
  "Operation not permitted",
  "No space left on device",
  "Input/output error",
  "I/O error",
  "Disk quota exceeded",
  "Quota exceeded",
  "Cannot allocate memory",
  "Out of memory",
  "Resource temporarily unavailable",
  "Try again",
  "Device or resource busy",
  "Too many open files",
  "Too many open files in system",
  "File table overflow",
  "Read-only file system",
  "Stale file handle",
  "Stale NFS file handle",
]);

export async function assertAndroidPublicationSupport(
  directory: string,
  label: string,
): Promise<void> {
  const support = await replacementSupportInfo();
  if (!support.supported) {
    throw new Error(`Cannot publish ${label}: ${support.reason}. No changes were written.`);
  }
  if (support.strategy !== "exchange") {
    throw new Error(
      `Cannot publish ${label}: atomic replacement on Android/Termux is unavailable. No changes were written.`,
    );
  }
  try {
    await assertAndroidAtomicMoves(support, directory);
  } catch (error) {
    if (error instanceof AndroidMoveCapabilityError) {
      notifyUnsupportedFilesystem();
    }
    throw new Error(
      `Cannot publish ${label}: Atomic replacement on Android/Termux is unavailable at ${directory}: ${errorMessage(error)}. No changes were written.`,
      { cause: error },
    );
  }
}

async function assertAndroidAtomicMoves(
  support: AndroidReplacementSupport,
  directory: string,
): Promise<void> {
  const key = await volumeCacheKey(directory);
  const cached = androidMoveProbes.get(key);
  if (cached !== undefined) {
    await cached;
    return;
  }
  const probe = probeAndroidAtomicMoves(support, directory);
  androidMoveProbes.set(key, probe);
  try {
    await probe;
  } catch (error) {
    if (androidMoveProbes.get(key) === probe) {
      androidMoveProbes.delete(key);
    }
    throw error;
  }
}

async function probeAndroidAtomicMoves(
  tools: AndroidReplacementSupport,
  parentDirectory: string,
): Promise<void> {
  const directory = await mkdtemp(join(parentDirectory, ".pi-apply-edits-mv-"));
  try {
    const left = join(directory, "left");
    const right = join(directory, "right");
    await writeFile(left, "left");
    await writeFile(right, "right");
    await verifyAndroidMove(androidMove(tools, "exchange", left, right));
    if (
      (await verifyAndroidMove(readFile(left, "utf8"))) !== "right" ||
      (await verifyAndroidMove(readFile(right, "utf8"))) !== "left"
    ) {
      throw new AndroidMoveCapabilityError("mv --exchange did not exchange files");
    }
    await probeAndroidNoClobber(tools, directory);
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {
      // Preserve the probe failure when cleanup also fails.
    });
    throw error;
  }
  await rm(directory, { recursive: true, force: true });
}

async function probeAndroidNoClobber(
  tools: AndroidReplacementSupport,
  directory: string,
): Promise<void> {
  const source = join(directory, "source");
  const target = join(directory, "target");
  await writeFile(source, "source");
  await writeFile(target, "target");
  await verifyAndroidMove(androidMove(tools, "noReplace", source, target));
  if (
    (await verifyAndroidMove(readFile(source, "utf8"))) !== "source" ||
    (await verifyAndroidMove(readFile(target, "utf8"))) !== "target"
  ) {
    throw new AndroidMoveCapabilityError("mv --no-clobber replaced an existing file");
  }
  await verifyAndroidMove(unlink(target));
  await verifyAndroidMove(androidMove(tools, "noReplace", source, target));
  if (
    (await verifyAndroidMove(readFile(target, "utf8"))) !== "source" ||
    (await verifyAndroidMove(lstatIfExists(source)))
  ) {
    throw new AndroidMoveCapabilityError("mv --no-clobber did not publish a missing file");
  }
}

async function verifyAndroidMove<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    if (isTransientAndroidMoveError(error)) {
      throw error;
    }
    throw new AndroidMoveCapabilityError(errorMessage(error), { cause: error });
  }
}

export async function readPreservableAndroidMetadata(
  path: string,
  support: AndroidReplacementSupport,
  signal?: AbortSignal,
  pinned?: { readonly fd: number; readonly mode: bigint },
): Promise<string> {
  if ("getXattr" in support.metadata) {
    return androidMetadata(support.metadata, path, signal, pinned);
  }
  const [xattrOutput, aclOutput] = await Promise.all([
    execText(
      support.metadata.getfattr,
      ["--absolute-names", "--dump", "--encoding=hex", "-m", ".", "--", path],
      signal,
    ),
    execText(support.metadata.getfacl, ["--absolute-names", "--", path], signal),
  ]);
  const xattrs = xattrOutput
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  assertAndroidAttributes(
    path,
    xattrs.map((line) => line.split("=", 1)[0] ?? ""),
  );
  const acl = aclOutput
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^# (?:file|owner|group): /u.test(line))
    .sort();
  const permissions = acl.filter((line) => line !== "# flags: --t");
  if (
    acl.length > 4 ||
    permissions.length !== 3 ||
    permissions.some((line) => !/^(?:user::|group::|other::)[r-][w-][x-]$/.test(line))
  ) {
    throw new Error(`Refusing to replace ${path}: Termux cp cannot preserve its extended ACL`);
  }
  return `${xattrs.sort().join("\n")}\n${acl.join("\n")}`;
}

async function supportedReplacement(): Promise<SupportedReplacement> {
  const support = await replacementSupportInfo();
  if (!support.supported) {
    throw new Error(support.reason);
  }
  return support;
}

function nativeCopyArguments(source: string, target: string, metadataOnly = false): string[] {
  // Explicit xattr routes Linux labels through strict native copying, unlike best-effort `all`.
  return [
    ...(metadataOnly ? ["--attributes-only"] : []),
    process.platform === "linux"
      ? "--preserve=mode,ownership,timestamps,links,xattr"
      : "--preserve=all",
    "--",
    source,
    target,
  ];
}

async function cloneMacosPrivateFile(
  source: string,
  target: PrivateCopyTarget,
  signal?: AbortSignal,
): Promise<BigIntStats> {
  await copyMacosFile(source, target.path, signal);
  const created = await lstatIfExists(target.path);
  if (!created || !created.isFile() || created.isSymbolicLink()) {
    throw new PrivateEntryChangedError(
      `Private copy changed identity during native copy: ${target.path}`,
    );
  }
  if ("own" in target) {
    target.own(created);
  }
  throwIfAborted(signal);
  return created;
}

interface CopiedFile {
  readonly source: string;
  readonly target: string;
  readonly targetFd: number;
  readonly mode: bigint;
  readonly expectedAndroidMetadata?: string | undefined;
}

async function preserveCopiedMetadata(
  support: SupportedReplacement,
  { source, target, targetFd, mode, expectedAndroidMetadata }: CopiedFile,
  signal?: AbortSignal,
): Promise<void> {
  await transferMacosAcl(source, targetFd, signal);
  if (support.strategy === "exchange") {
    const sourceMetadata =
      expectedAndroidMetadata ?? (await readPreservableAndroidMetadata(source, support, signal));
    const targetMetadata = await readPreservableAndroidMetadata(target, support, signal, {
      fd: targetFd,
      mode,
    });
    if (sourceMetadata !== targetMetadata) {
      throw new Error(`Termux could not preserve ACL or SELinux metadata for ${source}`);
    }
  }
}

/**
 * `own` records the private copy's identity when observed so cleanup can match it; native
 * copyfile creates the target before completion, so it relies on its own identity-checked cleanup.
 * `ownsPrivateTree` declares that the caller retains and cleans the whole private tree instead.
 */
export type PrivateCopyTarget =
  | { readonly path: string; readonly own: (identity: BigIntStats) => void }
  | { readonly path: string; readonly ownsPrivateTree: true };

/**
 * Copies into a private file this call creates exclusively. Native cp overwrites that existing
 * file in place; the copy is rejected when the post-copy identity check finds another entry at
 * its path. The descriptor keeps the created inode allocated, so that identity cannot be reused.
 */
export async function clonePrivateFile(
  source: string,
  target: PrivateCopyTarget,
  signal?: AbortSignal,
  expectedAndroidMetadata?: string,
  metadataOnly = false,
): Promise<BigIntStats> {
  throwIfAborted(signal);
  const support = await supportedReplacement();
  throwIfAborted(signal);
  if (support.copy === "macos-copyfile") {
    return cloneMacosPrivateFile(source, target, signal);
  }
  const handle = await open(
    target.path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const created = await handle.stat({ bigint: true });
    if ("own" in target) {
      target.own(created);
    }
    await execText(support.cp, nativeCopyArguments(source, target.path, metadataOnly), signal);
    const copied = await lstatIfExists(target.path);
    if (!copied || !sameIdentity(created, copied)) {
      throw new PrivateEntryChangedError(
        `Private copy changed identity during native copy: ${target.path}`,
      );
    }
    await preserveCopiedMetadata(
      support,
      {
        source,
        target: target.path,
        targetFd: handle.fd,
        mode: copied.mode,
        expectedAndroidMetadata,
      },
      signal,
    );
    return created;
  } finally {
    await handle.close().catch(() => {
      // Nothing is written through this pinning descriptor; closing it must not replace the
      // copy outcome, including a substitution that cleanup has to preserve.
    });
  }
}

export async function assertNoLinuxCapabilities(
  path: string,
  signal?: AbortSignal,
  fd?: number,
): Promise<void> {
  const support = await replacementSupportInfo();
  if (!support.supported || support.strategy !== "hard-link" || support.copy !== "cp") {
    throw new Error("Cannot verify Linux file capabilities because getcap is unavailable");
  }
  const present =
    typeof support.capabilities === "string"
      ? (await execText(support.capabilities, ["-n", path], signal)).trim().length > 0
      : await hasCapabilities(support.capabilities, path, signal, fd);
  if (present) {
    throw new Error(`Refusing to replace capability-bearing Linux file ${path}`);
  }
}

/** One native publication step's outcome. Callers decide how to report each case. */
export type PublicationEvidence =
  | { readonly kind: "committed" }
  | { readonly kind: "not-published"; readonly cause?: Error }
  | { readonly kind: "uncertain"; readonly error: AtomicMoveUncertainError };

export type PreparedMoveOutcome =
  | { readonly kind: "committed" }
  | { readonly kind: "not-published"; readonly error: Error }
  | { readonly kind: "uncertain"; readonly error: AtomicMoveUncertainError };

export async function movePreparedCandidate(
  source: string,
  target: string,
  expectedSource: BigIntStats,
): Promise<PreparedMoveOutcome> {
  let evidence: PublicationEvidence;
  try {
    evidence = await movePreparedFileNoReplace(source, target, expectedSource);
  } catch (error) {
    return {
      kind: "not-published",
      error: error instanceof Error ? error : new Error(errorMessage(error), { cause: error }),
    };
  }
  if (evidence.kind === "uncertain") {
    return { kind: "uncertain", error: evidence.error };
  }
  if (evidence.kind === "not-published") {
    return {
      kind: "not-published",
      error:
        evidence.cause ??
        new Error(`File appeared before create: ${target}. No changes were written.`),
    };
  }
  return { kind: "committed" };
}

export async function linkEntry(
  source: string,
  target: string,
  symbolicLink: boolean,
): Promise<PublicationEvidence> {
  if (process.platform !== "darwin" || !symbolicLink) {
    try {
      await link(source, target);
      return { kind: "committed" };
    } catch (cause) {
      return {
        kind: "not-published",
        cause: cause instanceof Error ? cause : new Error(errorMessage(cause)),
      };
    }
  }
  // macOS link(2) follows symlinks; linkat(2) flags=0 links the entry itself.
  try {
    const errno = await macosAddon().linkEntry(source, target);
    return errno === 0
      ? { kind: "committed" }
      : { kind: "not-published", cause: macosSystemError(errno, `Link ${source} to ${target}`) };
  } catch (cause) {
    return {
      kind: "uncertain",
      error: new AtomicMoveUncertainError(
        `Entry link publication could not be verified: ${errorMessage(cause)}`,
        { cause },
      ),
    };
  }
}

function pairMatches(
  source: BigIntStats | undefined,
  target: BigIntStats | undefined,
  expectedSource: BigIntStats,
  expectedTarget: BigIntStats,
): boolean {
  return (
    source !== undefined &&
    target !== undefined &&
    sameIdentity(source, expectedSource) &&
    sameIdentity(target, expectedTarget)
  );
}

function moveComplete(
  source: BigIntStats | undefined,
  target: BigIntStats | undefined,
  expectedSource: BigIntStats,
): boolean {
  return source === undefined && target !== undefined && sameIdentity(target, expectedSource);
}

function sourceUnchanged(source: BigIntStats | undefined, expected: BigIntStats): boolean {
  return source !== undefined && sameSnapshotStats(source, expected);
}

export async function exchangePreparedFiles(
  source: string,
  target: string,
  expectedSource: BigIntStats,
  expectedTarget: BigIntStats,
): Promise<PublicationEvidence> {
  const support = await replacementSupportInfo();
  if (!support.supported || support.strategy !== "exchange") {
    throw new Error("Atomic file exchange is unavailable");
  }
  let commandError: Error | undefined;
  try {
    await androidMove(support, "exchange", source, target);
  } catch (error) {
    commandError =
      error instanceof Error ? error : new Error(errorMessage(error), { cause: error });
  }
  let currentSource: BigIntStats | undefined;
  let currentTarget: BigIntStats | undefined;
  try {
    [currentSource, currentTarget] = await Promise.all([
      lstatIfExists(source),
      lstatIfExists(target),
    ]);
  } catch (error) {
    return {
      kind: "uncertain",
      error: new AtomicMoveUncertainError(
        `Atomic exchange could not be observed after replacement. Commit status is uncertain; inspect ${source} and ${target}`,
        { cause: error },
      ),
    };
  }
  if (pairMatches(currentSource, currentTarget, expectedTarget, expectedSource)) {
    return { kind: "committed" };
  }
  if (commandError && pairMatches(currentSource, currentTarget, expectedSource, expectedTarget)) {
    return { kind: "not-published", cause: commandError };
  }
  return {
    kind: "uncertain",
    error: new AtomicMoveUncertainError(
      `Atomic exchange could not be verified. Commit status is uncertain; inspect ${source} and ${target}`,
      { cause: commandError },
    ),
  };
}

export async function movePreparedFileNoReplace(
  source: string,
  target: string,
  expectedSource: BigIntStats,
): Promise<PublicationEvidence> {
  const support = await replacementSupportInfo();
  if (!support.supported || support.strategy !== "exchange") {
    throw new Error("Atomic no-clobber publication is unavailable");
  }
  let commandError: Error | undefined;
  try {
    await androidMove(support, "noReplace", source, target);
  } catch (error) {
    commandError =
      error instanceof Error ? error : new Error(errorMessage(error), { cause: error });
  }
  let currentSource: BigIntStats | undefined;
  let currentTarget: BigIntStats | undefined;
  try {
    [currentSource, currentTarget] = await Promise.all([
      lstatIfExists(source),
      lstatIfExists(target),
    ]);
  } catch (error) {
    return {
      kind: "uncertain",
      error: new AtomicMoveUncertainError(
        `Atomic no-clobber publication could not be observed after the move. Commit status is uncertain; inspect ${source} and ${target}`,
        { cause: error },
      ),
    };
  }
  if (moveComplete(currentSource, currentTarget, expectedSource)) {
    return { kind: "committed" };
  }
  if (sourceUnchanged(currentSource, expectedSource)) {
    if (currentTarget && (commandError === undefined || isCode(commandError, "EEXIST"))) {
      return { kind: "not-published" };
    }
    if (commandError) {
      return { kind: "not-published", cause: commandError };
    }
  }
  return {
    kind: "uncertain",
    error: new AtomicMoveUncertainError(
      `Atomic no-clobber publication changed during publication or could not be verified. Commit status is uncertain; inspect ${source} and ${target}`,
      { cause: commandError },
    ),
  };
}

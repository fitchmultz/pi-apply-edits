import { lstat } from "node:fs/promises";
import { constants } from "node:os";
import { throwIfAborted } from "./errors.ts";
import { hasNativeAddonDigest, loadNativeAddon, nativeSystemError } from "./native-addon.ts";

export interface LinuxAddon {
  readonly sourceDigest: string;
  readonly getXattr: (source: string | number, name: string) => Promise<Buffer | number>;
  readonly listXattrs: (source: string | number) => Promise<Buffer | number>;
  readonly exchange: (source: string, target: string) => Promise<number>;
  readonly noReplace: (source: string, target: string) => Promise<number>;
}

function isLinuxAddon(value: unknown): value is LinuxAddon {
  return (
    hasNativeAddonDigest(value) &&
    "getXattr" in value &&
    typeof value.getXattr === "function" &&
    "listXattrs" in value &&
    typeof value.listXattrs === "function" &&
    "exchange" in value &&
    typeof value.exchange === "function" &&
    "noReplace" in value &&
    typeof value.noReplace === "function"
  );
}

export function linuxAddon(): LinuxAddon | undefined {
  if (process.platform !== "linux" && process.platform !== "android") {
    return;
  }
  try {
    const loaded = loadNativeAddon(import.meta.url);
    return isLinuxAddon(loaded) ? loaded : undefined;
  } catch {
    // Optional prebuild: absent or incompatible libc/loader uses the existing tools.
    return;
  }
}

function attribute(result: Buffer | number, path: string): Buffer | undefined {
  if (typeof result !== "number") {
    return result;
  }
  if (result === constants.errno.ENODATA || result === constants.errno.EOPNOTSUPP) {
    return;
  }
  throw nativeSystemError(result, `Read extended attributes of ${path}`);
}

export async function hasCapabilities(
  addon: LinuxAddon,
  path: string,
  signal?: AbortSignal,
  fd?: number,
): Promise<boolean> {
  throwIfAborted(signal);
  const value = await addon.getXattr(fd ?? path, "security.capability");
  throwIfAborted(signal);
  return attribute(value, path) !== undefined;
}

export function assertAndroidAttributes(path: string, names: readonly string[]): void {
  const unsupported = names.filter((name) => name !== "security.selinux");
  if (unsupported.length > 0) {
    throw new Error(
      `Refusing to replace ${path}: Termux cp cannot preserve extended attribute${unsupported.length === 1 ? "" : "s"} ${unsupported.join(", ")}`,
    );
  }
}

export async function androidMetadata(
  addon: LinuxAddon,
  path: string,
  signal?: AbortSignal,
  pinned?: { readonly fd: number; readonly mode: bigint },
): Promise<string> {
  throwIfAborted(signal);
  const source = pinned?.fd ?? path;
  const names = attribute(await addon.listXattrs(source), path);
  throwIfAborted(signal);
  assertAndroidAttributes(
    path,
    names
      ?.toString()
      .split("\0")
      .filter((name) => name.length > 0) ?? [],
  );
  // Check ACLs independently of the list, as getfacl does. Await each read
  // before cancellation can release the caller's pinned descriptor.
  for (const name of ["system.posix_acl_access", "system.posix_acl_default"]) {
    const acl = await addon.getXattr(source, name);
    throwIfAborted(signal);
    if (attribute(acl, path) !== undefined) {
      throw new Error(`Refusing to replace ${path}: Termux cp cannot preserve its extended ACL`);
    }
  }
  const rawLabel = await addon.getXattr(source, "security.selinux");
  throwIfAborted(signal);
  const label = attribute(rawLabel, path);
  const mode = pinned === undefined ? (await lstat(path, { bigint: true })).mode : pinned.mode;
  throwIfAborted(signal);
  // Without an extended ACL, getfacl's user/group/other entries are the mode bits.
  return `${mode & 0o777n}:${label?.toString("hex") ?? "absent"}`;
}

export async function tryAndroidMove(
  addon: LinuxAddon,
  operation: "exchange" | "noReplace",
  source: string,
  target: string,
): Promise<boolean> {
  const errno = await addon[operation](source, target);
  if (errno === 0 || (operation === "noReplace" && errno === constants.errno.EEXIST)) {
    return true;
  }
  // Only retry rejected flags/syscalls. Never let mv copy across devices,
  // or retry after an ambiguous completion.
  if (
    errno === constants.errno.EINVAL ||
    errno === constants.errno.ENOSYS ||
    errno === constants.errno.EOPNOTSUPP
  ) {
    return false;
  }
  throw nativeSystemError(errno, `Atomic ${operation} of ${source} and ${target}`);
}

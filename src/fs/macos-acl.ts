import { createRequire } from "node:module";
import { getSystemErrorMessage, getSystemErrorName } from "node:util";
import { throwIfAborted } from "./errors.ts";
import { nativeAddonSpecifier } from "./support.ts";

interface MacosAddon {
  readonly sourceDigest: string;
  readonly copyAcl: (source: string, targetFd: number) => Promise<number>;
  readonly inheritAcl: (source: string, target: string) => Promise<number>;
  readonly linkEntry: (source: string, target: string) => Promise<number>;
  readonly copyFile: (source: string, target: string) => Promise<number>;
}

let addon: MacosAddon | undefined;
export function macosAddon(): MacosAddon {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("The macOS filesystem addon requires Apple Silicon Node");
  }
  if (addon === undefined) {
    const loaded: unknown = createRequire(import.meta.url)(nativeAddonSpecifier(import.meta.url));
    if (!isMacosAddon(loaded)) {
      throw new Error("Invalid macOS filesystem addon");
    }
    addon = loaded;
  }
  return addon;
}

const MACOS_ADDON_METHODS = ["copyAcl", "inheritAcl", "linkEntry", "copyFile"] as const;

function isMacosAddon(value: unknown): value is MacosAddon {
  return (
    typeof value === "object" &&
    value !== null &&
    "sourceDigest" in value &&
    typeof value.sourceDigest === "string" &&
    MACOS_ADDON_METHODS.every((name) => typeof Reflect.get(value, name) === "function")
  );
}

export function macosSystemError(errno: number, operation: string): Error {
  const code = getSystemErrorName(-errno);
  return Object.assign(new Error(`${operation}: ${code}: ${getSystemErrorMessage(-errno)}`), {
    code,
    errno: -errno,
  });
}

export async function transferMacosAcl(
  source: string,
  target: string | number,
  signal?: AbortSignal,
): Promise<void> {
  if (process.platform !== "darwin") {
    return;
  }
  throwIfAborted(signal);
  const native = macosAddon();
  // Always await native completion before the caller can close its descriptor or clean staging.
  const errno =
    typeof target === "number"
      ? await native.copyAcl(source, target)
      : await native.inheritAcl(source, target);
  throwIfAborted(signal);
  if (errno !== 0) {
    throw macosSystemError(errno, `Transfer ACL from ${source} to ${target}`);
  }
}

export async function copyMacosFile(
  source: string,
  target: string,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const native = macosAddon();
  // Always await native completion before inspecting or cleaning up the target path.
  const errno = await native.copyFile(source, target);
  if (errno !== 0) {
    throw macosSystemError(errno, `Copy ${source} to ${target}`);
  }
}

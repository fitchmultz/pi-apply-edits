import { throwIfAborted } from "./errors.ts";
import { hasNativeAddonDigest, loadNativeAddon, nativeSystemError } from "./native-addon.ts";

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
    const loaded = loadNativeAddon(import.meta.url);
    if (!isMacosAddon(loaded)) {
      throw new Error("Invalid macOS filesystem addon");
    }
    addon = loaded;
  }
  return addon;
}

function isMacosAddon(value: unknown): value is MacosAddon {
  return (
    hasNativeAddonDigest(value) &&
    "copyAcl" in value &&
    typeof value.copyAcl === "function" &&
    "inheritAcl" in value &&
    typeof value.inheritAcl === "function" &&
    "linkEntry" in value &&
    typeof value.linkEntry === "function" &&
    "copyFile" in value &&
    typeof value.copyFile === "function"
  );
}

export const macosSystemError = nativeSystemError;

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

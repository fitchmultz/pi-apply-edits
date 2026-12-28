import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";

/**
 * Fast, side-effect-free platform gate for session startup. Avoids loading the macOS native
 * addon or spawning Linux/Android probe subprocesses until an edit actually runs.
 */
export function maySupportExistingFileReplacement(): boolean {
  return (
    (process.platform === "darwin" && process.arch === "arm64") ||
    process.platform === "linux" ||
    process.platform === "android"
  );
}

export function nativeAddonSpecifier(moduleUrl: string): string {
  // dist/index.js is one level closer to the prebuilds than src/fs and dist/extensions.
  // Keep the original relative request (and load error) if neither location exists.
  const adjacent = `../native/${process.platform}-${process.arch}.node`;
  return existsSync(new URL(adjacent, moduleUrl)) ? adjacent : `../${adjacent}`;
}

const refusalHandler = new AsyncLocalStorage<(directory: string) => void>();

export function runWithUnsupportedFilesystemHandler<T>(
  listener: (directory: string) => void,
  fn: () => Promise<T>,
): Promise<T> {
  return refusalHandler.run(listener, fn);
}

export function notifyUnsupportedFilesystem(directory: string): void {
  try {
    refusalHandler.getStore()?.(directory);
  } catch {
    // A disposed session must not mask the publication refusal.
  }
}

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

const listeners = new Set<(directory: string) => void>();

/** Observe publications refused because their filesystem cannot support them. */
export function onUnsupportedFilesystem(listener: (directory: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyUnsupportedFilesystem(directory: string): void {
  for (const listener of listeners) {
    listener(directory);
  }
}

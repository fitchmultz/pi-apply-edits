import { dirname, join } from "node:path";
import { stagedTargetPath, stagedTraversalDirectories } from "./fs/planning.ts";

/** Only path spellings are needed; filesystem identities and mutable staging state stay with their owner. */
interface CreationPaths {
  readonly inputPath: string;
  readonly targetPath: string;
  readonly ancestorPath: string;
  readonly missingDirectories: readonly string[];
  readonly traversalDirectories: readonly string[];
}

const PATH_UUID_SHAPE = "00000000-0000-4000-8000-000000000000";

function pathBudget(): { platform: string; limit: number; margin: number } {
  if (process.platform === "darwin") {
    return { platform: "macOS", limit: 1024, margin: 32 };
  }
  if (process.platform === "linux" || process.platform === "android") {
    return {
      platform: process.platform === "android" ? "Android" : "Linux",
      limit: 4096,
      margin: 32,
    };
  }
  if (process.platform === "win32") {
    return { platform: "Windows", limit: 32767, margin: 64 };
  }
  return { platform: process.platform, limit: 1024, margin: 32 };
}

function shapedTemporaryPath(targetPath: string): string {
  return join(dirname(targetPath), `.pi-apply-edits-${process.pid}-${PATH_UUID_SHAPE}.tmp`);
}

function shapedTemporaryDirectory(targetPath: string): string {
  return `${shapedTemporaryPath(targetPath)}dir`;
}

function shapedCleanupEntry(path: string): string {
  return join(shapedTemporaryDirectory(path), "entry");
}

export function assertPlannedPathBudget(displayPath: string, candidates: readonly string[]): void {
  const budget = pathBudget();
  const windows = process.platform === "win32";
  const measure = windows
    ? (path: string): number => path.length
    : (path: string): number => Buffer.byteLength(path);
  let longest = 0;
  for (const path of candidates) {
    const length = measure(path);
    if (length > longest) {
      longest = length;
    }
  }
  const supportedMaximum = budget.limit - budget.margin - 1;
  if (longest <= supportedMaximum) {
    return;
  }
  const unit = windows ? "UTF-16 code unit" : "byte";
  const units = windows ? "UTF-16 code units" : "bytes";
  const bound = windows ? `maximum path length ${budget.limit}` : `PATH_MAX ${budget.limit}`;
  throw new Error(
    `Cannot modify ${displayPath}: planned staging and cleanup require a ${longest}-${unit} path, ` +
      `beyond the supported ${supportedMaximum} ${units} on ${budget.platform} ` +
      `(${budget.margin}-${unit} safety margin below ${bound}). ` +
      "No changes were written.",
  );
}

export function assertReplacementPathBudget(targetPath: string, displayPath: string): void {
  const temporaryDirectory = shapedTemporaryDirectory(targetPath);
  const temporary = join(temporaryDirectory, "replacement");
  const recovery = shapedTemporaryPath(targetPath);
  assertPlannedPathBudget(displayPath, [
    targetPath,
    temporaryDirectory,
    temporary,
    recovery,
    shapedCleanupEntry(temporary),
    shapedCleanupEntry(recovery),
  ]);
}

export function assertCreatePathBudget(
  plan: Omit<CreationPaths, "inputPath">,
  displayPath: string,
): void {
  if (plan.missingDirectories.length > 0) {
    const container = join(plan.ancestorPath, `.pi-apply-edits-${PATH_UUID_SHAPE}.tmpdir`);
    const staging = join(container, "publish");
    const moveCandidate = join(container, "move");
    const stagedTraversal = stagedTraversalDirectories(plan).map((path) => join(staging, path));
    assertPlannedPathBudget(displayPath, [
      plan.targetPath,
      ...plan.traversalDirectories,
      container,
      join(container, "q"),
      stagedTargetPath(staging, plan),
      ...stagedTraversal,
      moveCandidate,
      shapedCleanupEntry(moveCandidate),
      shapedCleanupEntry(plan.targetPath),
    ]);
    return;
  }
  const temporaryDirectory = shapedTemporaryDirectory(plan.targetPath);
  const temporary = join(temporaryDirectory, "create");
  assertPlannedPathBudget(displayPath, [
    plan.targetPath,
    ...plan.traversalDirectories,
    temporaryDirectory,
    temporary,
    shapedCleanupEntry(temporary),
  ]);
}

export function assertEntryDeletePathBudget(targetPath: string, displayPath: string): void {
  const retained = shapedCleanupEntry(targetPath);
  assertPlannedPathBudget(displayPath, [targetPath, retained, shapedCleanupEntry(retained)]);
}

export function assertEntryMovePathBudget(
  sourcePath: string,
  destination: CreationPaths,
  displayPath: string,
): void {
  assertEntryDeletePathBudget(sourcePath, displayPath);
  const sourceCandidate = join(shapedTemporaryDirectory(sourcePath), "move");
  const sourceProbe = shapedTemporaryPath(sourcePath);
  const destinationProbe = shapedTemporaryPath(join(destination.ancestorPath, "probe"));
  assertPlannedPathBudget(displayPath, [
    sourceCandidate,
    shapedCleanupEntry(sourceCandidate),
    sourceProbe,
    shapedCleanupEntry(sourceProbe),
    destination.targetPath,
    ...destination.traversalDirectories,
    destinationProbe,
    shapedCleanupEntry(destinationProbe),
  ]);
  if (destination.missingDirectories.length > 0) {
    assertCreatePathBudget(destination, destination.inputPath);
  }
}

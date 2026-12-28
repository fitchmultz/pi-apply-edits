import { constants, type BigIntStats } from "node:fs";
import { access, lstat, mkdir, stat } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import {
  assertFileAddress,
  nativeRealpath,
  operationPath,
  discoverProspectiveDirectory,
} from "../native-path.ts";
import type { NewFilePlan, ReadonlyNewFilePlan } from "./contracts.ts";
import {
  assertCreatedDirectoryOwner,
  assertPublishedDirectoriesCurrent,
  removeEmptyOwnedDirectory,
} from "./cleanup.ts";
import { errorMessage, isCode, throwIfAborted } from "./errors.ts";
import { assertPublicationFilesystem } from "./volume-support.ts";

/** Bind a missing target to its validated canonical ancestor and traversal preconditions. */
export async function planNewFile(
  targetPath: string,
  requireWritable = true,
): Promise<NewFilePlan> {
  const inputPath = operationPath(targetPath);
  assertFileAddress(inputPath);
  const targetName = basename(inputPath);
  const { path: parent, missing: traversedMissing } = await discoverProspectiveDirectory(
    dirname(inputPath),
  );
  if (traversedMissing.has(join(parent, targetName))) {
    throw new Error(
      `Create target is required as a traversal directory: ${inputPath}. No changes were written.`,
    );
  }
  const traversalDirectories = [...traversedMissing].filter(
    (path) => parent !== path && !parent.startsWith(`${path}${sep}`),
  );
  const traversalParents = await captureTraversalParents(
    traversalDirectories,
    traversedMissing,
    requireWritable,
    targetPath,
  );
  const ancestor = await findCreateAncestor(parent, targetPath);
  if (requireWritable) {
    await assertDirectoryWritableForPublish(ancestor.path, targetPath);
  }
  return {
    inputPath,
    targetPath: join(ancestor.path, ...ancestor.missing, targetName),
    ancestorPath: ancestor.path,
    ancestorDev: ancestor.stats.dev,
    ancestorIno: ancestor.stats.ino,
    missingDirectories: ancestor.missing,
    traversalDirectories,
    traversalParents,
  };
}

/** Validate the target's parent writability and publication support after path and planning checks. */
export async function assertNewFilePublishable(
  plan: ReadonlyNewFilePlan,
  requireLinks = false,
): Promise<void> {
  await assertDirectoryWritableForPublish(plan.ancestorPath, plan.inputPath);
  await assertPublicationFilesystem(plan.ancestorPath, plan.inputPath, requireLinks);
}

export async function assertNewFileTargetAbsent(plan: ReadonlyNewFilePlan): Promise<void> {
  try {
    await lstat(plan.targetPath);
    throw new Error(`File appeared before create: ${plan.targetPath}. No changes were written.`);
  } catch (error) {
    if (!isCode(error, "ENOENT")) {
      throw error;
    }
  }
}

/** Relative path of a planned target inside nested staging, or the target's own basename. */
export function stagedRelativePath(plan: {
  readonly targetPath: string;
  readonly missingDirectories: readonly string[];
}): string {
  return join(...plan.missingDirectories.slice(1), basename(plan.targetPath));
}

export function stagedTargetPath(
  staging: string,
  plan: { readonly targetPath: string; readonly missingDirectories: readonly string[] },
): string {
  return join(staging, stagedRelativePath(plan));
}

async function captureTraversalParents(
  paths: readonly string[],
  missing: ReadonlySet<string>,
  requireWritable: boolean,
  targetPath: string,
): Promise<Map<string, BigIntStats>> {
  const parents = new Map<string, BigIntStats>();
  for (const path of paths) {
    const parent = dirname(path);
    if (!missing.has(parent)) {
      if (requireWritable) {
        await assertDirectoryWritableForPublish(parent, targetPath);
      }
      parents.set(parent, await stat(parent, { bigint: true }));
    }
  }
  return parents;
}

async function findCreateAncestor(
  parent: string,
  targetPath: string,
): Promise<{
  readonly path: string;
  readonly stats: BigIntStats;
  readonly missing: string[];
}> {
  const missing: string[] = [];
  let current = parent;
  while (true) {
    const stats = await createParentStats(current, targetPath);
    if (!stats) {
      const next = dirname(current);
      if (next === current) {
        throw new Error(
          `Cannot create ${targetPath}: no existing parent directory. No changes were written.`,
        );
      }
      missing.unshift(basename(current));
      current = next;
      continue;
    }
    const path = await canonicalCreateAncestor(current, stats, targetPath);
    const ancestorStats = await stat(path, { bigint: true });
    if (!ancestorStats.isDirectory()) {
      throw new Error(
        `Cannot create ${targetPath}: a parent path is not a directory. No changes were written.`,
      );
    }
    return { path, stats: ancestorStats, missing };
  }
}

async function createParentStats(
  path: string,
  targetPath: string,
): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (isCode(error, "ENOENT")) {
      return;
    }
    if (isCode(error, "ENOTDIR")) {
      throw new Error(
        `Cannot create ${targetPath}: a parent path is not a directory. No changes were written.`,
        { cause: error },
      );
    }
    throw error;
  }
}

async function canonicalCreateAncestor(
  path: string,
  stats: BigIntStats,
  targetPath: string,
): Promise<string> {
  try {
    return await nativeRealpath(path);
  } catch (error) {
    if (stats.isSymbolicLink() && isCode(error, "ENOENT")) {
      throw new Error(
        `Cannot create ${targetPath}: a parent path is a dangling symbolic link. No changes were written.`,
        { cause: error },
      );
    }
    throw error;
  }
}

export async function assertDirectoryWritableForPublish(
  directoryPath: string,
  labelPath: string,
): Promise<void> {
  try {
    await access(directoryPath, constants.W_OK | constants.X_OK);
  } catch (error) {
    throw new Error(
      `Directory must be writable to publish ${labelPath} (${directoryPath}). No changes were written.`,
      { cause: error },
    );
  }
}

export async function assertNewFilePlanCurrent(plan: ReadonlyNewFilePlan): Promise<void> {
  const ancestor = await stat(plan.ancestorPath, { bigint: true });
  if (
    !ancestor.isDirectory() ||
    ancestor.dev !== plan.ancestorDev ||
    ancestor.ino !== plan.ancestorIno
  ) {
    throw new Error(
      `Create parent changed after planning ${plan.inputPath}. No changes were written.`,
    );
  }
  await assertDirectoryWritableForPublish(plan.ancestorPath, plan.inputPath);
  let current = plan.ancestorPath;
  for (const part of plan.missingDirectories) {
    current = join(current, part);
    try {
      const stats = await lstat(current, { bigint: true });
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new Error(
          `Create parent changed after planning ${plan.inputPath}. No changes were written.`,
        );
      }
    } catch (error) {
      if (isCode(error, "ENOENT")) {
        break;
      }
      throw error;
    }
  }
}

export function stagedTraversalDirectories(plan: {
  readonly ancestorPath: string;
  readonly missingDirectories: readonly string[];
  readonly traversalDirectories: readonly string[];
}): string[] {
  const first = plan.missingDirectories.at(0);
  if (first === undefined) {
    return [];
  }
  const prefix = `${join(plan.ancestorPath, first)}${sep}`;
  return plan.traversalDirectories
    .filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length));
}

/** Owns only traversal directories canceled by later `..`, and identity-checks their cleanup. */
export class TraversalDirectories {
  private readonly created = new Map<string, BigIntStats>();

  async publish(
    plans: readonly ReadonlyNewFilePlan[],
    signal?: AbortSignal,
    stagedRoot?: string,
  ): Promise<void> {
    const parents = new Map(plans.flatMap((plan) => [...plan.traversalParents]));
    for (const path of new Set(plans.flatMap((plan) => plan.traversalDirectories))) {
      if (stagedRoot !== undefined && path.startsWith(`${stagedRoot}${sep}`)) {
        continue;
      }
      await this.claim(path, parents, signal);
    }
    await assertPublishedDirectoriesCurrent(parents);
    await assertPublishedDirectoriesCurrent(this.created);
    for (const plan of plans) {
      await assertNewFilePlanCurrent(plan);
    }
  }

  private async claim(
    path: string,
    parents: ReadonlyMap<string, BigIntStats>,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    await assertPublishedDirectoriesCurrent(parents);
    await assertPublishedDirectoriesCurrent(this.created);
    let owned = true;
    try {
      await mkdir(path, { mode: 0o777 });
    } catch (error) {
      if (!isCode(error, "EEXIST")) {
        throw error;
      }
      owned = false;
    }
    const info = await lstat(path, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`Create traversal directory changed: ${path}`);
    }
    if (owned) {
      assertCreatedDirectoryOwner(info, path);
      this.created.set(path, info);
    }
  }

  async remove(): Promise<void> {
    const failures: string[] = [];
    for (const [path, stats] of [...this.created].reverse()) {
      try {
        await removeEmptyOwnedDirectory(path, stats, "Create traversal directory");
      } catch (error) {
        failures.push(`${path}: ${errorMessage(error)}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(failures.join("; "));
    }
  }
}

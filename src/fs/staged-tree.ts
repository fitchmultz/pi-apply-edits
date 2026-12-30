import type { BigIntStats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ReadonlyPlannedNewFile } from "./contracts.ts";
import { isMissingPathError, PrivateEntryChangedError } from "./errors.ts";
import { readStableFile, sameSnapshotStats } from "./observation.ts";
import { stagedRelativePath, stagedTraversalDirectories } from "./planning.ts";

interface StagedTreeView {
  readonly entries: readonly ReadonlyPlannedNewFile[];
  readonly staging: string;
  readonly consumed?: ReadonlySet<string> | undefined;
}

export type TreeInspection =
  | { readonly kind: "initial" }
  | { readonly kind: "revalidate"; readonly identities: ReadonlyMap<string, BigIntStats> };

export async function inspectPreparedTree(
  prepared: StagedTreeView,
  inspection: TreeInspection,
): Promise<Map<string, BigIntStats>> {
  return new StagedTreeInspection(prepared, inspection).run();
}

/** Owns one fail-closed inspection; no observations are shared with later publication phases. */
class StagedTreeInspection {
  private readonly prepared: StagedTreeView;
  private readonly inspection: TreeInspection;
  private readonly expected = new Map<string, Buffer>();
  private readonly expectedDirectories = new Set([""]);
  private readonly seen = new Set<string>();
  private readonly identities = new Map<string, BigIntStats>();

  constructor(prepared: StagedTreeView, inspection: TreeInspection) {
    this.prepared = prepared;
    this.inspection = inspection;
    this.planExpectedEntries();
  }

  private planExpectedEntries(): void {
    for (const { plan, bytes } of this.prepared.entries) {
      const relativePath = stagedRelativePath(plan);
      if (this.prepared.consumed?.has(relativePath) === true) {
        for (const directory of [dirname(relativePath), ...stagedTraversalDirectories(plan)]) {
          this.rememberDirectories(directory);
        }
        continue;
      }
      if (this.expected.has(relativePath)) {
        throw new Error(
          `Duplicate staged create target ${plan.inputPath}. No changes were written.`,
        );
      }
      this.expected.set(relativePath, bytes);
      for (const directory of [dirname(relativePath), ...stagedTraversalDirectories(plan)]) {
        this.rememberDirectories(directory);
      }
    }
  }

  private rememberDirectories(directory: string): void {
    let current = directory;
    while (current !== ".") {
      this.expectedDirectories.add(current);
      current = dirname(current);
    }
  }

  async run(): Promise<Map<string, BigIntStats>> {
    await this.walk(this.prepared.staging, "");
    if (
      this.seen.size !== this.expected.size ||
      (this.inspection.kind === "initial" &&
        this.identities.size !== this.expected.size + this.expectedDirectories.size) ||
      (this.inspection.kind === "revalidate" &&
        this.identities.size !== this.inspection.identities.size)
    ) {
      throw new PrivateEntryChangedError(
        "Staged create tree is incomplete. No changes were written.",
      );
    }
    return this.identities;
  }

  private assertRecordedIdentity(relativePath: string, stats: BigIntStats, message: string): void {
    if (this.inspection.kind === "revalidate") {
      const expected = this.inspection.identities.get(relativePath);
      if (!expected || !sameSnapshotStats(expected, stats)) {
        throw new PrivateEntryChangedError(message);
      }
    }
  }

  private async walk(directory: string, relativeDirectory: string): Promise<void> {
    const stats = await lstat(directory, { bigint: true });
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new PrivateEntryChangedError(
        `Staged create tree changed before publish: ${directory}. No changes were written.`,
      );
    }
    this.assertRecordedIdentity(
      relativeDirectory,
      stats,
      `Staged create entry changed before publish: ${directory}. No changes were written.`,
    );
    this.identities.set(relativeDirectory, stats);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative =
        relativeDirectory.length > 0 ? join(relativeDirectory, entry.name) : entry.name;
      await this.inspectEntry(join(directory, entry.name), relative);
    }
  }

  private async inspectEntry(path: string, relative: string): Promise<void> {
    const stats = await lstat(path, { bigint: true });
    if (stats.isSymbolicLink()) {
      throw new PrivateEntryChangedError(
        `Staged create tree contains a symbolic link: ${path}. No changes were written.`,
      );
    }
    if (stats.isDirectory()) {
      if (!this.expectedDirectories.has(relative)) {
        throw new PrivateEntryChangedError(
          `Staged create tree contains an unexpected directory: ${path}. No changes were written.`,
        );
      }
      await this.walk(path, relative);
      return;
    }
    const bytes = this.expected.get(relative);
    // Only the initial tree owns unlinked files; revalidation runs after publish linked them.
    if (!stats.isFile() || (this.inspection.kind === "initial" && stats.nlink !== 1n) || !bytes) {
      throw new PrivateEntryChangedError(
        `Staged create tree contains an unexpected entry: ${path}. No changes were written.`,
      );
    }
    const changed = `Staged create file changed before publish: ${path}. No changes were written.`;
    this.assertRecordedIdentity(relative, stats, changed);
    const current = await readStableFile(path).catch(async (error: unknown) => {
      // A verification mismatch has no underlying I/O error; an open failure can have the same
      // message, so recheck the path before treating a syscall failure as a changed entry.
      if (
        error instanceof Error &&
        error.cause === undefined &&
        error.message === `File changed while verifying ${path}`
      ) {
        throw new PrivateEntryChangedError(changed, { cause: error });
      }
      const afterFailure = await lstat(path, { bigint: true }).catch((statError: unknown) => {
        if (isMissingPathError(statError)) {
          return;
        }
        throw error;
      });
      if (!afterFailure || !afterFailure.isFile() || !sameSnapshotStats(stats, afterFailure)) {
        throw new PrivateEntryChangedError(changed, { cause: error });
      }
      throw error;
    });
    if (
      !current.stats.isFile() ||
      !sameSnapshotStats(stats, current.stats) ||
      (this.inspection.kind === "initial" && current.stats.nlink !== 1n) ||
      !current.bytes.equals(bytes)
    ) {
      throw new PrivateEntryChangedError(changed);
    }
    this.identities.set(relative, current.stats);
    this.seen.add(relative);
  }
}

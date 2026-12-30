import type { BigIntStats } from "node:fs";
import { lstat, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { assertEntryDeletePathBudget } from "../path-budget.ts";
import type { ReadonlyEntrySnapshot, ReadonlyEntryPublishHooks } from "./contracts.ts";
import {
  assertCreatedDirectoryOwner,
  rmdirOwnedPath,
  temporaryDirectoryPath,
  unlinkOwnedPath,
} from "./cleanup.ts";
import { errorMessage, isMissingPathError, PublicationError, throwIfAborted } from "./errors.ts";
import { lstatIfExists, samePublishedState, syncDirectory } from "./observation.ts";
import { assertEntryCurrent, assertEntryParentCurrent } from "./snapshot.ts";

export async function publishEntryDelete(
  entry: ReadonlyEntrySnapshot,
  signal?: AbortSignal,
  hooks?: ReadonlyEntryPublishHooks,
): Promise<string[]> {
  return new EntryDeletion(entry, signal, hooks).run();
}

type DeletionStage =
  | { readonly kind: "not-started" }
  | { readonly kind: "retained-unverified" }
  | { readonly kind: "deletion-verified" };

/** Owns the retained entry until its deletion is verified and identity-checked cleanup finishes. */
class EntryDeletion {
  private readonly entry: ReadonlyEntrySnapshot;
  private readonly signal: AbortSignal | undefined;
  private readonly hooks: ReadonlyEntryPublishHooks | undefined;
  private readonly directory: string;
  private readonly retained: string;
  private directoryStats: BigIntStats | undefined;
  private stage: DeletionStage = { kind: "not-started" };
  private retainedLocation: "recorded" | "uncertain" = "recorded";
  private readonly warnings: string[] = [];

  constructor(
    entry: ReadonlyEntrySnapshot,
    signal?: AbortSignal,
    hooks?: ReadonlyEntryPublishHooks,
  ) {
    this.entry = entry;
    this.signal = signal;
    this.hooks = hooks;
    this.directory = temporaryDirectoryPath(entry.actualPath);
    this.retained = join(this.directory, "entry");
  }

  async run(): Promise<string[]> {
    assertEntryDeletePathBudget(this.entry.actualPath, this.entry.inputPath);
    let failure: { readonly error: unknown } | undefined;
    try {
      await this.commit();
    } catch (error) {
      failure = { error };
    }
    await this.cleanup();
    if (this.stage.kind === "deletion-verified") {
      const warning = await syncDirectory(this.entry.parentPath, this.hooks?.deferParentSync);
      if (warning !== undefined) {
        this.warnings.push(warning);
      }
    }
    if (failure) {
      const location =
        this.stage.kind === "not-started"
          ? []
          : [
              this.retainedLocation === "recorded"
                ? `The removed entry may remain at ${this.retained}.`
                : "The removed entry's location is uncertain; it may remain elsewhere.",
            ];
      throw new PublicationError(
        [errorMessage(failure.error), ...location, ...this.warnings].join(" "),
        this.stage.kind === "deletion-verified" ? [this.entry.actualPath] : [],
        this.stage.kind === "retained-unverified" ? [this.entry.actualPath] : [],
        failure.error,
      );
    }
    return this.warnings;
  }

  private async commit(): Promise<void> {
    throwIfAborted(this.signal);
    await assertEntryCurrent(this.entry);
    await mkdir(this.directory, { mode: 0o700 });
    const directoryStats = await lstat(this.directory, { bigint: true });
    assertCreatedDirectoryOwner(directoryStats, this.directory);
    this.directoryStats = directoryStats;
    await this.hooks?.beforeCommit?.();
    await assertEntryCurrent(this.entry);
    throwIfAborted(this.signal);
    await rename(this.entry.actualPath, this.retained);
    this.stage = { kind: "retained-unverified" };
    const moved = await lstat(this.retained, { bigint: true }).catch((error: unknown) => {
      if (isMissingPathError(error)) {
        this.retainedLocation = "uncertain";
      }
      throw error;
    });
    await assertEntryParentCurrent(this.entry);
    if (
      !samePublishedState(this.entry.stats, moved) ||
      (await lstatIfExists(this.entry.actualPath))
    ) {
      throw new Error(
        `Deletion could not be verified; inspect ${this.entry.actualPath} and retained entry ${this.retained}.`,
      );
    }
    this.stage = { kind: "deletion-verified" };
    await this.hooks?.afterCommit?.();
    if ((await unlinkOwnedPath(this.retained, moved, "Deleted entry")).kind !== "unlinked") {
      this.retainedLocation = "uncertain";
      throw new Error(
        `Deleted entry is no longer at ${this.retained}; cleanup could not be verified.`,
      );
    }
  }

  private async cleanup(): Promise<void> {
    if (!this.directoryStats) {
      return;
    }
    try {
      await rmdirOwnedPath(this.directory, this.directoryStats, "Entry cleanup directory");
    } catch (error) {
      this.warnings.push(
        `Entry cleanup directory remains at ${this.directory}: ${errorMessage(error)}`,
      );
    }
  }
}

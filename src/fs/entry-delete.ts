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
import { errorMessage, PublicationError, throwIfAborted } from "./errors.ts";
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
  private parentSynced = false;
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
    let failure: PublicationError | undefined;
    try {
      await this.commit();
    } catch (error) {
      failure = new PublicationError(
        `${errorMessage(error)}${this.stage.kind !== "not-started" ? ` The removed entry may remain at ${this.retained}.` : ""}`,
        this.stage.kind === "deletion-verified" ? [this.entry.actualPath] : [],
        this.stage.kind === "retained-unverified" ? [this.entry.actualPath] : [],
        error,
      );
    }
    if (this.stage.kind === "deletion-verified" && !this.parentSynced) {
      await this.syncParent();
    }
    await this.cleanup(failure);
    if (failure) {
      throw failure;
    }
    return this.warnings;
  }

  private async syncParent(): Promise<void> {
    if (this.parentSynced) {
      return;
    }
    this.parentSynced = true;
    const warning = await syncDirectory(this.entry.parentPath, this.hooks?.deferParentSync);
    if (warning !== undefined) {
      this.warnings.push(warning);
    }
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
    const moved = await lstat(this.retained, { bigint: true });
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
      throw new Error(
        `Deleted entry is no longer at ${this.retained}; cleanup could not be verified.`,
      );
    }
    await this.syncParent();
  }

  private async cleanup(failure?: {
    readonly message: string;
    readonly modifiedFiles: readonly string[];
    readonly uncertainFiles: readonly string[];
  }): Promise<void> {
    if (!this.directoryStats) {
      return;
    }
    try {
      await rmdirOwnedPath(this.directory, this.directoryStats, "Entry cleanup directory");
    } catch (error) {
      const message = `Entry cleanup directory remains at ${this.directory}: ${errorMessage(error)}`;
      if (failure) {
        throw new PublicationError(
          `${failure.message} ${message}`,
          failure.modifiedFiles,
          failure.uncertainFiles,
          failure,
        );
      }
      this.warnings.push(message);
    }
  }
}

import type { BigIntStats } from "node:fs";
import { link, lstat, open } from "node:fs/promises";
import type {
  FileState,
  ReadonlyNewFilePublishHooks,
  ReadonlyPlannedNewFile,
  ReplacementSupport,
} from "./contracts.ts";
import { assertPublishedDirectoriesCurrent, unlinkOwnedPath } from "./cleanup.ts";
import {
  errorMessage,
  fallbackAllowed,
  isCode,
  PublicationError,
  throwIfAborted,
} from "./errors.ts";
import {
  assertPreparedFileCurrent,
  readStableFile,
  readStableRegularEntry,
  sameIdentity,
  sameLinkedSnapshot,
  samePreservedMetadata,
  samePublishedState,
  sameSnapshotStats,
} from "./observation.ts";
import { movePreparedCandidate } from "./platform.ts";

export interface NestedFileDestination {
  readonly stagedTarget: string;
  readonly target: string;
  readonly stagedIdentity: BigIntStats | undefined;
  readonly directories: ReadonlyMap<string, BigIntStats>;
  readonly hooks?: ReadonlyNewFilePublishHooks | undefined;
  readonly rememberStaging: (stats: BigIntStats) => void;
  readonly consumeStaging?: (() => void | Promise<void>) | undefined;
  readonly refreshStagingDirectory?: (() => Promise<void>) | undefined;
  readonly warn: (message: string) => void;
}

export async function publishNestedFile(
  entry: ReadonlyPlannedNewFile,
  destination: NestedFileDestination,
  support: ReplacementSupport,
  signal?: AbortSignal,
): Promise<void> {
  await new NestedFilePublication(entry, destination, support, signal).run();
}

type NestedFileStrategy =
  | { readonly kind: "link" }
  | { readonly kind: "move-from-staged"; readonly identity: BigIntStats }
  | { readonly kind: "copy"; readonly copied: BigIntStats };

/** Owns one staged file's link/move/copy transition and its identity-checked rollback. */
class NestedFilePublication {
  private readonly entry: ReadonlyPlannedNewFile;
  private readonly destination: NestedFileDestination;
  private readonly support: ReplacementSupport;
  private readonly signal: AbortSignal | undefined;
  private strategy: NestedFileStrategy = { kind: "link" };
  private copyHandle: Awaited<ReturnType<typeof open>> | undefined;
  private evidence: "unpublished" | "unverified" | "verified" = "unpublished";

  constructor(
    entry: ReadonlyPlannedNewFile,
    destination: NestedFileDestination,
    support: ReplacementSupport,
    signal?: AbortSignal,
  ) {
    this.entry = entry;
    this.destination = destination;
    this.support = support;
    this.signal = signal;
  }

  async run(): Promise<void> {
    try {
      await this.destination.hooks?.beforeFilePublish?.({
        temporary: this.destination.stagedTarget,
        target: this.destination.target,
      });
      await assertPreparedFileCurrent(
        this.destination.stagedTarget,
        this.destination.stagedIdentity,
        this.entry.bytes,
        "Staged create file",
      );
      await assertPublishedDirectoriesCurrent(this.destination.directories);
      throwIfAborted(this.signal);
      await this.publishCandidate();
      await this.destination.hooks?.afterFilePublish?.({ target: this.destination.target });
      await this.verify();
    } catch (error) {
      if (this.copyHandle) {
        await this.closeCopyHandle().catch(() => {
          // Preserve publication failure and the target's verified/uncertain receipt.
        });
      }
      throw new PublicationError(
        errorMessage(error),
        this.evidence === "verified" ? [this.destination.target] : [],
        this.evidence === "unverified" ? [this.destination.target] : [],
        error,
      );
    }
  }

  private async publishCandidate(): Promise<void> {
    if (this.support.supported && this.support.strategy === "exchange") {
      await this.publishAtomicMove();
    } else {
      await this.publishLinkOrCopy();
    }
  }

  private async publishAtomicMove(): Promise<void> {
    const identity = this.destination.stagedIdentity;
    if (!identity) {
      throw new Error(
        `Staged create file identity was not recorded: ${this.destination.stagedTarget}. No changes were written.`,
      );
    }
    this.strategy = { kind: "move-from-staged", identity };
    const moved = await movePreparedCandidate(
      this.destination.stagedTarget,
      this.destination.target,
      identity,
    );
    if (moved.kind === "uncertain") {
      this.evidence = "unverified";
      throw moved.error;
    }
    if (moved.kind === "not-published") {
      throw moved.error;
    }
    this.evidence = "unverified";
  }

  private async publishLinkOrCopy(): Promise<void> {
    try {
      throwIfAborted(this.signal);
      await link(this.destination.stagedTarget, this.destination.target);
      this.evidence = "unverified";
    } catch (error) {
      if (isCode(error, "EEXIST")) {
        throw new Error(`File appeared before create: ${this.destination.target}.`, {
          cause: error,
        });
      }
      if (!fallbackAllowed(error)) {
        throw error;
      }
      await this.publishCopy();
    }
  }

  private async publishCopy(): Promise<void> {
    await assertPublishedDirectoriesCurrent(this.destination.directories);
    throwIfAborted(this.signal);
    const handle = await open(this.destination.target, "wx", 0o666);
    this.copyHandle = handle;
    this.evidence = "unverified";
    const opened = await handle.stat({ bigint: true });
    const pathStats = await lstat(this.destination.target, { bigint: true });
    if (!pathStats.isFile() || pathStats.isSymbolicLink() || !sameIdentity(opened, pathStats)) {
      throw new Error(`Created file path changed during publication: ${this.destination.target}.`);
    }
    try {
      await assertPublishedDirectoriesCurrent(this.destination.directories);
      throwIfAborted(this.signal);
    } catch (error) {
      try {
        const outcome = await unlinkOwnedPath(
          this.destination.target,
          opened,
          "Escaped fallback create file",
        );
        if (outcome.kind !== "unlinked") {
          throw new Error(
            `Fallback create file location changed before cleanup: ${this.destination.target}.`,
            { cause: error },
          );
        }
        this.evidence = "unpublished";
      } catch (cleanupError) {
        throw new Error(
          `${errorMessage(error)} Cleanup was incomplete: ${errorMessage(cleanupError)}`,
          { cause: cleanupError },
        );
      } finally {
        await this.closeCopyHandle();
      }
      throw error;
    }
    try {
      await handle.writeFile(this.entry.bytes, { signal: this.signal });
    } catch (error) {
      await this.removeIncompleteCopy(handle, opened, error);
      throw error;
    }
    await handle.sync();
    const copied = await handle.stat({ bigint: true });
    await this.closeCopyHandle();
    this.strategy = { kind: "copy", copied };
    const state = await readStableRegularEntry(this.destination.target);
    if (!samePublishedState(copied, state.stats) || !state.bytes.equals(this.entry.bytes)) {
      throw new Error(`Created file changed during publication: ${this.destination.target}.`);
    }
    this.destination.warn(
      `Atomic hard-link publication was unavailable for ${this.destination.target}; exclusive create fallback was used.`,
    );
  }

  private async closeCopyHandle(): Promise<void> {
    await this.copyHandle?.close();
    this.copyHandle = undefined;
  }

  private async removeIncompleteCopy(
    handle: Awaited<ReturnType<typeof open>>,
    opened: BigIntStats,
    failure: unknown,
  ): Promise<void> {
    const target = this.destination.target;
    try {
      const afterWrite = await handle.stat({ bigint: true });
      const pathStats = await lstat(target, { bigint: true });
      if (
        !sameIdentity(opened, afterWrite) ||
        !samePreservedMetadata(opened, afterWrite) ||
        afterWrite.nlink !== 1n ||
        !sameSnapshotStats(afterWrite, pathStats)
      ) {
        throw new Error(`Fallback create file changed before cleanup: ${target}.`);
      }
      await this.closeCopyHandle();
      const state = await readStableRegularEntry(target);
      if (
        !samePublishedState(afterWrite, state.stats) ||
        state.bytes.length > this.entry.bytes.length ||
        !this.entry.bytes.subarray(0, state.bytes.length).equals(state.bytes)
      ) {
        throw new Error(`Fallback create file changed before cleanup: ${target}.`);
      }
      const outcome = await unlinkOwnedPath(
        target,
        afterWrite,
        "Incomplete fallback create file",
        state,
      );
      if (outcome.kind !== "unlinked") {
        throw new Error(`Fallback create file location changed before cleanup: ${target}.`);
      }
      this.evidence = "unpublished";
    } catch (cleanupError) {
      throw new Error(
        `${errorMessage(failure)} Cleanup was incomplete: ${errorMessage(cleanupError)}`,
        { cause: cleanupError },
      );
    }
  }

  private async verify(): Promise<void> {
    const state = await readStableRegularEntry(this.destination.target);
    if (!state.bytes.equals(this.entry.bytes)) {
      throw new Error(`Created file changed during publication: ${this.destination.target}.`);
    }
    if (this.strategy.kind === "link") {
      const staged = await lstat(this.destination.stagedTarget, { bigint: true });
      if (
        !this.destination.stagedIdentity ||
        !sameLinkedSnapshot(this.destination.stagedIdentity, state.stats) ||
        !staged.isFile() ||
        staged.isSymbolicLink() ||
        !sameSnapshotStats(state.stats, staged)
      ) {
        throw new Error(
          `Staged create file changed during publication: ${this.destination.stagedTarget}.`,
        );
      }
      this.destination.rememberStaging(staged);
    } else if (
      !samePublishedState(
        this.strategy.kind === "copy" ? this.strategy.copied : this.strategy.identity,
        state.stats,
      )
    ) {
      throw new Error(`Created file changed during publication: ${this.destination.target}.`);
    }
    try {
      await assertPublishedDirectoriesCurrent(this.destination.directories);
    } catch (error) {
      if (this.strategy.kind !== "copy") {
        await this.rollback(state, error);
      }
      throw error;
    }
    if (this.strategy.kind === "move-from-staged") {
      await this.destination.consumeStaging?.();
    }
    this.evidence = "verified";
  }

  private async rollback(state: FileState, failure: unknown): Promise<void> {
    const { stats } = state;
    try {
      if (this.strategy.kind === "move-from-staged") {
        const currentTarget = await lstat(this.destination.target, { bigint: true });
        if (!sameSnapshotStats(currentTarget, stats)) {
          throw new Error(`Created file changed before rollback: ${this.destination.target}.`);
        }
        const restoredMove = await movePreparedCandidate(
          this.destination.target,
          this.destination.stagedTarget,
          stats,
        );
        if (restoredMove.kind === "uncertain") {
          throw restoredMove.error;
        }
        if (restoredMove.kind === "not-published") {
          throw restoredMove.error;
        }
        const restored = await readStableFile(this.destination.stagedTarget);
        if (
          !samePublishedState(restored.stats, stats) ||
          !restored.bytes.equals(this.entry.bytes)
        ) {
          throw new Error(
            `Staged create file changed during rollback: ${this.destination.stagedTarget}.`,
          );
        }
        this.destination.rememberStaging(restored.stats);
        await this.destination.refreshStagingDirectory?.();
      } else {
        const outcome = await unlinkOwnedPath(
          this.destination.target,
          stats,
          "Escaped create file",
          state,
        );
        if (outcome.kind !== "unlinked") {
          throw new Error(
            `Created file location changed before cleanup: ${this.destination.target}.`,
          );
        }
        const restored = await readStableFile(this.destination.stagedTarget);
        if (
          !this.destination.stagedIdentity ||
          !samePublishedState(this.destination.stagedIdentity, restored.stats) ||
          !restored.bytes.equals(this.entry.bytes)
        ) {
          throw new Error(
            `Staged create file changed during rollback: ${this.destination.stagedTarget}.`,
          );
        }
        this.destination.rememberStaging(restored.stats);
      }
      this.evidence = "unpublished";
    } catch (cleanupError) {
      throw new Error(
        `${errorMessage(failure)} Cleanup was incomplete: ${errorMessage(cleanupError)}`,
        { cause: cleanupError },
      );
    }
  }
}

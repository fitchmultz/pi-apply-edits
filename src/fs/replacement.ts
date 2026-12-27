import { constants, type BigIntStats } from "node:fs";
import { link, lstat, mkdir, open, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  FileState,
  PreparedReplacement,
  ReadonlyFileSnapshot,
  ReadonlyReplacementPublishHooks,
  ReplacementSupport,
} from "./contracts.ts";
import {
  assertCreatedDirectoryOwner,
  rmdirOwnedPath,
  temporaryDirectoryPath,
  temporaryPath,
  unlinkOwnedPath,
} from "./cleanup.ts";
import {
  AtomicMoveUncertainError,
  errorMessage,
  PrivateEntryChangedError,
  PublicationError,
  throwIfAborted,
} from "./errors.ts";
import {
  assertPreparedFileCurrent,
  readStableFile,
  sameIdentity,
  samePreservedMetadata,
  samePublishedState,
  sameSnapshotStats,
  syncDirectory,
} from "./observation.ts";
import {
  assertNoLinuxCapabilities,
  clonePrivateFile,
  exchangePreparedFiles,
  movePreparedFileNoReplace,
  replacementSupportInfo,
} from "./platform.ts";
import {
  androidMetadataForSnapshot,
  assertLinkedTargetCurrent,
  assertSafeToReplace,
  assertSnapshotCurrent,
} from "./snapshot.ts";

export async function publishReplacement(
  snapshot: ReadonlyFileSnapshot,
  bytes: Buffer,
  signal?: AbortSignal,
  hooks?: ReadonlyReplacementPublishHooks,
): Promise<string[]> {
  const prepared = await prepareReplacement(snapshot, bytes, signal, hooks);
  return prepared.publish();
}

export async function prepareReplacement(
  snapshot: ReadonlyFileSnapshot,
  bytes: Buffer,
  signal?: AbortSignal,
  hooks?: ReadonlyReplacementPublishHooks,
): Promise<PreparedReplacement> {
  await assertSafeToReplace(snapshot, signal);
  const support = await replacementSupportInfo();
  if (!support.supported) {
    throw new Error(`${support.reason}. No changes were written.`);
  }
  return new ReplacementPublication(snapshot, bytes, signal, hooks).stage(support.strategy);
}

type ReplacementStrategy = Extract<ReplacementSupport, { supported: true }>["strategy"];

/** Keep cleanup evidence separate from a speculative error whose turn may never arrive. */
export class ReplacementPublicationError extends PublicationError {
  readonly warnings: readonly string[];
  readonly cleanupFailures: readonly string[];

  constructor(
    message: string,
    modifiedFiles: readonly string[],
    uncertainFiles: readonly string[],
    cause: unknown,
    details: { readonly warnings: readonly string[]; readonly cleanupFailures: readonly string[] },
  ) {
    super(message, modifiedFiles, uncertainFiles, cause);
    this.warnings = details.warnings;
    this.cleanupFailures = details.cleanupFailures;
  }
}

type CommitEvidence =
  | { readonly kind: "not-issued"; readonly recovery: BigIntStats | undefined }
  | { readonly kind: "issued-unverified" }
  | { readonly kind: "target-verified-recovery-conflict" }
  | { readonly kind: "versions-verified"; readonly recovery: FileState };

/** Owns the private replacement, recovery link, and truthful commit/cleanup receipt. */
class ReplacementPublication {
  private readonly snapshot: ReadonlyFileSnapshot;
  private readonly bytes: Buffer;
  private readonly signal: AbortSignal | undefined;
  private readonly hooks: ReadonlyReplacementPublishHooks | undefined;
  private readonly directory: string;
  private readonly temporaryDirectory: string;
  private readonly temporary: string;
  private readonly recovery: string;
  private handle: Awaited<ReturnType<typeof open>> | undefined;
  private temporaryStats: BigIntStats | undefined;
  private temporaryIdentity: BigIntStats | undefined;
  private temporaryDirectoryStats: BigIntStats | undefined;
  private commitEvidence: CommitEvidence = { kind: "not-issued", recovery: undefined };
  private temporaryCleanupFailed = false;
  private readonly warnings: string[] = [];

  constructor(
    snapshot: ReadonlyFileSnapshot,
    bytes: Buffer,
    signal?: AbortSignal,
    hooks?: ReadonlyReplacementPublishHooks,
  ) {
    this.snapshot = snapshot;
    this.bytes = bytes;
    this.signal = signal;
    this.hooks = hooks;
    this.directory = dirname(snapshot.actualPath);
    this.temporaryDirectory = temporaryDirectoryPath(snapshot.actualPath);
    this.temporary = join(this.temporaryDirectory, "replacement");
    this.recovery = temporaryPath(snapshot.actualPath);
  }

  async stage(strategy: ReplacementStrategy): Promise<PreparedReplacement> {
    try {
      await this.prepare();
    } catch (error) {
      await this.cleanupPrivateFiles(error);
      throw this.receipt(errorMessage(error), error);
    }
    let consumed = false;
    return {
      publish: async () => {
        if (consumed) {
          throw new Error("Replacement preparation was already consumed");
        }
        consumed = true;
        return this.publish(strategy);
      },
      discard: async () => {
        if (!consumed) {
          consumed = true;
          await this.cleanupPrivateFiles(undefined);
        }
      },
    };
  }

  private async publish(strategy: ReplacementStrategy): Promise<string[]> {
    let failure: unknown;
    let failed = false;
    try {
      await this.validatePrepared();
      if (strategy === "exchange") {
        await this.commitExchange();
      } else {
        await this.commitRename();
      }
      const verified = await this.verifyCommit();
      this.commitEvidence = verified;
      await this.cleanupRecovery(verified.recovery);
    } catch (error) {
      failure = error;
      failed = true;
    }
    // A recovery conflict can fail the batch after the target was verified committed.
    if (!failed || this.targetVerified()) {
      const warning = await syncDirectory(this.directory, this.hooks?.deferParentSync);
      if (warning !== undefined) {
        this.warnings.push(warning);
      }
    }
    await this.cleanupPrivateFiles(failure);
    if (failed) {
      throw this.receipt(errorMessage(failure), failure);
    }
    return this.warnings;
  }

  private targetVerified(): boolean {
    return (
      this.commitEvidence.kind === "versions-verified" ||
      this.commitEvidence.kind === "target-verified-recovery-conflict"
    );
  }

  private receipt(
    message: string,
    cause: unknown,
    cleanupFailures: readonly string[] = [],
  ): ReplacementPublicationError {
    const details = { warnings: this.warnings, cleanupFailures };
    switch (this.commitEvidence.kind) {
      case "not-issued":
        return new ReplacementPublicationError(message, [], [], cause, details);
      case "issued-unverified":
        return new ReplacementPublicationError(
          message,
          [],
          [this.snapshot.actualPath],
          cause,
          details,
        );
      case "target-verified-recovery-conflict":
      case "versions-verified":
        return new ReplacementPublicationError(
          message,
          [this.snapshot.actualPath],
          [],
          cause,
          details,
        );
      default: {
        const exhaustive: never = this.commitEvidence;
        return exhaustive;
      }
    }
  }

  private async prepare(): Promise<void> {
    try {
      await mkdir(this.temporaryDirectory, { mode: 0o700 });
      const created = await lstat(this.temporaryDirectory, { bigint: true });
      assertCreatedDirectoryOwner(created, this.temporaryDirectory);
      this.temporaryDirectoryStats = created;
      await clonePrivateFile(
        this.snapshot.actualPath,
        {
          path: this.temporary,
          own: (identity) => {
            this.temporaryIdentity = identity;
          },
        },
        this.signal,
        androidMetadataForSnapshot(this.snapshot),
      );
    } catch (error) {
      throwIfAborted(this.signal);
      throw new Error(
        `Could not prepare an atomic metadata-preserving replacement for ${this.snapshot.inputPath}: ${errorMessage(error)}. No changes were written.`,
        { cause: error },
      );
    }
    this.handle = await open(this.temporary, constants.O_RDWR | constants.O_NOFOLLOW);
    const cloned = await this.handle.stat({ bigint: true });
    if (!this.temporaryIdentity || !sameIdentity(this.temporaryIdentity, cloned)) {
      throw new PrivateEntryChangedError(
        `Temporary replacement changed identity while preparing ${this.snapshot.inputPath}. No changes were written.`,
      );
    }
    if (
      !cloned.isFile() ||
      cloned.nlink !== 1n ||
      !samePreservedMetadata(this.snapshot.stats, cloned)
    ) {
      throw new Error(
        `Could not preserve file metadata for ${this.snapshot.inputPath}. No changes were written.`,
      );
    }
    await this.handle.truncate(0);
    await this.handle.writeFile(this.bytes, { signal: this.signal });
    await this.handle.sync();
    this.temporaryStats = await this.handle.stat({ bigint: true });
    if (!samePreservedMetadata(this.snapshot.stats, this.temporaryStats)) {
      throw new Error(
        `File metadata changed while preparing ${this.snapshot.inputPath}. No changes were written.`,
      );
    }
    if (process.platform === "linux") {
      await assertNoLinuxCapabilities(this.temporary, this.signal, this.handle.fd);
    }
    await this.handle.close();
    this.handle = undefined;
  }

  private async validatePrepared(): Promise<void> {
    throwIfAborted(this.signal);
    const current = await lstat(this.temporary, { bigint: true });
    if (!this.temporaryStats || !sameSnapshotStats(this.temporaryStats, current)) {
      throw new Error(
        `Temporary file changed before commit: ${this.temporary}. No changes were written.`,
      );
    }
    await assertSnapshotCurrent(this.snapshot);
    throwIfAborted(this.signal);
  }

  private async commitExchange(): Promise<void> {
    const prepared = this.temporaryStats;
    if (!prepared) {
      throw new Error("Temporary replacement identity was not recorded");
    }
    await this.hooks?.beforeRename?.({
      target: this.snapshot.actualPath,
      temporary: this.temporary,
    });
    throwIfAborted(this.signal);
    await assertPreparedFileCurrent(this.temporary, prepared, this.bytes, "Temporary replacement");
    await assertSnapshotCurrent(this.snapshot);
    throwIfAborted(this.signal);
    try {
      await this.exchangeAndRetain(prepared);
    } catch (error) {
      if (
        this.commitEvidence.kind === "issued-unverified" ||
        error instanceof AtomicMoveUncertainError
      ) {
        this.commitEvidence = { kind: "issued-unverified" };
        throw new AtomicMoveUncertainError(
          `Atomic replacement or recovery retention could not be verified. Commit status is uncertain; inspect ${this.snapshot.actualPath}, ${this.temporary}, and ${this.recovery}. Cause: ${errorMessage(error)}`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  private async exchangeAndRetain(prepared: BigIntStats): Promise<void> {
    const exchanged = await exchangePreparedFiles(
      this.temporary,
      this.snapshot.actualPath,
      prepared,
      this.snapshot.stats,
    );
    if (exchanged.kind === "uncertain") {
      throw exchanged.error;
    }
    if (exchanged.kind === "not-published") {
      throw exchanged.cause ?? new Error("Atomic exchange was not published");
    }
    this.commitEvidence = { kind: "issued-unverified" };
    const retained = await movePreparedFileNoReplace(
      this.temporary,
      this.recovery,
      this.snapshot.stats,
    );
    if (retained.kind === "uncertain") {
      throw retained.error;
    }
    if (retained.kind === "not-published") {
      throw (
        retained.cause ??
        new Error(`Recovery path appeared during atomic replacement: ${this.recovery}`)
      );
    }
  }

  private async commitRename(): Promise<void> {
    // ponytail: Node has no portable compare-and-swap rename. Recovery protects in-place
    // external writes; upgrade to platform exchange if atomic-replacement races are observed.
    await link(this.snapshot.actualPath, this.recovery);
    this.commitEvidence = { kind: "not-issued", recovery: this.snapshot.stats };
    const baseline = await assertLinkedTargetCurrent(this.snapshot);
    await this.hooks?.beforeRename?.({
      target: this.snapshot.actualPath,
      temporary: this.temporary,
    });
    throwIfAborted(this.signal);
    await assertPreparedFileCurrent(
      this.temporary,
      this.temporaryStats,
      this.bytes,
      "Temporary replacement",
    );
    await assertLinkedTargetCurrent(this.snapshot, baseline);
    throwIfAborted(this.signal);
    await rename(this.temporary, this.snapshot.actualPath);
    this.commitEvidence = { kind: "issued-unverified" };
  }

  private async readCommittedVersions(): Promise<{
    readonly baseline: BigIntStats;
    readonly recovery: FileState;
    readonly target: FileState;
  }> {
    try {
      // Linking/renaming change ctime; subsequent changes belong to external writers.
      const baseline = await lstat(this.recovery, { bigint: true });
      await this.hooks?.afterRename?.({
        target: this.snapshot.actualPath,
        recovery: this.recovery,
      });
      const recovery = await readStableFile(this.recovery);
      const target = await readStableFile(this.snapshot.actualPath);
      return { baseline, recovery, target };
    } catch (error) {
      throw new Error(
        `Atomic replacement reached ${this.snapshot.inputPath}, but verification failed. Commit status is uncertain; inspect the target and recovery path ${this.recovery}. Cause: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }

  private async verifyCommit(): Promise<Extract<CommitEvidence, { kind: "versions-verified" }>> {
    const versions = await this.readCommittedVersions();
    const targetMatches =
      this.temporaryStats !== undefined &&
      samePublishedState(this.temporaryStats, versions.target.stats) &&
      versions.target.bytes.equals(this.bytes);
    if (
      !samePublishedState(this.snapshot.stats, versions.recovery.stats) ||
      !sameSnapshotStats(versions.baseline, versions.recovery.stats) ||
      !versions.recovery.bytes.equals(this.snapshot.bytes)
    ) {
      if (targetMatches) {
        this.commitEvidence = { kind: "target-verified-recovery-conflict" };
      }
      await this.reportConflict(targetMatches);
    }
    if (!targetMatches) {
      throw new Error(
        `File changed immediately after commit: ${this.snapshot.inputPath}. The external content was kept, and the pre-edit content remains at ${this.recovery}. Retry after inspecting both files.`,
      );
    }
    return { kind: "versions-verified", recovery: versions.recovery };
  }

  private async reportConflict(targetMatches: boolean): Promise<never> {
    try {
      await this.hooks?.beforeConflictReturn?.({
        target: this.snapshot.actualPath,
        recovery: this.recovery,
      });
    } catch (error) {
      throw new Error(
        `File conflict handling failed for ${this.snapshot.inputPath}. Commit status is uncertain; inspect the target and recovery path ${this.recovery}. Cause: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    throw new Error(
      `File versions changed during commit: ${this.snapshot.inputPath}. ${targetMatches ? "The edit was published to the target" : "The edit was published, then the target changed externally"}; no automatic rollback was attempted. The earlier content, changed externally during commit, remains at ${this.recovery}. Inspect both files before retrying.`,
    );
  }

  private async cleanupRecovery(retained: FileState): Promise<void> {
    try {
      await this.hooks?.beforeRecoveryCleanup?.({
        target: this.snapshot.actualPath,
        recovery: this.recovery,
      });
    } catch (error) {
      throw new Error(
        `The edit was verified committed to ${this.snapshot.inputPath}, but recovery cleanup did not run. The previous content remains at ${this.recovery}. Cause: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    try {
      const outcome = await unlinkOwnedPath(
        this.recovery,
        retained.stats,
        "Recovery link",
        retained,
        this.temporaryDirectoryStats && {
          path: this.temporaryDirectory,
          stats: this.temporaryDirectoryStats,
          onRejected: (reason) => {
            this.temporaryDirectoryStats = undefined;
            this.warnings.push(
              `The edit was committed, but the temporary directory was left untouched: ${reason}`,
            );
          },
        },
      );
      if (outcome.kind !== "unlinked") {
        this.warnings.push(
          `The edit was committed, but the pre-edit recovery link is no longer at ${this.recovery}; its location is uncertain and the previous content may remain elsewhere.`,
        );
      }
    } catch (error) {
      // A deliberately preserved recovery file owns its container now.
      this.temporaryCleanupFailed = error instanceof PrivateEntryChangedError;
      this.warnings.push(
        `The edit was committed, but recovery cleanup failed and its final state is unknown; the previous content may remain at ${this.recovery} or elsewhere, or only leftover temporary directories may remain: ${errorMessage(error)}`,
      );
    }
  }

  private async cleanupPrivateFiles(failure: unknown): Promise<void> {
    await this.handle?.close().catch(() => {
      // Descriptor-close failure must not replace the publication and identity-cleanup outcome.
    });
    const failures = await this.cleanupUnpublishedContent();
    const directoryFailure = await this.removeTemporaryDirectory();
    if (directoryFailure !== undefined) {
      if (this.commitEvidence.kind === "versions-verified") {
        this.warnings.push(directoryFailure);
      } else {
        failures.push(directoryFailure);
      }
    }
    if (failures.length > 0) {
      throw this.receipt(
        `${failure === undefined ? "" : `${errorMessage(failure)} `}Cleanup was incomplete: ${failures.join("; ")}`,
        failure,
        failures,
      );
    }
  }

  private async cleanupUnpublishedContent(): Promise<string[]> {
    const failures: string[] = [];
    if (this.commitEvidence.kind === "not-issued") {
      const message = await this.removeTemporary();
      if (message !== undefined) {
        failures.push(message);
      }
      const recovery = this.commitEvidence.recovery;
      if (recovery !== undefined) {
        const recoveryMessage = await this.removeUncommittedRecovery(recovery);
        if (recoveryMessage !== undefined) {
          failures.push(recoveryMessage);
        }
      }
    }
    return failures;
  }

  private async removeTemporary(): Promise<string | undefined> {
    try {
      const outcome = await unlinkOwnedPath(
        this.temporary,
        this.temporaryIdentity,
        "Temporary replacement",
      );
      if (outcome.kind !== "unlinked" && this.temporaryIdentity) {
        return `the temporary replacement is no longer at ${this.temporary}; its location is uncertain and its content may remain elsewhere`;
      }
    } catch (error) {
      this.temporaryCleanupFailed = true;
      return `the temporary replacement's cleanup failed and its final state is unknown; it may remain at ${this.temporary} or elsewhere, or only leftover temporary directories may remain: ${errorMessage(error)}`;
    }
    return;
  }

  private async removeUncommittedRecovery(identity: BigIntStats): Promise<string | undefined> {
    try {
      const outcome = await unlinkOwnedPath(this.recovery, identity, "Recovery link");
      if (outcome.kind !== "unlinked") {
        return `the pre-edit recovery link is no longer at ${this.recovery}; its location is uncertain and the target may remain hard-linked to it`;
      }
    } catch (error) {
      return `the pre-edit recovery link's cleanup failed and its final state is unknown; it may remain at ${this.recovery} or elsewhere, possibly hard-linked to the target, or only leftover temporary directories may remain: ${errorMessage(error)}`;
    }
    return;
  }

  private async removeTemporaryDirectory(): Promise<string | undefined> {
    if (!this.temporaryDirectoryStats || this.temporaryCleanupFailed) {
      return;
    }
    try {
      await rmdirOwnedPath(
        this.temporaryDirectory,
        this.temporaryDirectoryStats,
        "Temporary directory",
      );
    } catch (error) {
      return `Temporary directory remains at ${this.temporaryDirectory}: ${errorMessage(error)}`;
    }
    return;
  }
}

import type { BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { ReadonlyNewFilePlan } from "./contracts.ts";
import { unlinkIncompleteCreate, unlinkOwnedPath, type CleanupOutcome } from "./cleanup.ts";
import { errorMessage, isCode, throwIfAborted } from "./errors.ts";
import { readStableRegularEntry, samePublishedState, sameSnapshotStats } from "./observation.ts";
import { assertNewFilePlanCurrent } from "./planning.ts";

export type ExclusiveCreateOutcome =
  | { readonly kind: "verified" }
  | { readonly kind: "before-visible-failure"; readonly error: unknown }
  | {
      readonly kind: "visible-unverified-failure";
      readonly sourceCleanup: "eligible" | "retain";
      readonly error: unknown;
    };

type ExclusiveTarget =
  | { readonly kind: "not-visible" }
  | {
      readonly kind: "visible";
      /** The created inode once known; absent if the post-open stat failed. */
      readonly identity: BigIntStats | undefined;
      readonly writing: boolean;
    }
  | { readonly kind: "visible-preserved" }
  | { readonly kind: "content-verified"; readonly path: string }
  | { readonly kind: "location-unknown" };

/** Owns the exclusive-create descriptor and incomplete-file recovery when hard linking is unavailable. */
export async function publishExclusiveCreate(
  plan: ReadonlyNewFilePlan,
  bytes: Buffer,
  temporary: string | undefined,
  signal?: AbortSignal,
): Promise<ExclusiveCreateOutcome> {
  return new ExclusiveCreation(plan, bytes, temporary, signal).run();
}

class ExclusiveCreation {
  private readonly plan: ReadonlyNewFilePlan;
  private readonly bytes: Buffer;
  private readonly temporary: string | undefined;
  private readonly signal: AbortSignal | undefined;
  private handle: Awaited<ReturnType<typeof open>> | undefined;
  private target: ExclusiveTarget = { kind: "not-visible" };

  constructor(
    plan: ReadonlyNewFilePlan,
    bytes: Buffer,
    temporary: string | undefined,
    signal?: AbortSignal,
  ) {
    this.plan = plan;
    this.bytes = bytes;
    this.temporary = temporary;
    this.signal = signal;
  }

  async run(): Promise<ExclusiveCreateOutcome> {
    try {
      await this.create();
      return { kind: "verified" };
    } catch (error) {
      let failure: unknown;
      try {
        await this.recoverFailure(error);
        failure = error;
      } catch (recoveryError) {
        failure = recoveryError;
      } finally {
        await this.handle?.close().catch(() => {
          // Preserve the write and identity-checked cleanup outcome.
        });
      }
      return this.failureOutcome(failure);
    }
  }

  private failureOutcome(error: unknown): ExclusiveCreateOutcome {
    switch (this.target.kind) {
      case "not-visible":
        return { kind: "before-visible-failure", error };
      case "visible":
      case "visible-preserved":
      case "location-unknown":
        return { kind: "visible-unverified-failure", sourceCleanup: "eligible", error };
      case "content-verified":
        return { kind: "visible-unverified-failure", sourceCleanup: "retain", error };
    }
  }

  private async create(): Promise<void> {
    const target = this.plan.targetPath;
    await assertNewFilePlanCurrent(this.plan);
    throwIfAborted(this.signal);
    this.handle = await open(target, "wx", 0o666);
    this.target = { kind: "visible", identity: undefined, writing: false };
    const targetStats = await this.handle.stat({ bigint: true });
    this.target = { kind: "visible", identity: targetStats, writing: false };
    const pathStats = await lstat(target, { bigint: true });
    if (
      !pathStats.isFile() ||
      pathStats.isSymbolicLink() ||
      !sameSnapshotStats(targetStats, pathStats)
    ) {
      this.target = { kind: "visible-preserved" };
      throw new Error(`Created file path changed during publication: ${target}.`);
    }
    await assertNewFilePlanCurrent(this.plan);
    throwIfAborted(this.signal);
    this.target = { kind: "visible", identity: targetStats, writing: true };
    await this.handle.writeFile(this.bytes, { signal: this.signal });
    this.target = { kind: "visible-preserved" };
    await this.handle.sync();
    const copied = await this.handle.stat({ bigint: true });
    await this.handle.close();
    this.handle = undefined;
    const state = await readStableRegularEntry(target);
    if (!samePublishedState(copied, state.stats) || !state.bytes.equals(this.bytes)) {
      throw new Error(`Created file changed during publication: ${target}.`);
    }
    this.target = { kind: "content-verified", path: target };
    try {
      await assertNewFilePlanCurrent(this.plan);
    } catch (parentError) {
      const retained =
        this.temporary === undefined
          ? `The created file was retained at ${target}.`
          : `The created file and temporary source were retained at ${target} and ${this.temporary}.`;
      throw new Error(`${errorMessage(parentError)} ${retained}`, { cause: parentError });
    }
  }

  private async recoverFailure(error: unknown): Promise<void> {
    if (this.target.kind === "visible" && this.target.identity !== undefined) {
      await this.removeIncompleteTarget(this.target.identity, this.target.writing, error);
    }
    if (this.target.kind === "content-verified") {
      throw new Error(
        `Create failed after ${this.target.path} was written and verified. The created file was left untouched: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    if (this.target.kind === "not-visible" && isCode(error, "EEXIST")) {
      throw new Error(
        `File appeared before create: ${this.plan.targetPath}. No changes were written.`,
        { cause: error },
      );
    }
  }

  private async removeIncompleteTarget(
    identity: BigIntStats,
    writing: boolean,
    error: unknown,
  ): Promise<void> {
    let outcome: CleanupOutcome;
    try {
      if (identity.nlink !== 1n || !this.handle) {
        throw new Error(
          `Incomplete fallback create file changed before cleanup: ${this.plan.targetPath}.`,
        );
      }
      outcome = writing
        ? await unlinkIncompleteCreate(this.plan.targetPath, this.handle, identity, this.bytes)
        : await unlinkOwnedPath(this.plan.targetPath, identity, "Incomplete fallback create file", {
            stats: identity,
            bytes: Buffer.alloc(0),
          });
    } catch (cleanupError) {
      throw new Error(
        `${errorMessage(error)} Cleanup was incomplete: ${errorMessage(cleanupError)}`,
        { cause: cleanupError },
      );
    }
    if (outcome.kind !== "unlinked") {
      this.target = { kind: "location-unknown" };
      throw new Error(
        `Create publication location changed after exclusive open. Commit status is uncertain; inspect the moved parent. Cause: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    this.target = { kind: "not-visible" };
  }
}

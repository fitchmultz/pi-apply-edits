import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, rename, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertCreatePathBudget, assertEntryMovePathBudget } from "../path-budget.ts";
import type {
  DeferParentSync,
  NewFilePublishHooks,
  PreparedNestedFiles,
  ReadonlyNewFilePlan,
  ReadonlyNewFilePublishHooks,
  ReadonlyPlannedNewFile,
  ReadonlyPreparedNestedFiles,
} from "./contracts.ts";
import { assertCreatedDirectoryOwner, currentOwnedPath, rmdirOwnedPath } from "./cleanup.ts";
import { errorMessage, isCode, PrivateEntryChangedError, throwIfAborted } from "./errors.ts";
import { samePreservedMetadata, samePublishedState, syncDirectory } from "./observation.ts";
import {
  assertNewFilePlanCurrent,
  assertNewFilePublishable,
  stagedTargetPath,
  stagedTraversalDirectories,
} from "./planning.ts";
import { transferMacosAcl } from "./macos-acl.ts";
import { assertMoveSnapshot, prepareMoveReplacement } from "./preparation.ts";
import { assertEntryCurrent, assertSafeToReplace } from "./snapshot.ts";
import { inspectPreparedTree, type TreeInspection } from "./staged-tree.ts";

type DiscardState =
  | { readonly kind: "unattempted" }
  | { readonly kind: "discarding" }
  | { readonly kind: "discarded" }
  | { readonly kind: "retained" };

export function preparedOwner(prepared: ReadonlyPreparedNestedFiles): NestedStaging {
  if (!(prepared instanceof NestedStaging)) {
    throw new Error("Nested create publication requires its original prepared staging owner");
  }
  return prepared;
}

export async function preparePlannedNestedFiles<
  Entries extends readonly ReadonlyPlannedNewFile[],
  Hooks extends ReadonlyNewFilePublishHooks = NewFilePublishHooks,
>(
  entries: Entries,
  signal?: AbortSignal,
  hooks?: Hooks,
): Promise<PreparedNestedFiles<Entries, Hooks>> {
  return new PreparedStaging(entries, hooks).prepare(signal, hooks?.deferParentSync);
}

export async function discardPreparedNestedFiles(
  prepared: ReadonlyPreparedNestedFiles,
): Promise<void> {
  await preparedOwner(prepared).discard();
}

/** Non-generic runtime owner so `instanceof` narrows without introducing `any` type arguments. */
abstract class NestedStaging {
  abstract readonly entries: readonly ReadonlyPlannedNewFile[];
  abstract readonly firstPlan: ReadonlyNewFilePlan;
  readonly publishRoot: string;
  readonly container: string;
  readonly staging: string;
  readonly quarantine: string;
  readonly warnings: string[] = [];
  published = false;
  #discardState: DiscardState = { kind: "unattempted" };
  containerStats: BigIntStats | undefined;
  stagingStats: BigIntStats | undefined;
  quarantineStats: BigIntStats | undefined;
  cleanupBlocked: string | undefined;
  #cleanupBlockedReason = "is not owned by this user";
  stagedIdentities: Map<string, BigIntStats> | undefined;
  readonly #stagedDirectories = new Set<string>();
  readonly #consumedStaged = new Set<string>();
  #handle: Awaited<ReturnType<typeof open>> | undefined;

  /** The writable compatibility flag disables automatic discard; it does not prove removal. */
  get discardAttempted(): boolean {
    return this.#discardState.kind !== "unattempted";
  }

  set discardAttempted(attempted: boolean) {
    if (!attempted && this.#discardState.kind !== "discarding") {
      this.#discardState = { kind: "unattempted" };
    } else if (this.#discardState.kind === "unattempted") {
      this.retain();
    }
  }

  /** Marks the tree as published so automatic discard cannot remove live links. */
  markPublished(): void {
    this.published = true;
  }

  /** Retain staging without granting later automatic discard another destructive attempt. */
  retain(): void {
    if (this.#discardState.kind === "discarded") {
      // Cleanup already finished; a later reason does not make the tree present again.
      return;
    }
    this.#discardState = { kind: "retained" };
  }

  /** A committed staged file was moved directly to its target and no longer lives in staging. */
  markStagedConsumed(relative: string): void {
    this.#consumedStaged.add(relative);
    this.stagedIdentities?.delete(relative);
  }

  constructor(entries: readonly ReadonlyPlannedNewFile[]) {
    const first = entries[0]?.plan;
    const missing = first?.missingDirectories[0];
    if (!first || missing === undefined || missing.length === 0) {
      throw new Error("Nested create publication requires at least one valid plan");
    }
    for (const { plan } of entries) {
      if (plan.ancestorPath !== first.ancestorPath || plan.missingDirectories[0] !== missing) {
        throw new Error("Nested create publication plans must share one missing root");
      }
    }
    this.publishRoot = join(first.ancestorPath, missing);
    this.container = join(first.ancestorPath, `.pi-apply-edits-${randomUUID()}.tmpdir`);
    this.staging = join(this.container, "publish");
    this.quarantine = join(this.container, "q");
  }

  async prepare(signal?: AbortSignal, deferParentSync?: DeferParentSync): Promise<this> {
    try {
      throwIfAborted(signal);
      for (const entry of this.entries) {
        await this.validateEntry(entry, signal);
      }
      const requireLinks = this.entries.some((entry) => entry.move !== undefined);
      throwIfAborted(signal);
      await assertNewFilePublishable(this.firstPlan, requireLinks);
      throwIfAborted(signal);
      await this.createContainer(signal);
      for (const entry of this.entries) {
        await this.stageEntry(entry, signal);
      }
      for (const directory of [...this.#stagedDirectories].sort(
        (left, right) => right.length - left.length,
      )) {
        throwIfAborted(signal);
        const warning = await syncDirectory(directory, deferParentSync);
        if (warning !== undefined) {
          this.warnings.push(warning);
        }
      }
      try {
        this.stagedIdentities = await this.inspectTree({ kind: "initial" });
      } catch (error) {
        if (error instanceof PrivateEntryChangedError) {
          this.cleanupBlocked = this.staging;
          this.#cleanupBlockedReason = "no longer matches the private tree staged by this call";
        }
        throw error;
      }
      return this;
    } catch (error) {
      await this.#handle?.close().catch(() => {
        // Preserve preparation failure while private staging cleanup runs.
      });
      try {
        await this.discard();
      } catch (cleanupError) {
        throw new Error(
          `${errorMessage(error)} Cleanup was incomplete: ${errorMessage(cleanupError)}`,
          { cause: cleanupError },
        );
      }
      throw error;
    }
  }

  private async validateEntry(entry: ReadonlyPlannedNewFile, signal?: AbortSignal): Promise<void> {
    await assertNewFilePlanCurrent(entry.plan);
    if (entry.move) {
      assertEntryMovePathBudget(
        entry.move.entry.actualPath,
        entry.plan,
        entry.move.entry.inputPath,
      );
      await assertEntryCurrent(entry.move.entry);
      assertMoveSnapshot(entry.move.entry, entry.move.snapshot);
      if (entry.move.snapshot) {
        await assertSafeToReplace(entry.move.snapshot, signal);
      }
    } else {
      assertCreatePathBudget(entry.plan, entry.plan.inputPath);
    }
  }

  private async createContainer(signal?: AbortSignal): Promise<void> {
    await mkdir(this.container, { mode: 0o700 });
    const container = await lstat(this.container, { bigint: true });
    assertCreatedDirectoryOwner(container, this.container);
    this.containerStats = container;
    await transferMacosAcl(this.firstPlan.ancestorPath, this.container, signal);
    // An unowned child blocks moving the container: relocation would disturb foreign work.
    throwIfAborted(signal);
    await mkdir(this.quarantine, { mode: 0o700 });
    const quarantine = await lstat(this.quarantine, { bigint: true });
    this.assertOwnedOrBlockCleanup(quarantine, this.quarantine);
    this.quarantineStats = quarantine;
    throwIfAborted(signal);
    await mkdir(this.staging, { mode: 0o777 });
    const staging = await lstat(this.staging, { bigint: true });
    this.assertOwnedOrBlockCleanup(staging, this.staging);
    this.stagingStats = staging;
    this.#stagedDirectories.add(this.container);
    this.#stagedDirectories.add(this.staging);
  }

  private assertOwnedOrBlockCleanup(stats: BigIntStats, path: string): void {
    try {
      assertCreatedDirectoryOwner(stats, path);
    } catch (error) {
      this.cleanupBlocked = path;
      throw error;
    }
  }

  private rememberDirectory(directory: string): void {
    let current = directory;
    while (true) {
      this.#stagedDirectories.add(current);
      if (current === this.staging) {
        return;
      }
      current = dirname(current);
    }
  }

  private async stageEntry(entry: ReadonlyPlannedNewFile, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    const target = stagedTargetPath(this.staging, entry.plan);
    const directory = dirname(target);
    if (directory !== this.staging) {
      await mkdir(directory, { recursive: true });
    }
    this.rememberDirectory(directory);
    for (const relative of stagedTraversalDirectories(entry.plan)) {
      const traversed = join(this.staging, relative);
      throwIfAborted(signal);
      await mkdir(traversed, { recursive: true });
      this.rememberDirectory(traversed);
    }
    throwIfAborted(signal);
    if (entry.move?.snapshot) {
      try {
        await prepareMoveReplacement(
          { path: target, ownsPrivateTree: true },
          entry.move.snapshot,
          entry.bytes,
          signal,
        );
      } catch (error) {
        if (error instanceof PrivateEntryChangedError) {
          // Recursive discard does not verify entries; keep the whole tree when a check detects one.
          this.cleanupBlocked = target;
          this.#cleanupBlockedReason = "no longer names the private copy staged by this call";
        }
        throw error;
      }
      return;
    }
    this.#handle = await open(target, "wx", 0o666);
    await this.#handle.writeFile(entry.bytes, { signal });
    await this.#handle.sync();
    await this.#handle.close();
    this.#handle = undefined;
  }

  async discard(): Promise<void> {
    if (this.published || this.discardAttempted) {
      return;
    }
    this.#discardState = { kind: "discarding" };
    try {
      await this.discardResources();
      this.#discardState = { kind: "discarded" };
    } catch (error) {
      this.retain();
      throw error;
    }
  }

  private async discardResources(): Promise<void> {
    if (this.cleanupBlocked !== undefined) {
      throw new Error(
        `Staging cleanup was skipped because ${this.cleanupBlocked} ${this.#cleanupBlockedReason}; the staging container was left untouched at ${this.container}`,
      );
    }
    if (this.stagingStats) {
      await this.discardStaging();
    }
    if (!this.stagingStats && this.quarantineStats) {
      await rmdirOwnedPath(this.quarantine, this.quarantineStats, "Cleanup quarantine slot");
      this.quarantineStats = undefined;
    }
    if (this.containerStats) {
      await this.removeContainer();
    }
  }

  private async discardStaging(): Promise<void> {
    if (this.stagedIdentities) {
      await this.removeStaging(this.stagedIdentities);
      return;
    }
    const quarantined = await this.quarantineStaging();
    await rm(quarantined.path, { recursive: true });
    this.stagingStats = undefined;
    this.quarantineStats = undefined;
  }

  async removeStaging(expected: ReadonlyMap<string, BigIntStats>): Promise<void> {
    if (!this.stagingStats) {
      return;
    }
    const identities = await this.inspectTree({ kind: "revalidate", identities: expected });
    const expectedRoot = identities.get("");
    const quarantined = await this.quarantineStaging();
    if (!expectedRoot || !samePublishedState(expectedRoot, quarantined.stats)) {
      throw this.changedQuarantinedStaging();
    }
    identities.set("", quarantined.stats);
    await this.inspectTree({ kind: "revalidate", identities }, quarantined.path);
    await rm(quarantined.path, { recursive: true });
    this.stagingStats = undefined;
    this.quarantineStats = undefined;
    this.stagedIdentities = undefined;
  }

  async inspectTree(
    inspection: TreeInspection,
    staging = this.staging,
  ): Promise<Map<string, BigIntStats>> {
    return inspectPreparedTree(
      { entries: this.entries, staging, consumed: this.#consumedStaged },
      inspection,
    );
  }

  private async quarantineStaging(): Promise<{
    readonly path: string;
    readonly stats: BigIntStats;
  }> {
    await currentOwnedPath(this.container, this.containerStats, "Staged create container");
    const recorded = this.stagingStats;
    const staging = await currentOwnedPath(this.staging, recorded, "Staged create directory");
    const quarantine = await currentOwnedPath(
      this.quarantine,
      this.quarantineStats,
      "Cleanup quarantine slot",
    );
    if (!staging || !recorded) {
      throw new Error(
        "Staged create directory disappeared before cleanup quarantine; its location is uncertain and the published target may remain linked to private staging",
      );
    }
    if (quarantine?.isDirectory() !== true) {
      throw new Error(`Cleanup quarantine slot changed identity at ${this.quarantine}`);
    }
    try {
      await rename(this.staging, this.quarantine);
    } catch (error) {
      if (isCode(error, "ENOENT")) {
        throw this.quarantineFailure(error);
      }
      throw error;
    }
    let moved: BigIntStats;
    try {
      moved = await lstat(this.quarantine, { bigint: true });
    } catch (error) {
      this.quarantineStats = undefined;
      if (isCode(error, "ENOENT")) {
        throw this.quarantineFailure(error);
      }
      throw error;
    }
    this.quarantineStats = undefined;
    if (!samePublishedState(staging, moved) || !samePreservedMetadata(recorded, moved)) {
      throw this.changedQuarantinedStaging();
    }
    return { path: this.quarantine, stats: moved };
  }

  private changedQuarantinedStaging(): Error {
    return new Error(
      `Staged create directory changed after validation and was preserved at ${this.quarantine}`,
    );
  }

  private quarantineFailure(cause: unknown): Error {
    return new Error(
      "Staged create cleanup changed during quarantine; its location is uncertain and the published target may remain linked to private staging",
      { cause },
    );
  }

  async removeContainer(): Promise<void> {
    const stats = await currentOwnedPath(
      this.container,
      this.containerStats,
      "Staged create container",
    );
    if (!stats) {
      throw new Error(
        `Staged create container disappeared before cleanup; its location is uncertain, the container may remain outside ${dirname(this.container)}, and it may not be empty`,
      );
    }
    try {
      await rmdir(this.container);
    } catch (error) {
      if (isCode(error, "ENOENT")) {
        throw new Error(
          `Staged create container disappeared during cleanup; its location is uncertain, the container may remain outside ${dirname(this.container)}, and it may not be empty`,
          { cause: error },
        );
      }
      throw new Error(
        `Staged create container remains at ${this.container}: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    this.containerStats = undefined;
  }
}

class PreparedStaging<
  Entries extends readonly ReadonlyPlannedNewFile[],
  Hooks extends ReadonlyNewFilePublishHooks,
>
  extends NestedStaging
  implements PreparedNestedFiles<Entries, Hooks>
{
  readonly entries: Entries;
  readonly firstPlan: Entries[number]["plan"];
  readonly hooks: Hooks | undefined;

  constructor(entries: Entries, hooks?: Hooks) {
    super(entries);
    const [firstEntry] = entries;
    if (firstEntry === undefined) {
      throw new Error("Nested create publication requires at least one valid plan");
    }
    this.entries = entries;
    this.firstPlan = firstEntry.plan;
    this.hooks = hooks;
  }
}

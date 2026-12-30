import type { BigIntStats } from "node:fs";
import { lstat, mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  ReadonlyEntryMovePlan,
  ReadonlyPlannedNewFile,
  ReadonlyPreparedNestedFiles,
  ReplacementSupport,
} from "./contracts.ts";
import {
  assertCreatedDirectoryOwner,
  assertPublishedDirectoriesCurrent,
  chmodOwnedDirectory,
  currentOwnedPath,
  rmdirOwnedPath,
  unlinkOwnedPath,
} from "./cleanup.ts";
import {
  errorMessage,
  isCode,
  PartialCreatePublishError,
  PrivateEntryChangedError,
  PublicationError,
  throwIfAborted,
} from "./errors.ts";
import { publishMoveDestination, type MoveCandidate } from "./entry-move.ts";
import { publishNestedFile } from "./nested-file.ts";
import { preparedOwner } from "./nested-staging.ts";
import {
  assertPreparedFileCurrent,
  readStableFile,
  sameIdentity,
  sameLinkedSnapshot,
  samePreservedMetadata,
  samePublishedState,
  syncDirectory,
} from "./observation.ts";
import {
  assertNewFilePlanCurrent,
  assertNewFilePublishable,
  stagedRelativePath,
  stagedTargetPath,
  TraversalDirectories,
} from "./planning.ts";
import { clonePrivateFile, replacementSupportInfo } from "./platform.ts";
import { androidMetadataForSnapshot } from "./snapshot.ts";

function moveTargetMayBePublished(error: unknown, target: string): boolean {
  return (
    error instanceof PublicationError &&
    (error.modifiedFiles.includes(target) || error.uncertainFiles.includes(target))
  );
}

async function discardOwnedCandidate(
  path: string,
  identity: BigIntStats,
  failure: unknown,
): Promise<void> {
  try {
    if ((await unlinkOwnedPath(path, identity, "Atomic move candidate")).kind !== "unlinked") {
      throw new Error(`Atomic move candidate is no longer at ${path}; its location is uncertain.`);
    }
  } catch (cleanupError) {
    const outcome = failure instanceof PublicationError ? failure : undefined;
    throw new PublicationError(
      `${errorMessage(failure)} Cleanup was incomplete: ${errorMessage(cleanupError)}`,
      outcome?.modifiedFiles,
      outcome?.uncertainFiles,
      failure,
    );
  }
}

export async function publishPreparedNestedFiles(
  prepared: ReadonlyPreparedNestedFiles,
  signal?: AbortSignal,
): Promise<string[]> {
  return new NestedPublication(prepared, signal).run();
}

type TargetState = "verified" | "unverified";

/** Records one state per published or possibly modified path, plus ordered target visibility. */
class NestedPublicationEvidence {
  private readonly targets: string[] = [];
  private readonly states = new Map<string, TargetState>();

  get targetCount(): number {
    return this.targets.length;
  }

  /** True once a target path may exist publicly, which decides partial versus uncommitted cleanup. */
  get anyTargetVisible(): boolean {
    return this.targets.length > 0;
  }

  recordPublished(target: string, modifiedFiles: readonly string[] = [target]): void {
    this.targets.push(target);
    for (const path of modifiedFiles) {
      this.states.set(path, "verified");
    }
  }

  recordFailure(target: string, error: PublicationError): void {
    for (const path of error.modifiedFiles) {
      this.states.set(path, "verified");
    }
    for (const path of error.uncertainFiles) {
      // A path reported as both keeps its verified state so the receipt cannot list it twice.
      if (!this.states.has(path)) {
        this.states.set(path, "unverified");
      }
    }
    if (error.modifiedFiles.includes(target) || error.uncertainFiles.includes(target)) {
      this.targets.push(target);
    }
  }

  partialFailure(error: unknown, location: string): PartialCreatePublishError {
    const verified: string[] = [];
    const uncertain: string[] = [];
    for (const [path, state] of this.states) {
      (state === "verified" ? verified : uncertain).push(path);
    }
    for (const target of this.targets) {
      if (!this.states.has(target)) {
        uncertain.push(target);
      }
    }
    return new PartialCreatePublishError(
      `${errorMessage(error)} Partial create publication retained ${this.targetCount} file${this.targetCount === 1 ? "" : "s"} at ${this.targets.join(", ")}; ${location}`,
      this.targetCount,
      verified,
      uncertain,
    );
  }
}

/** Owns root reservation and ordered publication, while private staging retains its cleanup owner. */
class NestedPublication {
  private readonly prepared: ReadonlyPreparedNestedFiles;
  private readonly stagingOwner: ReturnType<typeof preparedOwner>;
  private readonly signal: AbortSignal | undefined;
  private readonly directories = new Map<string, BigIntStats>();
  private readonly traversal = new TraversalDirectories();
  private readonly stagedAfterPublish: Map<string, BigIntStats>;
  private readonly evidence = new NestedPublicationEvidence();

  constructor(prepared: ReadonlyPreparedNestedFiles, signal?: AbortSignal) {
    this.prepared = prepared;
    this.stagingOwner = preparedOwner(prepared);
    this.signal = signal;
    this.stagedAfterPublish = new Map(prepared.stagedIdentities);
  }

  async run(): Promise<string[]> {
    try {
      const requireLinks = this.prepared.entries.some((entry) => entry.move !== undefined);
      await assertNewFilePublishable(this.prepared.firstPlan, requireLinks);
      const support = process.platform === "android" ? await replacementSupportInfo() : undefined;
      await this.reserveRoot();
      await this.reserveDirectories();
      for (const entry of this.prepared.entries) {
        await this.publishEntry(entry, support);
      }
      await this.finalizeDirectories();
      await this.cleanupCommittedStaging();
      return this.stagingOwner.warnings;
    } catch (error) {
      if (this.evidence.anyTargetVisible) {
        throw await this.partialFailure(error);
      }
      await this.cleanupUncommitted(error);
      throw error;
    }
  }

  private async assertPlansCurrent(): Promise<void> {
    for (const { plan } of this.prepared.entries) {
      await assertNewFilePlanCurrent(plan);
    }
  }

  private async validateBeforeReservation(): Promise<void> {
    const { firstPlan, staging, publishRoot, stagedIdentities } = this.prepared;
    if (!stagedIdentities) {
      throw new Error("Staged create identities were not recorded.");
    }
    const hooks = this.prepared.hooks;
    // Observers receive their own payloads, so one observer's edits never reach the next.
    let plansChecked = false;
    if (hooks?.beforeDirectoryPublish) {
      await hooks.beforeDirectoryPublish({ staging, target: publishRoot });
      throwIfAborted(this.signal);
      await this.assertPlansCurrent();
      plansChecked = true;
    }
    if (hooks?.beforeDirectoryCommit) {
      await hooks.beforeDirectoryCommit({ staging, target: publishRoot });
      throwIfAborted(this.signal);
      await this.assertPlansCurrent();
      plansChecked = true;
    }
    if (!plansChecked) {
      await this.assertPlansCurrent();
    }
    await this.stagingOwner.inspectTree({ kind: "revalidate", identities: stagedIdentities });
    await assertNewFilePlanCurrent(firstPlan);
    if (hooks?.beforeRootReserve) {
      await hooks.beforeRootReserve({ staging, target: publishRoot });
      throwIfAborted(this.signal);
      await assertNewFilePlanCurrent(firstPlan);
    }
    throwIfAborted(this.signal);
  }

  private async reserveRoot(): Promise<void> {
    await this.validateBeforeReservation();
    const { firstPlan, staging, publishRoot } = this.prepared;
    await this.traversal.publish(
      this.prepared.entries.map(({ plan }) => plan),
      this.signal,
      publishRoot,
    );
    throwIfAborted(this.signal);
    try {
      await mkdir(publishRoot, { mode: 0o700 });
    } catch (error) {
      if (isCode(error, "EEXIST") || isCode(error, "ENOTDIR") || isCode(error, "ENOENT")) {
        throw new Error(
          `Create parent changed after planning ${firstPlan.inputPath}. No changes were written.`,
          { cause: error },
        );
      }
      throw error;
    }
    const stats = await lstat(publishRoot, { bigint: true });
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error(`Reserved create directory changed identity at ${publishRoot}.`);
    }
    assertCreatedDirectoryOwner(stats, publishRoot);
    this.directories.set(publishRoot, stats);
    await assertNewFilePlanCurrent(firstPlan);
    if (this.prepared.hooks?.afterRootReserve) {
      await this.prepared.hooks.afterRootReserve({ staging, target: publishRoot });
      throwIfAborted(this.signal);
      await assertNewFilePlanCurrent(firstPlan);
    }
    throwIfAborted(this.signal);
  }

  private async reserveDirectories(): Promise<void> {
    const identities = this.prepared.stagedIdentities;
    if (!identities) {
      throw new Error("Staged create identities were not recorded.");
    }
    const relative = [...identities]
      .filter(([path, stats]) => path.length > 0 && stats.isDirectory())
      .sort(([left], [right]) => left.length - right.length);
    for (const [path] of relative) {
      await this.reserveDirectory(join(this.prepared.publishRoot, path));
    }
  }

  private async reserveDirectory(path: string): Promise<void> {
    throwIfAborted(this.signal);
    await assertPublishedDirectoriesCurrent(this.directories);
    try {
      throwIfAborted(this.signal);
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if (isCode(error, "EEXIST") || isCode(error, "ENOTDIR")) {
        throw new Error(`Create path appeared before publication: ${path}.`, { cause: error });
      }
      throw error;
    }
    // Never resolve first: a substituted symlink must not redirect cleanup to another directory.
    const stats = await lstat(path, { bigint: true });
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error(`Created directory changed identity at ${path}.`);
    }
    assertCreatedDirectoryOwner(stats, path);
    try {
      await assertPublishedDirectoriesCurrent(this.directories);
    } catch (error) {
      try {
        await rmdirOwnedPath(path, stats, "Escaped create directory");
      } catch (cleanupError) {
        throw new Error(
          `${errorMessage(error)} Cleanup was incomplete: ${errorMessage(cleanupError)}`,
          { cause: cleanupError },
        );
      }
      throw error;
    }
    this.directories.set(path, stats);
  }

  private async publishEntry(
    entry: ReadonlyPlannedNewFile,
    support: ReplacementSupport | undefined,
  ): Promise<void> {
    throwIfAborted(this.signal);
    const relative = stagedRelativePath(entry.plan);
    const source = stagedTargetPath(this.prepared.staging, entry.plan);
    const target = join(this.prepared.publishRoot, relative);
    const identity = this.prepared.stagedIdentities?.get(relative);
    if (entry.move) {
      if (!entry.move.snapshot) {
        await assertPreparedFileCurrent(source, identity, entry.bytes, "Staged create file");
      }
      await assertPublishedDirectoriesCurrent(this.directories);
    } else if (this.prepared.hooks?.beforeFilePublish !== undefined) {
      await assertPreparedFileCurrent(source, identity, entry.bytes, "Staged create file");
      await assertPublishedDirectoriesCurrent(this.directories);
    }
    try {
      if (entry.move) {
        await this.publishMove(entry, relative, source, identity);
      } else {
        await publishNestedFile(
          entry,
          {
            stagedTarget: source,
            target,
            stagedIdentity: identity,
            directories: this.directories,
            hooks: this.prepared.hooks,
            rememberStaging: (stats) => {
              this.stagedAfterPublish.set(relative, stats);
              this.stagingOwner.stagedIdentities?.set(relative, stats);
            },
            consumeStaging: async () => {
              this.stagedAfterPublish.delete(relative);
              this.stagingOwner.markStagedConsumed(relative);
              await this.refreshStagedDirectory(relative);
            },
            refreshStagingDirectory: async () => {
              await this.refreshStagedDirectory(relative);
            },
            warn: (message) => {
              this.stagingOwner.warnings.push(message);
            },
          },
          support,
          this.signal,
        );
        this.evidence.recordPublished(target);
      }
    } catch (error) {
      if (error instanceof PublicationError) {
        this.evidence.recordFailure(target, error);
      }
      throw error;
    }
  }

  private async publishMove(
    entry: ReadonlyPlannedNewFile,
    relative: string,
    source: string,
    identity: BigIntStats | undefined,
  ): Promise<void> {
    const move = entry.move;
    if (!move) {
      throw new Error("Staged move source was not recorded");
    }
    const replacement = move.snapshot ? { snapshot: move.snapshot, bytes: entry.bytes } : undefined;
    const stats = replacement ? identity : move.entry.stats;
    if (!stats) {
      throw new Error("Staged move identity was not recorded");
    }
    const plan = { entry: move.entry, destination: entry.plan };
    const candidate = {
      path: replacement ? source : move.entry.actualPath,
      stats,
      replacement,
      hooks: move.hooks,
    };
    const target = entry.plan.targetPath;
    let publishWarnings: string[];
    try {
      publishWarnings =
        replacement && process.platform === "android"
          ? await this.publishPrivateCopy(plan, candidate)
          : await publishMoveDestination(plan, candidate, this.signal, this.directories);
    } catch (error) {
      if (move.snapshot) {
        await this.refreshStagedReplacement(
          source,
          relative,
          stats,
          entry.bytes,
          moveTargetMayBePublished(error, target) ? "possibly-published" : "not-published",
        );
      }
      throw error;
    }
    for (const warning of publishWarnings) {
      this.stagingOwner.warnings.push(warning);
    }
    this.evidence.recordPublished(target, [target, move.entry.actualPath]);
    if (move.snapshot) {
      const refreshed = await this.refreshStagedReplacement(
        source,
        relative,
        stats,
        entry.bytes,
        "published",
      );
      if (!refreshed) {
        throw new Error(`Staged create file changed during publication: ${source}.`);
      }
    }
  }

  private async refreshStagedReplacement(
    source: string,
    relative: string,
    identity: BigIntStats,
    bytes: Buffer,
    outcome: "published" | "possibly-published" | "not-published",
  ): Promise<boolean> {
    try {
      const staged = await readStableFile(source);
      const unchanged = samePublishedState(identity, staged.stats);
      const android = process.platform === "android";
      const linked =
        !android && outcome !== "not-published" && sameLinkedSnapshot(identity, staged.stats);
      const expected = outcome === "published" && !android ? linked : unchanged || linked;
      if (!expected || !staged.bytes.equals(bytes)) {
        return false;
      }
      this.stagedAfterPublish.set(relative, staged.stats);
      this.stagingOwner.stagedIdentities?.set(relative, staged.stats);
      return true;
    } catch {
      // Leave recorded identities unchanged so cleanup revalidation preserves altered staging.
      return false;
    }
  }

  private async refreshStagedDirectory(relative: string): Promise<void> {
    const parentRelative = dirname(relative) === "." ? "" : dirname(relative);
    const parentPath = join(this.prepared.staging, parentRelative);
    const current = await lstat(parentPath, { bigint: true });
    const recorded = this.stagedAfterPublish.get(parentRelative);
    if (
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      !recorded ||
      !sameIdentity(recorded, current) ||
      !samePreservedMetadata(recorded, current) ||
      recorded.nlink !== current.nlink
    ) {
      throw new Error(`Staged create directory changed during publication: ${parentPath}.`);
    }
    this.stagedAfterPublish.set(parentRelative, current);
    this.stagingOwner.stagedIdentities?.set(parentRelative, current);
  }

  // Android publishes by atomic no-clobber rename, so a private copy keeps the staged file in
  // place. Preserve the copy as evidence if publication is uncertain.
  private async publishPrivateCopy(
    plan: ReadonlyEntryMovePlan,
    staged: MoveCandidate,
  ): Promise<string[]> {
    const path = join(this.prepared.container, "move");
    const owned: { identity?: BigIntStats } = {};
    try {
      if (staged.replacement) {
        await assertPreparedFileCurrent(
          staged.path,
          staged.stats,
          staged.replacement.bytes,
          "Staged create file",
        );
      }
      const created = await clonePrivateFile(
        staged.path,
        {
          path,
          own: (identity) => {
            owned.identity = identity;
          },
        },
        this.signal,
        staged.replacement ? androidMetadataForSnapshot(staged.replacement.snapshot) : undefined,
      );
      const stats = await lstat(path, { bigint: true });
      if (!sameIdentity(created, stats)) {
        throw new PrivateEntryChangedError(`Atomic move candidate changed identity: ${path}`);
      }
      if (
        !stats.isFile() ||
        stats.nlink !== 1n ||
        (staged.replacement && !samePreservedMetadata(staged.replacement.snapshot.stats, stats))
      ) {
        throw new Error(`Atomic move candidate changed metadata or type: ${path}`);
      }
      return await publishMoveDestination(
        plan,
        { ...staged, path, stats },
        this.signal,
        this.directories,
      );
    } catch (error) {
      if (owned.identity && !moveTargetMayBePublished(error, plan.destination.targetPath)) {
        await discardOwnedCandidate(path, owned.identity, error);
      }
      throw error;
    }
  }

  private async finalizeDirectories(): Promise<void> {
    await assertPublishedDirectoriesCurrent(this.directories);
    await this.stagingOwner.inspectTree({
      kind: "revalidate",
      identities: this.stagedAfterPublish,
    });
    const { ancestorPath, ancestorDev, ancestorIno } = this.prepared.firstPlan;
    const ancestor = await stat(ancestorPath, { bigint: true });
    if (!ancestor.isDirectory() || ancestor.dev !== ancestorDev || ancestor.ino !== ancestorIno) {
      throw new Error(`Create parent changed during publication: ${ancestorPath}.`);
    }
    const modes = new Map<string, bigint>();
    for (const [path, stats] of [...this.directories].sort(
      ([left], [right]) => left.length - right.length,
    )) {
      const relative =
        path === this.prepared.publishRoot ? "" : path.slice(this.prepared.publishRoot.length + 1);
      const staged = this.prepared.stagedIdentities?.get(relative);
      if (!staged) {
        throw new Error(`Missing staged directory metadata for ${path}.`);
      }
      const parentMode = modes.get(dirname(path)) ?? ancestor.mode;
      const mode = (staged.mode & 0o777n) | (parentMode & 0o2000n);
      // Restore parent modes before descendants so setgid inheritance follows the intended tree.
      await chmodOwnedDirectory(path, stats, Number(mode));
      modes.set(path, mode);
    }
    for (const [path] of [...this.directories].sort(
      ([left], [right]) => right.length - left.length,
    )) {
      const warning = await syncDirectory(path, this.prepared.hooks?.deferParentSync);
      if (warning !== undefined) {
        this.stagingOwner.warnings.push(warning);
      }
    }
  }

  private async cleanupCommittedStaging(): Promise<void> {
    this.stagingOwner.markPublished();
    try {
      await this.stagingOwner.removeStaging(this.stagedAfterPublish);
    } catch (error) {
      this.stagingOwner.warnings.push(
        `The files were created, but private staging cleanup was incomplete: ${errorMessage(error)}`,
      );
    }
    if (this.stagingOwner.containerStats && !this.stagingOwner.stagingStats) {
      try {
        await this.stagingOwner.removeContainer();
      } catch (error) {
        this.stagingOwner.warnings.push(
          `The files were created, but staging container cleanup was incomplete: ${errorMessage(error)}`,
        );
      }
    }
    const warning = await syncDirectory(
      this.prepared.firstPlan.ancestorPath,
      this.prepared.hooks?.deferParentSync,
    );
    if (warning !== undefined) {
      this.stagingOwner.warnings.push(warning);
    }
  }

  private async partialFailure(error: unknown): Promise<PartialCreatePublishError> {
    this.stagingOwner.retain();
    let location: string;
    try {
      location = (await currentOwnedPath(
        this.prepared.staging,
        this.prepared.stagingStats,
        "Staged create directory",
      ))
        ? `private staging remains at ${this.prepared.staging}.`
        : "private staging is no longer at its recorded path; its location is uncertain and the published files may remain linked to it.";
    } catch {
      location = `private staging could not be verified at ${this.prepared.staging}; the published files may remain linked to it.`;
    }
    return this.evidence.partialFailure(error, location);
  }

  private async cleanupUncommitted(error: unknown): Promise<void> {
    const failures: string[] = [];
    for (const [path, stats] of [...this.directories].reverse()) {
      try {
        // Release reserved children before their parents; never remove unrelated substituted entries.
        await rmdirOwnedPath(path, stats, "Reserved create directory");
      } catch (cleanupError) {
        failures.push(`${path}: ${errorMessage(cleanupError)}`);
      }
    }
    try {
      await this.traversal.remove();
    } catch (cleanupError) {
      failures.push(errorMessage(cleanupError));
    }
    try {
      await this.stagingOwner.discard();
    } catch (cleanupError) {
      failures.push(errorMessage(cleanupError));
    }
    if (failures.length > 0) {
      throw new Error(`${errorMessage(error)} Cleanup was incomplete: ${failures.join("; ")}`, {
        cause: error,
      });
    }
  }
}

import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, readlink, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertEntryMovePathBudget, assertPlannedPathBudget } from "../path-budget.ts";
import { operationPath } from "../native-path.ts";
import type {
  EntryMovePlan,
  FileState,
  MoveReplacement,
  ReadonlyEntryMovePlan,
  ReadonlyEntryPublishHooks,
  ReadonlyEntrySnapshot,
  ReadonlyNewFilePlan,
} from "./contracts.ts";
import {
  assertCreatedDirectoryOwner,
  assertPublishedDirectoriesCurrent,
  rmdirOwnedPath,
  temporaryDirectoryPath,
  temporaryPath,
  unlinkOwnedPath,
} from "./cleanup.ts";
import { errorMessage, PublicationError, throwIfAborted } from "./errors.ts";
import {
  assertPreparedFileCurrent,
  lstatIfExists,
  readStableRegularEntry,
  sameLinkedSnapshot,
  samePublishedState,
  sameSnapshotStats,
  syncDirectory,
} from "./observation.ts";
import {
  assertDirectoryWritableForPublish,
  assertNewFilePlanCurrent,
  planNewFile,
  TraversalDirectories,
} from "./planning.ts";
import { linkEntry, movePreparedFileNoReplace, replacementSupportInfo } from "./platform.ts";
import { assertMoveSnapshot, prepareMoveReplacement } from "./preparation.ts";
import { isRespelling, publishRespelling } from "./entry-respelling.ts";
import { assertPublicationFilesystem } from "./volume-support.ts";
import {
  assertEntryCurrent,
  assertEntryParentCurrent,
  assertSafeToReplace,
  assertSnapshotCurrent,
} from "./snapshot.ts";
import { publishEntryDelete } from "./entry-delete.ts";

export async function planEntryMove<Entry extends ReadonlyEntrySnapshot>(
  entry: Entry,
  destinationPath: string,
  signal?: AbortSignal,
  preview = false,
): Promise<EntryMovePlan<Entry>> {
  throwIfAborted(signal);
  await assertEntryCurrent(entry);
  assertPlannedPathBudget(destinationPath, [operationPath(destinationPath)]);
  const destination = await planNewFile(destinationPath, !preview);
  const respelling = await existingRespelling(entry, destination);
  if (entry.stats.dev !== destination.ancestorDev) {
    throw new Error(
      `Cross-device moves are not supported: ${entry.inputPath} -> ${destination.inputPath}. No changes were written.`,
    );
  }
  if (!preview) {
    assertEntryMovePathBudget(entry.actualPath, destination, entry.inputPath);
    await assertDirectoryWritableForPublish(entry.parentPath, entry.inputPath);
    // A respelling renames the entry in place, so it needs no hard links.
    if (respelling) {
      await assertPublicationFilesystem(entry.parentPath, destination.inputPath, false);
    } else {
      await assertNoClobberMoveSupport(entry, destination);
    }
  }
  throwIfAborted(signal);
  return respelling ? { entry, destination, respelling } : { entry, destination };
}

/** Returns whether an existing destination is the source respelled; any other entry fails. */
async function existingRespelling(
  entry: ReadonlyEntrySnapshot,
  destination: ReadonlyNewFilePlan,
): Promise<boolean> {
  const existing = await lstatIfExists(destination.targetPath);
  if (existing === undefined) {
    return false;
  }
  if (await isRespelling(entry, destination.targetPath, existing)) {
    return true;
  }
  throw new Error(
    `Move destination already exists: ${destination.inputPath}. No changes were written.`,
  );
}

async function assertNoClobberMoveSupport(
  entry: ReadonlyEntrySnapshot,
  destination: ReadonlyNewFilePlan,
): Promise<void> {
  if (process.platform !== "android") {
    await assertPublicationFilesystem(destination.ancestorPath, destination.inputPath, true);
    await probeEntryLink(entry, destination.ancestorPath, destination.inputPath);
    return;
  }
  const support = await replacementSupportInfo();
  if (!support.supported || support.strategy !== "exchange") {
    throw new Error(
      "No-clobber entry moves require supported Termux coreutils. No changes were written.",
    );
  }
  await assertPublicationFilesystem(destination.ancestorPath, destination.inputPath, true);
}

async function createProbeEntry(
  probe: string,
  probeSymlink: boolean,
  state: { created: boolean },
): Promise<BigIntStats> {
  if (probeSymlink) {
    await symlink("missing-probe-target", probe);
    state.created = true;
    return lstat(probe, { bigint: true });
  }
  const handle = await open(probe, "wx", 0o600);
  state.created = true;
  try {
    return await handle.stat({ bigint: true });
  } finally {
    await handle.close().catch(() => {
      // Probe descriptor close failure must not mask stat or probe cleanup outcomes.
    });
  }
}

async function cleanupProbePaths(
  target: string,
  probe: string,
  probeStats: BigIntStats,
  targetMayExist: boolean,
): Promise<string[]> {
  const cleanupErrors: string[] = [];
  const paths = targetMayExist
    ? ([
        [target, "Move probe link"],
        [probe, "Move probe source"],
      ] as const)
    : ([[probe, "Move probe source"]] as const);
  for (const [path, label] of paths) {
    try {
      if ((await unlinkOwnedPath(path, probeStats, label)).kind !== "unlinked") {
        cleanupErrors.push(`${label} is no longer at ${path}; its location is uncertain`);
      }
    } catch (error) {
      cleanupErrors.push(errorMessage(error));
    }
  }
  return cleanupErrors;
}

async function probeEntryLink(
  entry: ReadonlyEntrySnapshot,
  ancestorPath: string,
  label: string,
): Promise<void> {
  // Probe private empty files only, never the requested source or destination.
  const probeSymlink = entry.symbolicLink && process.platform !== "win32";
  const probe = temporaryPath(entry.actualPath);
  const target = temporaryPath(join(ancestorPath, "probe"));
  const probeState = { created: false };
  let probeStats: BigIntStats | undefined;
  let probeFailure: Error | undefined;
  let targetMayExist = false;
  try {
    probeStats = await createProbeEntry(probe, probeSymlink, probeState);
    const linked = await linkEntry(probe, target, probeSymlink);
    targetMayExist = linked.kind !== "not-published";
    if (linked.kind === "uncertain") {
      throw linked.error;
    }
    if (linked.kind === "not-published") {
      throw linked.cause ?? new Error("The filesystem did not link the probe entry");
    }
    const [before, after] = await Promise.all([
      lstat(probe, { bigint: true }),
      lstat(target, { bigint: true }),
    ]);
    if (!sameLinkedSnapshot(probeStats, before) || !sameLinkedSnapshot(probeStats, after)) {
      throw new Error("The filesystem did not preserve the source entry");
    }
  } catch (error) {
    const outcome =
      probeState.created && probeStats === undefined
        ? `Probe identity could not be verified; an unverified probe entry may remain at ${probe}.`
        : "No changes were written.";
    probeFailure = new Error(
      `No-clobber moves are unavailable for ${label}: ${errorMessage(error)}. ${outcome}`,
      { cause: error },
    );
  }
  const cleanupErrors =
    probeStats === undefined
      ? []
      : await cleanupProbePaths(target, probe, probeStats, targetMayExist);
  if (probeFailure !== undefined) {
    if (cleanupErrors.length > 0) {
      throw new Error(
        `${probeFailure.message} Probe cleanup was incomplete: ${cleanupErrors.join("; ")}`,
        { cause: probeFailure.cause },
      );
    }
    throw probeFailure;
  }
  if (cleanupErrors.length > 0) {
    throw new Error(
      `No-clobber move probe cleanup failed for ${label}: ${cleanupErrors.join("; ")}. No changes were written.`,
    );
  }
}

export interface MoveCandidate {
  readonly path: string;
  readonly stats: BigIntStats;
  readonly replacement?: MoveReplacement | undefined;
  readonly hooks?: ReadonlyEntryPublishHooks | undefined;
}

/** How one direct move publishes its destination; respelling renames the entry in place. */
export type MovePublication =
  | "respelling"
  | "linked-entry"
  | "atomic-entry"
  | "linked-replacement"
  | "atomic-replacement";

function movePublication(
  respelling: boolean | undefined,
  replacement: MoveReplacement | undefined,
): MovePublication {
  if (respelling === true) {
    return "respelling";
  }
  const atomic = process.platform === "android";
  if (replacement === undefined) {
    return atomic ? "atomic-entry" : "linked-entry";
  }
  return atomic ? "atomic-replacement" : "linked-replacement";
}

function usesAtomicMove(publication: Exclude<MovePublication, "respelling">): boolean {
  return publication === "atomic-entry" || publication === "atomic-replacement";
}

export async function publishMoveDestination(
  plan: ReadonlyEntryMovePlan,
  candidate: MoveCandidate,
  signal?: AbortSignal,
  directories?: ReadonlyMap<string, BigIntStats>,
): Promise<string[]> {
  return new DestinationMove(plan, candidate, signal, directories).run();
}

type MoveStage =
  | { readonly kind: "not-started" }
  | { readonly kind: "destination-unverified" }
  | { readonly kind: "destination-verified" }
  | { readonly kind: "source-removal-verified" };

class DestinationMove {
  private readonly plan: ReadonlyEntryMovePlan;
  private readonly candidate: MoveCandidate;
  private readonly signal: AbortSignal | undefined;
  private readonly directories: ReadonlyMap<string, BigIntStats> | undefined;
  private readonly modified: string[] = [];
  private readonly traversal = new TraversalDirectories();
  private readonly publication: Exclude<MovePublication, "respelling">;
  private stage: MoveStage = { kind: "not-started" };
  private destinationStats: BigIntStats | undefined;
  private destinationFile: FileState | undefined;

  constructor(
    plan: ReadonlyEntryMovePlan,
    candidate: MoveCandidate,
    signal?: AbortSignal,
    directories?: ReadonlyMap<string, BigIntStats>,
  ) {
    this.plan = plan;
    this.candidate = candidate;
    this.signal = signal;
    this.directories = directories;
    const publication = movePublication(plan.respelling, candidate.replacement);
    if (publication === "respelling") {
      throw new Error("A respelling does not publish through the move destination");
    }
    this.publication = publication;
  }

  async run(): Promise<string[]> {
    try {
      throwIfAborted(this.signal);
      await assertPublicationFilesystem(
        this.plan.destination.ancestorPath,
        this.plan.destination.inputPath,
        true,
      );
      await this.validate();
      if (this.candidate.hooks?.beforeCommit) {
        await this.candidate.hooks.beforeCommit();
        await this.validateCandidate();
      }
      if (this.directories === undefined) {
        await this.traversal.publish([this.plan.destination], this.signal);
      } else {
        await assertPublishedDirectoriesCurrent(this.directories);
        await assertNewFilePlanCurrent(this.plan.destination);
      }
      throwIfAborted(this.signal);
      await this.publish();
      await this.verifyDestination();
      await this.verifyReservedDirectories();
      this.modified.push(this.plan.destination.targetPath);
      this.stage = { kind: "destination-verified" };
      const warnings =
        this.publication === "atomic-entry"
          ? await this.finishAtomicSource()
          : await this.removeLinkedSource();
      return [...warnings, ...(await this.syncVerifiedParents())];
    } catch (error) {
      if (this.stage.kind === "not-started") {
        try {
          await this.traversal.remove();
        } catch (cleanupError) {
          throw new PublicationError(
            `${errorMessage(error)} Cleanup was incomplete: ${errorMessage(cleanupError)}`,
            [],
            [],
            error,
          );
        }
      }
      throw this.publicationFailure(error, await this.syncVerifiedParents());
    }
  }

  private async validateCandidate(): Promise<void> {
    await assertEntryCurrent(this.plan.entry);
    if (this.candidate.replacement) {
      await assertSnapshotCurrent(this.candidate.replacement.snapshot);
      await assertPreparedFileCurrent(
        this.candidate.path,
        this.candidate.stats,
        this.candidate.replacement.bytes,
        "Prepared move file",
      );
    }
  }

  private async validate(): Promise<void> {
    assertMoveSnapshot(this.plan.entry, this.candidate.replacement?.snapshot);
    await assertDirectoryWritableForPublish(this.plan.entry.parentPath, this.plan.entry.inputPath);
    await this.validateCandidate();
    await assertNewFilePlanCurrent(this.plan.destination);
  }

  private async publish(): Promise<void> {
    const evidence = usesAtomicMove(this.publication)
      ? await movePreparedFileNoReplace(
          this.candidate.path,
          this.plan.destination.targetPath,
          this.candidate.stats,
        )
      : await linkEntry(
          this.candidate.path,
          this.plan.destination.targetPath,
          this.plan.entry.symbolicLink,
        );
    if (evidence.kind === "not-published") {
      throw (
        evidence.cause ??
        new Error(`Move destination appeared before commit: ${this.plan.destination.inputPath}`)
      );
    }
    this.stage = { kind: "destination-unverified" };
    if (evidence.kind === "uncertain") {
      throw evidence.error;
    }
  }

  private async verifyDestination(): Promise<void> {
    const { entry, destination } = this.plan;
    const published = await lstat(destination.targetPath, { bigint: true });
    const matches = usesAtomicMove(this.publication)
      ? samePublishedState(this.candidate.stats, published)
      : sameLinkedSnapshot(this.candidate.stats, published);
    if (!matches) {
      throw new Error(`Move destination could not be verified: ${destination.inputPath}`);
    }
    if (this.candidate.replacement) {
      const state = await readStableRegularEntry(destination.targetPath);
      if (
        !sameSnapshotStats(published, state.stats) ||
        !state.bytes.equals(this.candidate.replacement.bytes)
      ) {
        throw new Error(`Moved content could not be verified: ${destination.inputPath}`);
      }
      this.destinationFile = state;
    } else if (
      entry.linkTarget &&
      !(await readlink(destination.targetPath, { encoding: "buffer" })).equals(entry.linkTarget)
    ) {
      throw new Error(`Moved symbolic link could not be verified: ${destination.inputPath}`);
    }
    this.destinationStats = published;
    await assertNewFilePlanCurrent(destination);
  }

  private async verifyReservedDirectories(): Promise<void> {
    if (this.directories === undefined) {
      return;
    }
    try {
      await assertPublishedDirectoriesCurrent(this.directories);
    } catch (error) {
      await this.rollbackDestination(error);
      throw error;
    }
  }

  private async rollbackAtomicEntry(stats: BigIntStats): Promise<void> {
    const { entry, destination } = this.plan;
    await assertEntryParentCurrent(entry);
    const currentDestination = await lstatIfExists(destination.targetPath);
    if (
      !currentDestination ||
      !samePublishedState(stats, currentDestination) ||
      (entry.linkTarget &&
        !(await readlink(destination.targetPath, { encoding: "buffer" })).equals(entry.linkTarget))
    ) {
      throw new Error(`Move destination changed before rollback: ${destination.targetPath}`);
    }
    const restored = await movePreparedFileNoReplace(
      destination.targetPath,
      entry.actualPath,
      currentDestination,
    );
    if (restored.kind === "uncertain") {
      throw restored.error;
    }
    if (restored.kind === "not-published") {
      throw restored.cause ?? new Error("Atomic move rollback was not published");
    }
    await assertEntryParentCurrent(entry);
    const restoredEntry = await lstatIfExists(entry.actualPath);
    if (
      !restoredEntry ||
      !samePublishedState(stats, restoredEntry) ||
      (entry.linkTarget &&
        !(await readlink(entry.actualPath, { encoding: "buffer" })).equals(entry.linkTarget)) ||
      (await lstatIfExists(destination.targetPath)) !== undefined
    ) {
      throw new Error(`Move rollback could not be verified: ${entry.actualPath}`);
    }
  }

  private async rollbackDestination(failure: unknown): Promise<void> {
    const stats = this.destinationStats;
    if (!stats) {
      throw new Error(`${errorMessage(failure)} Destination rollback identity was not recorded.`, {
        cause: failure,
      });
    }
    try {
      if (usesAtomicMove(this.publication)) {
        if (this.candidate.replacement) {
          await this.restoreAtomicCandidate();
        } else {
          await this.rollbackAtomicEntry(stats);
        }
      } else {
        const { entry, destination } = this.plan;
        const target = destination.targetPath;
        const current = await lstat(target, { bigint: true });
        if (
          !samePublishedState(stats, current) ||
          (entry.linkTarget &&
            !(await readlink(target, { encoding: "buffer" })).equals(entry.linkTarget))
        ) {
          throw new Error(`Move destination changed before rollback: ${target}`);
        }
        const outcome = await unlinkOwnedPath(
          target,
          stats,
          "Move destination rollback",
          await this.verifyRollbackFile(target, stats),
        );
        if (outcome.kind !== "unlinked") {
          throw new Error(
            `Move destination location changed before rollback: ${this.plan.destination.targetPath}`,
          );
        }
      }
      this.stage = { kind: "not-started" };
    } catch (cleanupError) {
      throw new Error(
        `${errorMessage(failure)} Destination rollback was incomplete: ${errorMessage(cleanupError)}`,
        { cause: cleanupError },
      );
    }
  }

  private async verifyRollbackFile(
    target: string,
    stats: BigIntStats,
  ): Promise<FileState | undefined> {
    if (this.destinationFile || !stats.isFile()) {
      return this.destinationFile;
    }
    // A pure move does not need read access. Read its bytes only if rollback needs proof.
    const file = await readStableRegularEntry(target);
    if (!sameSnapshotStats(stats, file.stats)) {
      throw new Error(`Move destination changed before rollback: ${target}`);
    }
    return file;
  }

  private async restoreAtomicCandidate(): Promise<void> {
    const target = this.plan.destination.targetPath;
    const state = this.destinationFile;
    const current = await readStableRegularEntry(target);
    if (
      !state ||
      !sameSnapshotStats(state.stats, current.stats) ||
      !state.bytes.equals(current.bytes)
    ) {
      throw new Error(`Move destination changed before rollback: ${target}`);
    }
    const restored = await movePreparedFileNoReplace(target, this.candidate.path, current.stats);
    if (restored.kind === "uncertain") {
      throw restored.error;
    }
    if (restored.kind === "not-published") {
      throw (
        restored.cause ??
        new Error(`Atomic move candidate could not be restored at ${this.candidate.path}`)
      );
    }
    const candidate = await readStableRegularEntry(this.candidate.path);
    if (
      !samePublishedState(current.stats, candidate.stats) ||
      !current.bytes.equals(candidate.bytes)
    ) {
      throw new Error(`Atomic move candidate changed during rollback: ${this.candidate.path}`);
    }
  }

  private async syncVerifiedParents(): Promise<string[]> {
    const sourceRemoved = this.stage.kind === "source-removal-verified";
    if (!sourceRemoved && this.stage.kind !== "destination-verified") {
      return [];
    }
    const sourceParent = this.plan.entry.parentPath;
    const destinationParent = dirname(this.plan.destination.targetPath);
    const atomicEntry = this.publication === "atomic-entry";
    const parents = new Set<string>();
    if (sourceRemoved && atomicEntry) {
      parents.add(sourceParent);
    }
    // For a linked source, verified deletion already attempted to sync its parent.
    if (!sourceRemoved || atomicEntry || destinationParent !== sourceParent) {
      parents.add(destinationParent);
    }
    const warnings: string[] = [];
    for (const directory of parents) {
      const warning = await syncDirectory(directory, this.candidate.hooks?.deferParentSync);
      if (warning !== undefined) {
        warnings.push(warning);
      }
    }
    return warnings;
  }

  private async finishAtomicSource(): Promise<string[]> {
    const { entry } = this.plan;
    await assertEntryParentCurrent(entry);
    if (await lstatIfExists(entry.actualPath)) {
      throw new Error(`Move source removal could not be verified: ${entry.inputPath}`);
    }
    this.modified.push(entry.actualPath);
    this.stage = { kind: "source-removal-verified" };
    await this.candidate.hooks?.afterCommit?.();
    return [];
  }

  private async removeLinkedSource(): Promise<string[]> {
    const { entry } = this.plan;
    await this.candidate.hooks?.afterCommit?.();
    await this.candidate.hooks?.beforeSourceDelete?.();
    const sourceStats = await lstat(entry.actualPath, { bigint: true });
    if (!this.candidate.replacement && !sameLinkedSnapshot(entry.stats, sourceStats)) {
      throw new Error(`Move source changed before removal: ${entry.inputPath}`);
    }
    if (this.candidate.replacement) {
      await assertSnapshotCurrent(this.candidate.replacement.snapshot);
    }
    // Once the destination is verified, finish removal even if cancellation arrives.
    const deferParentSync = this.candidate.hooks?.deferParentSync;
    let warnings: string[];
    try {
      warnings = await publishEntryDelete(
        this.candidate.replacement ? entry : { ...entry, stats: sourceStats },
        undefined,
        deferParentSync === undefined ? undefined : { deferParentSync },
      );
    } catch (error) {
      if (error instanceof PublicationError && error.modifiedFiles.includes(entry.actualPath)) {
        this.stage = { kind: "source-removal-verified" };
      }
      throw error;
    }
    this.modified.push(entry.actualPath);
    this.stage = { kind: "source-removal-verified" };
    return warnings;
  }

  private publicationFailure(error: unknown, warnings: readonly string[]): PublicationError {
    const child = error instanceof PublicationError ? error : undefined;
    const verified = [...new Set([...this.modified, ...(child?.modifiedFiles ?? [])])];
    const uncertain = [...(child?.uncertainFiles ?? []), ...this.unverifiedPublicationPaths()];
    return new PublicationError(
      [errorMessage(error), ...warnings].join(" "),
      verified,
      [...new Set(uncertain)].filter((path) => !verified.includes(path)),
      error,
    );
  }

  private unverifiedPublicationPaths(): string[] {
    const atomicSource = usesAtomicMove(this.publication) && !this.candidate.replacement;
    switch (this.stage.kind) {
      case "not-started":
      case "source-removal-verified":
        return [];
      case "destination-unverified":
        return atomicSource
          ? [this.plan.destination.targetPath, this.plan.entry.actualPath]
          : [this.plan.destination.targetPath];
      case "destination-verified":
        return atomicSource ? [this.plan.entry.actualPath] : [];
      default: {
        const _exhaustive: never = this.stage;
        return _exhaustive;
      }
    }
  }
}

export async function publishDirectEntryMove(
  plan: ReadonlyEntryMovePlan,
  replacement?: MoveReplacement,
  signal?: AbortSignal,
  hooks?: ReadonlyEntryPublishHooks,
): Promise<string[]> {
  switch (movePublication(plan.respelling, replacement)) {
    case "respelling":
      return publishRespelling(plan, replacement, signal, hooks);
    case "linked-entry":
    case "atomic-entry":
      return publishMoveDestination(
        plan,
        { path: plan.entry.actualPath, stats: plan.entry.stats, hooks },
        signal,
      );
    case "linked-replacement":
    case "atomic-replacement":
      if (!replacement) {
        throw new Error("A replacement move requires its prepared content");
      }
      return new ReplacementMove(plan, replacement, signal, hooks).run();
  }
}

class ReplacementMove {
  private readonly plan: ReadonlyEntryMovePlan;
  private readonly replacement: MoveReplacement;
  private readonly signal: AbortSignal | undefined;
  private readonly hooks: ReadonlyEntryPublishHooks | undefined;
  private readonly directory: string;
  private readonly candidate: string;
  private directoryStats: BigIntStats | undefined;
  private candidateIdentity: BigIntStats | undefined;
  private readonly warnings: string[] = [];

  constructor(
    plan: ReadonlyEntryMovePlan,
    replacement: MoveReplacement,
    signal?: AbortSignal,
    hooks?: ReadonlyEntryPublishHooks,
  ) {
    this.plan = plan;
    this.replacement = replacement;
    this.signal = signal;
    this.hooks = hooks;
    this.directory = temporaryDirectoryPath(plan.entry.actualPath);
    this.candidate = join(this.directory, "move");
  }

  async run(): Promise<string[]> {
    const parents = new Set<string>();
    let failure: { readonly error: unknown } | undefined;
    try {
      throwIfAborted(this.signal);
      await assertPublicationFilesystem(
        this.plan.destination.ancestorPath,
        this.plan.destination.inputPath,
        true,
      );
      throwIfAborted(this.signal);
      await assertSafeToReplace(this.replacement.snapshot, this.signal);
      throwIfAborted(this.signal);
      await mkdir(this.directory, { mode: 0o700 });
      const directoryStats = await lstat(this.directory, { bigint: true });
      assertCreatedDirectoryOwner(directoryStats, this.directory);
      this.directoryStats = directoryStats;
      const candidateStats = await prepareMoveReplacement(
        {
          path: this.candidate,
          own: (identity) => {
            this.candidateIdentity = identity;
          },
        },
        this.replacement.snapshot,
        this.replacement.bytes,
        this.signal,
      );
      const publishWarnings = await publishMoveDestination(
        this.plan,
        {
          path: this.candidate,
          stats: candidateStats,
          replacement: this.replacement,
          hooks: {
            ...this.hooks,
            deferParentSync: (directory) => {
              parents.add(directory);
              return Promise.resolve();
            },
          },
        },
        this.signal,
      );
      for (const warning of publishWarnings) {
        this.warnings.push(warning);
      }
    } catch (error) {
      failure = { error };
    }
    await this.cleanup(failure?.error);
    for (const directory of parents) {
      const warning = await syncDirectory(directory, this.hooks?.deferParentSync);
      if (warning !== undefined) {
        this.warnings.push(warning);
      }
    }
    if (failure) {
      if (this.warnings.length === 0 && failure.error instanceof Error) {
        throw failure.error;
      }
      const outcome = failure.error instanceof PublicationError ? failure.error : undefined;
      throw new PublicationError(
        [errorMessage(failure.error), ...this.warnings].join(" "),
        outcome?.modifiedFiles,
        outcome?.uncertainFiles,
        failure.error,
      );
    }
    return this.warnings;
  }

  private candidateMovedOut(failure: unknown): boolean {
    if (movePublication(this.plan.respelling, this.replacement) !== "atomic-replacement") {
      return false;
    }
    if (failure === undefined) {
      return true;
    }
    return (
      failure instanceof PublicationError &&
      (failure.modifiedFiles.length > 0 || failure.uncertainFiles.length > 0)
    );
  }

  private async cleanupCandidate(
    movedOut: boolean,
  ): Promise<{ readonly issue?: string; readonly blockedDirectory: boolean }> {
    if (!this.candidateIdentity || movedOut) {
      return { blockedDirectory: false };
    }
    try {
      const outcome = await unlinkOwnedPath(
        this.candidate,
        this.candidateIdentity,
        "Prepared move file",
      );
      if (outcome.kind !== "unlinked") {
        return {
          issue: `Prepared move file is no longer at ${this.candidate}; its location is uncertain and its content may remain elsewhere`,
          blockedDirectory: false,
        };
      }
      return { blockedDirectory: false };
    } catch (error) {
      return {
        issue: `Move staging cleanup was incomplete at ${this.directory}: ${errorMessage(error)}`,
        blockedDirectory: true,
      };
    }
  }

  private async cleanup(failure?: unknown): Promise<void> {
    if (!this.directoryStats) {
      return;
    }
    const issues: string[] = [];
    const candidate = await this.cleanupCandidate(this.candidateMovedOut(failure));
    if (candidate.issue !== undefined) {
      issues.push(candidate.issue);
    }
    if (!candidate.blockedDirectory) {
      try {
        await rmdirOwnedPath(this.directory, this.directoryStats, "Move staging directory");
      } catch (error) {
        issues.push(
          `Move staging cleanup was incomplete at ${this.directory}: ${errorMessage(error)}`,
        );
      }
    }
    for (const issue of issues) {
      this.warnings.push(issue);
    }
  }
}

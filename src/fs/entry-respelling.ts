import type { BigIntStats } from "node:fs";
import { lstat, readdir, readlink, rename, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { foldName } from "../editing/text.ts";
import type {
  MoveReplacement,
  ReadonlyEntryMovePlan,
  ReadonlyEntryPublishHooks,
  ReadonlyEntrySnapshot,
} from "./contracts.ts";
import { errorMessage, isCode, PublicationError, throwIfAborted } from "./errors.ts";
import {
  readStableRegularEntry,
  sameIdentity,
  samePublishedState,
  sameSnapshotStats,
  syncDirectory,
} from "./observation.ts";
import { publishReplacement, ReplacementPublicationError } from "./replacement.ts";
import { assertEntryCurrent, assertEntryParentCurrent } from "./snapshot.ts";
import { assertPublicationFilesystem } from "./volume-support.ts";

/** Some filesystems, such as Linux vfat, treat a respelling as a rename onto itself and keep the old name. */
class SpellingKeptError extends Error {}

type RenameEvidence =
  | { readonly kind: "originalEntry"; readonly stats: BigIntStats }
  | {
      readonly kind: "verifiedReplacement";
      readonly stats: BigIntStats;
      readonly bytes: Buffer;
    };

async function listNames(directory: string, label: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if (isCode(error, "EACCES") || isCode(error, "EPERM")) {
      throw new Error(
        `Renaming ${label} to a new spelling requires a readable directory to verify the new name: ${directory}. No changes were written.`,
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * Case- and normalization-insensitive volumes resolve a respelled name to the source entry.
 * An exact listing match is a distinct hard link, which a rename would silently keep.
 */
export async function isRespelling(
  entry: ReadonlyEntrySnapshot,
  targetPath: string,
  existing: BigIntStats,
): Promise<boolean> {
  const name = basename(targetPath);
  const source = basename(entry.actualPath);
  if (name === source || foldName(name) !== foldName(source)) {
    return false;
  }
  if (!sameIdentity(entry.stats, existing)) {
    return false;
  }
  const [parent, names] = await Promise.all([
    stat(dirname(targetPath), { bigint: true }),
    listNames(dirname(targetPath), entry.inputPath),
  ]);
  return sameIdentity(entry.parentStats, parent) && !names.includes(name);
}

async function renameInPlace(
  plan: ReadonlyEntryMovePlan,
  evidence: RenameEvidence,
  signal: AbortSignal | undefined,
  hooks: ReadonlyEntryPublishHooks | undefined,
): Promise<void> {
  await hooks?.beforeCommit?.();
  if (evidence.kind === "originalEntry") {
    await assertEntryCurrent(plan.entry);
    throwIfAborted(signal);
  } else {
    await assertEntryParentCurrent(plan.entry);
    const current = await readStableRegularEntry(plan.entry.actualPath);
    if (
      !sameSnapshotStats(evidence.stats, current.stats) ||
      !current.bytes.equals(evidence.bytes)
    ) {
      throw new Error(`File changed before entry respelling: ${plan.entry.inputPath}`);
    }
    if (signal?.aborted === true) {
      throw new Error("Operation aborted before entry respelling.");
    }
  }
  await rename(plan.entry.actualPath, plan.destination.targetPath);
}

async function renameEvidence(
  plan: ReadonlyEntryMovePlan,
  replacement: MoveReplacement | undefined,
): Promise<RenameEvidence> {
  if (replacement === undefined) {
    return { kind: "originalEntry", stats: plan.entry.stats };
  }
  const current = await readStableRegularEntry(plan.entry.actualPath);
  if (!current.bytes.equals(replacement.bytes)) {
    throw new Error(`File content changed before entry respelling: ${plan.entry.inputPath}`);
  }
  return { kind: "verifiedReplacement", stats: current.stats, bytes: replacement.bytes };
}

async function verifyRespelling(
  plan: ReadonlyEntryMovePlan,
  evidence: RenameEvidence,
): Promise<void> {
  const [published, names] = await Promise.all([
    lstat(plan.destination.targetPath, { bigint: true }),
    readdir(plan.entry.parentPath),
  ]);
  const target = basename(plan.destination.targetPath);
  const renamed = sameIdentity(evidence.stats, published);
  if (evidence.kind === "originalEntry") {
    if (
      !samePublishedState(evidence.stats, published) ||
      (plan.entry.linkTarget &&
        !(await readlink(plan.destination.targetPath, { encoding: "buffer" })).equals(
          plan.entry.linkTarget,
        ))
    ) {
      throw new Error(`Move destination could not be verified: ${plan.destination.inputPath}`);
    }
  } else {
    const current = await readStableRegularEntry(plan.destination.targetPath);
    if (
      !samePublishedState(evidence.stats, current.stats) ||
      !current.bytes.equals(evidence.bytes)
    ) {
      throw new Error(`Move destination could not be verified: ${plan.destination.inputPath}`);
    }
  }
  await assertEntryParentCurrent(plan.entry);
  if (renamed && names.includes(target)) {
    return;
  }
  // The stored spelling can differ from the one the patch used to address the source.
  const kept = names.find((name) => foldName(name) === foldName(target));
  if (renamed && kept !== undefined) {
    throw new SpellingKeptError(
      `The filesystem kept the name ${join(plan.entry.parentPath, kept)}; it cannot change only the spelling of a name.`,
    );
  }
  throw new Error(`Move destination could not be verified: ${plan.destination.inputPath}`);
}

function respellingError(
  message: string,
  modifiedFiles: readonly string[],
  uncertainFiles: readonly string[],
  cause: unknown,
  warnings: readonly string[],
): PublicationError {
  if (warnings.length > 0) {
    return new ReplacementPublicationError(message, modifiedFiles, uncertainFiles, cause, {
      warnings,
      cleanupFailures: [],
    });
  }
  return new PublicationError(message, modifiedFiles, uncertainFiles, cause);
}

function verificationFailure(
  error: unknown,
  evidence: RenameEvidence,
  entryPath: string,
  both: readonly string[],
  warnings: readonly string[],
): PublicationError {
  // The verified-replacement evidence is the content-published fact; no separate list can disagree.
  const replaced = evidence.kind === "verifiedReplacement" ? [entryPath] : [];
  if (error instanceof SpellingKeptError) {
    const outcome =
      replaced.length > 0
        ? "The content change was published under the original name."
        : "No changes were written.";
    return respellingError(`${error.message} ${outcome}`, replaced, [], error, warnings);
  }
  const uncertain = both.filter((path) => !replaced.includes(path));
  return respellingError(errorMessage(error), replaced, uncertain, error, warnings);
}

/**
 * Hard-link publication cannot respell one entry, so content is replaced first and the entry
 * is then renamed in place. A failed rename after a content change reports that change.
 */
export async function publishRespelling(
  plan: ReadonlyEntryMovePlan,
  replacement: MoveReplacement | undefined,
  signal: AbortSignal | undefined,
  hooks: ReadonlyEntryPublishHooks | undefined,
): Promise<string[]> {
  const { entry, destination } = plan;
  throwIfAborted(signal);
  if (replacement === undefined) {
    await assertPublicationFilesystem(entry.parentPath, destination.inputPath, false);
  }
  await assertEntryCurrent(entry);
  const deferParentSync = hooks?.deferParentSync;
  const warnings =
    replacement === undefined
      ? []
      : await publishReplacement(
          replacement.snapshot,
          replacement.bytes,
          signal,
          deferParentSync === undefined ? undefined : { deferParentSync },
        );
  const replaced = replacement === undefined ? [] : [entry.actualPath];
  let evidence: RenameEvidence;
  try {
    evidence = await renameEvidence(plan, replacement);
    await renameInPlace(plan, evidence, signal, hooks);
  } catch (error) {
    const outcome =
      replaced.length > 0
        ? " The content change was already published under the original name."
        : "";
    throw respellingError(`${errorMessage(error)}${outcome}`, replaced, [], error, warnings);
  }
  const both = [entry.actualPath, destination.targetPath];
  try {
    await verifyRespelling(plan, evidence);
  } catch (error) {
    throw verificationFailure(error, evidence, entry.actualPath, both, warnings);
  }
  let hookFailure: { readonly error: unknown } | undefined;
  try {
    await hooks?.afterCommit?.();
  } catch (error) {
    hookFailure = { error };
  }
  const earlierWarnings = warnings.length;
  if (replacement === undefined || deferParentSync === undefined) {
    await syncRespellingParent(entry.parentPath, deferParentSync, warnings);
  }
  if (hookFailure) {
    throw respellingError(
      [errorMessage(hookFailure.error), ...warnings.slice(earlierWarnings)].join(" "),
      both,
      [],
      hookFailure.error,
      warnings,
    );
  }
  return warnings;
}

async function syncRespellingParent(
  parent: string,
  deferParentSync: ReadonlyEntryPublishHooks["deferParentSync"],
  warnings: string[],
): Promise<void> {
  const warning = await syncDirectory(parent, deferParentSync);
  if (warning !== undefined) {
    warnings.push(warning);
  }
}

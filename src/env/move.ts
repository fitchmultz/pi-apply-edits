import { PublicationError, errorMessage, required } from "../editing/contracts.ts";
import { foldName } from "../editing/text.ts";
import {
  bytesEqual,
  inspectEntryInfo,
  isDefinitePreWriteError,
  writeAndFlushFile,
} from "./fs-io.ts";
import { envBaseName, envParentDir } from "./paths.ts";
import type { EnvPlannedMutation, ParentChainExpectation } from "./planning.ts";
import {
  createCleanupContext,
  throwIfEnvAborted,
  type EnvContext,
  type EnvExecutionEnv,
} from "./types.ts";

export type MovePlan = Extract<EnvPlannedMutation, { readonly operation: "move" }>;
type EnvListDirResult = Awaited<ReturnType<NonNullable<EnvExecutionEnv["listDir"]>>>;

export type TouchDirectories = (
  directories: readonly string[],
  uncertainPaths: readonly string[],
) => Promise<void>;

export interface MoveCommitOperations {
  readonly env: EnvExecutionEnv;
  readonly context: EnvContext;
  readonly assertMoveSourceCurrent: (plan: MovePlan) => Promise<void>;
  readonly assertMoveDestinationAbsent: (plan: MovePlan) => Promise<void>;
  readonly parentChain: (
    path: string,
    windows: boolean,
    expectation: ParentChainExpectation,
  ) => Promise<string[]>;
  readonly readMoveSourceAfterWrite: (plan: MovePlan, context: EnvContext) => Promise<Uint8Array>;
  readonly warn?: ((warnings: readonly string[]) => void) | undefined;
}

function moveVerificationFailure(plan: MovePlan, message: string): PublicationError {
  return new PublicationError(
    message,
    [],
    [...new Set([plan.canonicalTarget, plan.canonicalDestination])],
  );
}

async function listDestination(
  env: EnvExecutionEnv,
  directory: string,
  context: EnvContext,
  plan: MovePlan,
): Promise<EnvListDirResult> {
  const listDir = env.listDir;
  if (listDir === undefined) {
    return { ok: true, value: [] };
  }
  try {
    return await listDir.call(env, directory, context);
  } catch (error) {
    throw moveVerificationFailure(
      plan,
      `Move destination could not be verified: ${plan.destinationDisplayPath}: ${errorMessage(error)}`,
    );
  }
}

async function verifyMoveRespelling(
  plan: MovePlan,
  edited: boolean,
  env: EnvExecutionEnv,
  context: EnvContext,
): Promise<void> {
  if (!plan.respelling || env.listDir === undefined) {
    return;
  }
  const destinationName = envBaseName(plan.canonicalDestination, plan.destinationWindows);
  const directory = envParentDir(plan.canonicalDestination, plan.destinationWindows);
  const listed = await listDestination(env, directory, createCleanupContext(context), plan);
  if (!listed.ok) {
    throw moveVerificationFailure(
      plan,
      `Move destination could not be verified: ${plan.destinationDisplayPath}: ${listed.error.message}`,
    );
  }
  if (listed.value.some((item) => item.name === destinationName)) {
    return;
  }
  const foldedName = foldName(destinationName);
  const kept = listed.value.find((item) => foldName(item.name) === foldedName);
  if (kept !== undefined) {
    const endsWithSep =
      directory.endsWith("/") || (plan.destinationWindows && directory.endsWith("\\"));
    const separator =
      plan.destinationWindows && (directory.includes("\\") || !directory.includes("/"))
        ? "\\"
        : "/";
    const keptPath = `${directory}${endsWithSep ? "" : separator}${kept.name}`;
    throw new PublicationError(
      `The filesystem kept the name ${keptPath}; it cannot change only the spelling of a name.${edited ? " The content change was published under the original name." : " No changes were written."}`,
      edited ? [plan.canonicalTarget] : [],
      [],
    );
  }
  throw moveVerificationFailure(
    plan,
    `Move destination could not be verified: ${plan.destinationDisplayPath}`,
  );
}

async function assertOriginalRespellingNameIntact(
  env: EnvExecutionEnv,
  plan: MovePlan,
  cleanup: EnvContext,
): Promise<void> {
  const originalName = envBaseName(plan.canonicalTarget, plan.windows);
  const listDir = env.listDir;
  if (listDir === undefined) {
    throw new Error(
      `Cannot verify whether original name ${originalName} is still present because listDir is unavailable`,
    );
  }
  const directory = envParentDir(plan.canonicalTarget, plan.windows);
  let listed: EnvListDirResult;
  try {
    listed = await listDir.call(env, directory, cleanup);
  } catch (error) {
    throw new Error(`Original name ${originalName} could not be verified: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  if (!listed.ok) {
    throw new Error(
      `Original name ${originalName} could not be verified: ${listed.error.message}`,
      { cause: listed.error },
    );
  }
  if (!listed.value.some((item) => item.name === originalName)) {
    throw new Error(`Original name ${originalName} is no longer present in ${directory}`);
  }
}

async function flushRestoredSourceParent(
  env: EnvExecutionEnv,
  plan: MovePlan,
  cleanup: EnvContext,
): Promise<string | undefined> {
  const parent = envParentDir(plan.inputPath, plan.windows);
  try {
    const flushedDir = await env.flushDir(parent, cleanup);
    if (!flushedDir.ok && flushedDir.error.code !== "not_supported") {
      return `Directory sync (${parent}) failed after restoring ${plan.displayPath}: ${flushedDir.error.message}.`;
    }
    return undefined;
  } catch (flushError) {
    return `Directory sync (${parent}) failed after restoring ${plan.displayPath}: ${errorMessage(flushError)}.`;
  }
}

async function restoreMoveSource(
  ops: MoveCommitOperations,
  plan: MovePlan,
  original: Uint8Array,
  renameUncertain: boolean,
  written: boolean,
  error: unknown,
): Promise<never> {
  const { env, context } = ops;
  // Mandatory cleanup must not inherit cancellation from the failed operation.
  const cleanup = createCleanupContext(context);
  let flushWarning: string | undefined;
  try {
    if (plan.respelling && renameUncertain) {
      await assertOriginalRespellingNameIntact(env, plan, cleanup);
    } else if (!plan.respelling && renameUncertain) {
      const dstInfo = await inspectEntryInfo(
        env,
        plan.destinationPath,
        plan.destinationDisplayPath,
        cleanup,
      );
      if (dstInfo !== undefined) {
        throw new Error(
          `Move destination ${plan.destinationDisplayPath} exists after rename failure`,
        );
      }
    }
    const current = await ops.readMoveSourceAfterWrite(plan, cleanup);
    if (!bytesEqual(current, original)) {
      if (!written || !bytesEqual(current, plan.nextBytes)) {
        throw new Error("Move source changed during publication");
      }
      await writeAndFlushFile(
        env,
        plan.inputPath,
        plan.displayPath,
        plan.canonicalTarget,
        original,
        cleanup,
      );
      flushWarning = await flushRestoredSourceParent(env, plan, cleanup);
      if (flushWarning !== undefined) {
        ops.warn?.([flushWarning]);
      }
    }
  } catch (rollback) {
    throw new PublicationError(
      `${errorMessage(error)} Failed to restore ${plan.displayPath}: ${errorMessage(rollback)}`,
      [],
      renameUncertain ? [plan.canonicalTarget, plan.canonicalDestination] : [plan.canonicalTarget],
      rollback,
    );
  }
  const warningNote = flushWarning === undefined ? "" : ` ${flushWarning}`;
  throw new Error(
    `${errorMessage(error)} The original content of ${plan.displayPath} is intact.${warningNote}`,
    {
      cause: error,
    },
  );
}

function withKeptDirectories(
  failure: unknown,
  directories: readonly string[],
  maybeCreated: readonly string[],
): Error | PublicationError {
  const base = failure instanceof Error ? failure : new Error(errorMessage(failure));
  if (directories.length === 0 && maybeCreated.length === 0) {
    return base;
  }
  const suffix =
    directories.length > 0
      ? `Destination directories were left in place: ${directories.join(", ")}.`
      : `Destination directories may have been left in place: ${maybeCreated.join(", ")}.`;
  const message = `${errorMessage(base)} ${suffix}`;
  return base instanceof PublicationError
    ? new PublicationError(message, base.modifiedFiles, base.uncertainFiles, base)
    : new Error(message, { cause: base });
}

async function writeAndVerifyEditedMove(
  ops: MoveCommitOperations,
  plan: MovePlan,
  original: Uint8Array,
): Promise<void> {
  const { env, context } = ops;
  let written = false;
  try {
    await writeAndFlushFile(
      env,
      plan.inputPath,
      plan.displayPath,
      plan.canonicalTarget,
      plan.nextBytes,
      context,
      () => {
        written = true;
      },
    );
  } catch (error) {
    return restoreMoveSource(ops, plan, original, false, written, error);
  }
  try {
    const current = await ops.readMoveSourceAfterWrite(plan, context);
    if (!bytesEqual(current, plan.nextBytes)) {
      throw new Error("Move source changed during publication");
    }
  } catch (error) {
    return restoreMoveSource(ops, plan, original, false, true, error);
  }
}

async function renameMoveSource(
  env: EnvExecutionEnv,
  plan: MovePlan,
  edited: boolean,
  movedPaths: readonly string[],
  context: EnvContext,
): Promise<Awaited<ReturnType<EnvExecutionEnv["renameFile"]>>> {
  try {
    return await env.renameFile(plan.inputPath, plan.destinationPath, context);
  } catch (error) {
    if (edited || error instanceof PublicationError) {
      throw error;
    }
    throw new PublicationError(
      `Failed to move ${plan.displayPath} to ${plan.destinationDisplayPath}: ${errorMessage(error)}`,
      [],
      movedPaths,
      error,
    );
  }
}

async function createDestinationDirectories(
  env: EnvExecutionEnv,
  directory: string,
  keptDirectories: readonly string[],
  context: EnvContext,
  markMaybeCreated: (dirs: readonly string[]) => void,
): Promise<void> {
  throwIfEnvAborted(context.abortSignal);
  let created: Awaited<ReturnType<EnvExecutionEnv["createDir"]>>;
  try {
    created = await env.createDir(directory, { recursive: true }, context);
  } catch (dirError) {
    markMaybeCreated(keptDirectories);
    throw dirError;
  }
  if (!created.ok) {
    if (created.error.code !== "not_found" && created.error.code !== "not_supported") {
      markMaybeCreated(keptDirectories);
    }
    throw created.error;
  }
}

export async function commitMove(
  ops: MoveCommitOperations,
  plan: MovePlan,
  touch: TouchDirectories,
): Promise<void> {
  const { env, context } = ops;
  await ops.assertMoveSourceCurrent(plan);
  await ops.assertMoveDestinationAbsent(plan);
  const directories = await ops.parentChain(plan.destinationPath, plan.destinationWindows, {
    expectedAncestor: plan.existingAncestor,
    missingSegments: plan.missingSegments,
    caseInsensitive: plan.caseInsensitive,
  });
  const keptDirectories = directories.length > 1 ? directories.slice(0, -1) : [];
  const original = plan.snapshot?.bytes;
  const edited = original !== undefined && !bytesEqual(original, plan.nextBytes);
  const movedPaths = [plan.canonicalTarget, plan.canonicalDestination];
  let renameUncertain = false;
  let renameSucceeded = false;
  let canRestore = false;
  let createdDirectories: readonly string[] = [];
  let maybeCreatedDirectories: readonly string[] = [];
  try {
    if (keptDirectories.length > 0) {
      await createDestinationDirectories(
        env,
        required(directories[0]),
        keptDirectories,
        context,
        (dirs) => {
          maybeCreatedDirectories = dirs;
        },
      );
      createdDirectories = keptDirectories;
      await ops.assertMoveSourceCurrent(plan);
    }
    if (edited) {
      throwIfEnvAborted(context.abortSignal);
      await writeAndVerifyEditedMove(ops, plan, original);
      canRestore = true;
    }
    await ops.assertMoveDestinationAbsent(plan);
    throwIfEnvAborted(context.abortSignal);
    renameUncertain = true;
    const renamed = await renameMoveSource(env, plan, edited, movedPaths, context);
    if (!renamed.ok) {
      if (isDefinitePreWriteError(renamed.error.code)) {
        renameUncertain = false;
      }
      throw new PublicationError(
        `Failed to move ${plan.displayPath} to ${plan.destinationDisplayPath}: ${renamed.error.message}`,
        [],
        renameUncertain ? movedPaths : [],
        renamed.error,
      );
    }
    renameSucceeded = true;
    directories.push(envParentDir(plan.inputPath, plan.windows));
    await touch(directories, movedPaths);
    await verifyMoveRespelling(plan, edited, env, context);
  } catch (error) {
    let failure: unknown = error;
    if (edited && canRestore && !renameSucceeded) {
      try {
        await restoreMoveSource(ops, plan, original, renameUncertain, true, error);
      } catch (restoreError) {
        failure = restoreError;
      }
    }
    throw withKeptDirectories(failure, createdDirectories, maybeCreatedDirectories);
  }
}

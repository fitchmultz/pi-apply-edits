import {
  assertRegularFileCurrent,
  hasSetIdBits,
  inspectEntryInfo,
  publishFileChange,
  readRegularFileBytes,
  sameFileInfo,
  writeAndFlushFile,
} from "./fs-io.ts";
import {
  commitMove,
  type MoveCommitOperations,
  type MovePlan,
  type TouchDirectories,
} from "./move.ts";
import { envParentDir } from "./paths.ts";
import { resolveParentChain, type EnvPlannedMutation } from "./planning.ts";
import { throwIfEnvAborted, type EnvContext, type EnvExecutionEnv } from "./types.ts";

async function assertMoveDestinationAbsent(
  env: EnvExecutionEnv,
  plan: MovePlan,
  context: EnvContext,
): Promise<void> {
  const dstInfo = await inspectEntryInfo(
    env,
    plan.destinationPath,
    plan.destinationDisplayPath,
    context,
  );
  if (plan.respelling && dstInfo?.kind === "file") {
    const current = await env.canonicalPath(plan.destinationPath, context);
    if (!current.ok) {
      if (current.error.code !== "not_found" && current.error.code !== "not_directory") {
        throw current.error;
      }
    } else if (current.value === plan.canonicalTarget) {
      return;
    }
  }
  if (dstInfo !== undefined) {
    throw new Error(
      `Move destination already exists: ${plan.destinationDisplayPath}. No changes were written.`,
    );
  }
}

async function assertMoveSourceCurrent(
  env: EnvExecutionEnv,
  plan: MovePlan,
  context: EnvContext,
): Promise<void> {
  if (plan.snapshot !== undefined) {
    await assertRegularFileCurrent(env, plan.inputPath, plan.displayPath, plan.snapshot, context);
    return;
  }
  const srcInfo = await inspectEntryInfo(env, plan.inputPath, plan.displayPath, context);
  if (srcInfo === undefined || !sameFileInfo(plan.entry, srcInfo)) {
    throw new Error(
      `File changed on disk during move: ${plan.displayPath}. No changes were written.`,
    );
  }
}

async function readMoveSourceAfterWrite(
  env: EnvExecutionEnv,
  plan: MovePlan,
  context: EnvContext,
): Promise<Uint8Array> {
  const current = await readRegularFileBytes(env, plan.inputPath, plan.displayPath, context);
  if (current === undefined) {
    throw new Error("Move source changed during publication");
  }
  if (hasSetIdBits(current.info)) {
    throw new Error("Move source gained setuid or setgid bits during publication");
  }
  if (current.info.mode !== plan.entry.mode) {
    throw new Error("Move source mode changed during publication");
  }
  return current.bytes;
}

export async function commitEnvPlan(
  env: EnvExecutionEnv,
  plan: EnvPlannedMutation,
  touch: TouchDirectories,
  warn: (warnings: readonly string[]) => void,
  context: EnvContext,
): Promise<void> {
  throwIfEnvAborted(context.abortSignal);
  switch (plan.operation) {
    case "no_change":
      await assertRegularFileCurrent(env, plan.inputPath, plan.displayPath, plan.snapshot, context);
      return;
    case "create":
    case "edit":
    case "rewrite":
    case "patch": {
      const directories =
        plan.operation === "create"
          ? await resolveParentChain(
              env,
              plan.inputPath,
              plan.windows,
              {
                expectedAncestor: plan.existingAncestor,
                missingSegments: plan.missingSegments,
                caseInsensitive: plan.caseInsensitive,
              },
              context,
            )
          : [envParentDir(plan.inputPath, plan.windows)];
      if (plan.operation === "create") {
        if (
          (await inspectEntryInfo(env, plan.inputPath, plan.displayPath, context)) !== undefined
        ) {
          throw new Error(
            `File already exists: ${plan.displayPath}. Create mode refuses to overwrite an existing target. No changes were written.`,
          );
        }
      } else {
        await assertRegularFileCurrent(
          env,
          plan.inputPath,
          plan.displayPath,
          plan.snapshot,
          context,
        );
      }
      throwIfEnvAborted(context.abortSignal);
      await writeAndFlushFile(
        env,
        plan.inputPath,
        plan.displayPath,
        plan.canonicalTarget,
        plan.nextBytes,
        context,
      );
      await touch(directories, [plan.canonicalTarget]);
      return;
    }
    case "delete": {
      const current = await inspectEntryInfo(env, plan.inputPath, plan.displayPath, context);
      if (current === undefined || !sameFileInfo(plan.entry, current)) {
        throw new Error(
          `File changed on disk during delete: ${plan.displayPath}. No changes were written.`,
        );
      }
      throwIfEnvAborted(context.abortSignal);
      await publishFileChange(`delete ${plan.displayPath}`, plan.canonicalTarget, () =>
        env.remove(plan.inputPath, { recursive: false, force: false }, context),
      );
      await touch([envParentDir(plan.inputPath, plan.windows)], [plan.canonicalTarget]);
      return;
    }
    case "move": {
      const operations: MoveCommitOperations = {
        env,
        context,
        assertMoveSourceCurrent: (target) => assertMoveSourceCurrent(env, target, context),
        assertMoveDestinationAbsent: (target) => assertMoveDestinationAbsent(env, target, context),
        parentChain: (path, windows, expectation) =>
          resolveParentChain(env, path, windows, expectation, context),
        readMoveSourceAfterWrite: (target, cleanup) =>
          readMoveSourceAfterWrite(env, target, cleanup),
        warn,
      };
      await commitMove(operations, plan, touch);
      return;
    }
  }
}

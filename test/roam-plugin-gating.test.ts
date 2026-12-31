import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  BACKGROUND_CONTEXT as context,
  isChordError,
  until,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import * as roamServer from "@earendil-works/pi-roam/v1/server";
import { ids, toolNames, within } from "@earendil-works/pi-roam/v1/testing";
import {
  ThingHarnessParts,
  type HarnessPart,
  type HarnessTool,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ApplyEditsToolsKind } from "../roam/contract.ts";
import {
  createApplyEditsWorld,
  findTool,
  invokeRoamTool,
  watchAgain,
} from "./roam-plugin-support.ts";

async function assertForbiddenUnwritten(
  outcome:
    | { readonly ok: true; readonly result: ToolExecutionResult }
    | { readonly ok: false; readonly error: unknown },
  expectedMessage: string | RegExp,
  blockedPath: string,
): Promise<void> {
  assert.equal(outcome.ok, false);
  assert.equal(isChordError(outcome.error), true);
  if (!isChordError(outcome.error)) {
    throw new Error("Expected ChordError for forbidden tool call");
  }
  assert.equal(outcome.error.code, "forbidden");
  if (typeof expectedMessage === "string") {
    assert.equal(outcome.error.message, expectedMessage);
  } else {
    assert.match(outcome.error.message, expectedMessage);
  }
  await assert.rejects(lstat(blockedPath), { code: "ENOENT" });
}

nodeTest(
  "roam worker switch gating removes disabled tools and refuses previously captured calls with forbidden",
  async (t) => {
    const { server } = await createApplyEditsWorld(t);
    const workdir = await mkdtemp(join(await realpath(tmpdir()), "pi-apply-edits-roam-switch-"));
    t.after(() => rm(workdir, { recursive: true, force: true }));

    const sessionId = ids.session("s-switch");
    const workspace = await server.workspace(sessionId);
    const thing = await server.thingIn(workspace, "Apply Edits", { disabled: [] });
    const editor = await server.person("Editor", workspace);

    const capturedOutcome = await server.giving(
      { session: sessionId, workspace },
      [thing],
      async (part, ctx, held) => {
        const onlyHeld = held[0];
        if (onlyHeld === undefined) {
          throw new Error("Expected one held Apply Edits thing");
        }
        const capturedWriteFiles = findTool(part, "write_files");
        const again = watchAgain(part);
        try {
          await server.holding(editor, workspace, thing, async (ref, editCtx) => {
            const edit = withTicks(ref, "edit");
            if (edit === undefined) {
              throw new Error("Expected edit tick");
            }
            await edit.switchTool({ tool: "write_files", on: false }, editCtx);
          });
          await again.waitRefreshed();
          const liveUse = withTicks(onlyHeld.ref, "use");
          if (liveUse === undefined) {
            throw new Error("Expected live use tick");
          }
          await until(
            liveUse.disabled,
            (off) => off.includes("write_files"),
            within("write_files disabled propagates to worker ref", ctx),
          );
          return await invokeRoamTool(
            capturedWriteFiles,
            { files: [{ path: "should-not-exist.txt", content: "blocked", mode: "create" }] },
            new NodeExecutionEnv({ cwd: workdir }),
          );
        } finally {
          again.stop();
        }
      },
    );

    const offeredAfterDisable = await server.giving(
      { session: sessionId, workspace },
      [thing],
      async (part) => toolNames(part),
    );

    await assertForbiddenUnwritten(
      capturedOutcome,
      /write_files is switched off here/u,
      join(workdir, "should-not-exist.txt"),
    );
    assert.deepEqual(offeredAfterDisable, ["apply_patch", "replace_text"]);
  },
);

nodeTest(
  "roam worker refuses previously captured tools when superseded by a nearer thing or when use grant is revoked",
  async (t) => {
    const { server } = await createApplyEditsWorld(t);
    const workdir = await mkdtemp(join(await realpath(tmpdir()), "pi-apply-edits-roam-gate-"));
    t.after(() => rm(workdir, { recursive: true, force: true }));

    const sessionId = ids.session("s-gate");
    const workspace = await server.workspace(sessionId);
    const seededOne = await server.host.get(
      roamServer.OneThing,
      { kind: ApplyEditsToolsKind.name },
      context,
    );
    const seededId = await until(
      seededOne.thing,
      (id) => id !== "",
      within("seeded Apply Edits thing in Pi", context),
    );
    const piThing = ids.thing(seededId, ApplyEditsToolsKind);
    const ownThing = await server.thingIn(workspace, "Session Override", {
      disabled: ["replace_text"],
    });

    const supersededResult = await server.giving(
      { session: sessionId, workspace },
      [piThing],
      async (beforePart, _ctx, oldHeld) => {
        const oldRef = oldHeld[0]?.ref;
        if (oldRef === undefined) {
          throw new Error("Expected held Pi thing");
        }
        const capturedOldWrite = findTool(beforePart, "write_files");
        return server.giving(
          { session: sessionId, workspace },
          [piThing, ownThing],
          async (nowPart) => {
            const oldStateKind = oldRef.state.value.kind;
            const oldAttempt = await invokeRoamTool(
              capturedOldWrite,
              { files: [{ path: "stale-write.txt", content: "stale", mode: "create" }] },
              new NodeExecutionEnv({ cwd: workdir }),
            );
            const activeAttempt = await invokeRoamTool(
              findTool(nowPart, "write_files"),
              { files: [{ path: "active-write.txt", content: "active\n", mode: "create" }] },
              new NodeExecutionEnv({ cwd: workdir }),
            );
            return { nowNames: toolNames(nowPart), oldStateKind, oldAttempt, activeAttempt };
          },
        );
      },
    );

    assert.deepEqual(supersededResult.nowNames, ["apply_patch", "write_files"]);
    assert.equal(supersededResult.oldStateKind, "live");
    await assertForbiddenUnwritten(
      supersededResult.oldAttempt,
      "apply-edits: write_files is no longer available here",
      join(workdir, "stale-write.txt"),
    );
    assert.equal(supersededResult.activeAttempt.ok, true);
    assert.equal(await readFile(join(workdir, "active-write.txt"), "utf8"), "active\n");

    const revokedOutcome = await server.giving(
      { session: sessionId, workspace },
      [ownThing],
      async (part, ctx, held) => {
        const onlyHeld = held[0];
        if (onlyHeld === undefined) {
          throw new Error("Expected held override thing");
        }
        const capturedWrite = findTool(part, "write_files");
        await server.role(workspace, ownThing, { kind: "agent", session: sessionId }, "none");
        await until(
          onlyHeld.ref.state,
          (state) => state.kind !== "live" || withTicks(onlyHeld.ref, "use") === undefined,
          within("use grant revoked on worker ref", ctx),
        );
        return invokeRoamTool(
          capturedWrite,
          { files: [{ path: "revoked-write.txt", content: "revoked", mode: "create" }] },
          new NodeExecutionEnv({ cwd: workdir }),
        );
      },
    );

    await assertForbiddenUnwritten(
      revokedOutcome,
      "apply-edits: write_files is no longer available here",
      join(workdir, "revoked-write.txt"),
    );
  },
);

nodeTest(
  "roam worker refuses tools on grant skew when held.granted lacks 'use' while ref still grants 'use'",
  async (t) => {
    const { server } = await createApplyEditsWorld(t);
    const workdir = await mkdtemp(join(await realpath(tmpdir()), "pi-apply-edits-roam-skew-"));
    t.after(() => rm(workdir, { recursive: true, force: true }));

    const sessionId = ids.session("s-grant-skew");
    const workspace = await server.workspace(sessionId);
    const thing = await server.thingIn(workspace, "Apply Edits", { disabled: [] });

    const worker = await server.worker(sessionId);
    const entry = worker
      .contributions(ThingHarnessParts)
      .flatMap(({ value }) => value)
      .find(
        (item): item is typeof item & { readonly part: NonNullable<typeof item.part> } =>
          item.kind === ApplyEditsToolsKind.name && item.part !== undefined,
      );
    if (entry === undefined) {
      throw new Error("Expected Apply Edits worker harness part");
    }
    const originalPart = entry.part;
    let capturedPartWhenSkewed: HarnessPart | undefined;
    let capturedRefStillHadUse = false;
    let capturedPriorWriteTool: HarnessTool | undefined;

    t.mock.method(
      entry,
      "part",
      (things: Parameters<typeof originalPart>[0], objects: Parameters<typeof originalPart>[1]) => {
        const normalPart = originalPart(things, objects);
        capturedPriorWriteTool = normalPart.tools?.find((tool) => tool.name === "write_files");
        const first = things[0];
        capturedRefStillHadUse = first !== undefined && withTicks(first.ref, "use") !== undefined;
        capturedPartWhenSkewed = originalPart(
          things.map((item) => ({ ...item, granted: new Set<string>() })),
          objects,
        );
        return normalPart;
      },
    );

    await server.giving({ session: sessionId, workspace }, [thing], async () => undefined);

    assert.equal(capturedRefStillHadUse, true);
    assert.deepEqual(capturedPartWhenSkewed, {});
    if (capturedPriorWriteTool === undefined) {
      throw new Error("Expected prior write_files tool captured before grant skew");
    }
    const staleAttempt = await invokeRoamTool(
      capturedPriorWriteTool,
      { files: [{ path: "skewed.txt", content: "blocked", mode: "create" }] },
      new NodeExecutionEnv({ cwd: workdir }),
    );
    await assertForbiddenUnwritten(
      staleAttempt,
      "apply-edits: write_files is no longer available here",
      join(workdir, "skewed.txt"),
    );
  },
);

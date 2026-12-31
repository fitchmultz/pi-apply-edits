import assert from "node:assert/strict";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import type { Tool } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import editingExtension from "../extensions/apply-edits.ts";
import {
  createOfflineSession,
  forbidNetwork,
  offlineRuntime,
  runtimeWorkspace,
} from "./runtime-support.ts";

nodeTest(
  "native reload and journal restore preserve history and explicit tool selection",
  async (t) => {
    const { root: cwd, cleanup } = await runtimeWorkspace(t, "pi-apply-edits-restore-");
    forbidNetwork(t);
    const agentDir = join(cwd, "agent");
    const runtime = await offlineRuntime([]);
    let api: ExtensionAPI | undefined;
    const create = async (manager: SessionManager) => {
      const { session } = await createOfflineSession({
        cwd,
        agentDir,
        cleanup,
        runtime,
        sessionManager: manager,
        tools: ["read", "apply_patch"],
        extensionFactories: [
          editingExtension,
          (pi) => {
            api = pi;
          },
        ],
      });
      await session.bindExtensions({
        mode: "print",
        onError: (error) => assert.fail(error.error),
      });
      return session;
    };
    const first = await create(SessionManager.create(cwd, join(cwd, "sessions")));
    assert(api);
    api.setActiveTools(["read", "apply_patch"]);
    // Persist the native loadout without a provider request.
    first.sessionManager.appendMessage({
      role: "system",
      content: "fixture",
      toolsAdded: first.agent.state.tools.map(
        ({ name, description, parameters, constrainedSampling }: Tool) => ({
          name,
          description,
          parameters,
          ...(constrainedSampling === undefined ? {} : { constrainedSampling }),
        }),
      ),
      timestamp: 1,
    });
    first.sessionManager.appendMessage({
      role: "user",
      content: "synthetic history",
      timestamp: 2,
    });
    const file = first.sessionManager.getSessionFile();
    assert(file !== undefined && file.length > 0);
    // Custom entries never enter model context (e.g. fitchmultz/pi appends `pi.runtime`).
    const history = (manager: SessionManager) =>
      manager.getEntries().filter((entry) => entry.type !== "custom");
    const before = history(first.sessionManager);
    await first.reload();
    assert.deepEqual(history(first.sessionManager), before);
    assert.deepEqual(api.getActiveTools(), ["read", "apply_patch"]);
    first.dispose();
    const reopened = await create(SessionManager.open(file));
    assert.deepEqual(history(reopened.sessionManager), before);
    assert.deepEqual(api.getActiveTools(), ["read", "apply_patch"]);
  },
);

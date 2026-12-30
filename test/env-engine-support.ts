import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { EditingExecution, FileStatus, ReplaceTextRequest } from "../src/editing/contracts.ts";
import type { EnvExecutionEnv } from "../src/env/types.ts";

export const before = "header\nold\nfooter\n";
export const after = "header\nnew\nfooter\n";
export const edit = (path: string, oldText = "old"): ReplaceTextRequest["files"][number] => ({
  path,
  edits: [{ oldText, newText: "new" }],
});
export const patch = (body: string): string => `*** Begin Patch\n${body}\n*** End Patch`;
export const move = patch("*** Update File: src\n*** Move to: dst\n@@\n-old\n+new");

interface EnvCall {
  method: string;
  args: unknown[];
}

interface EnvFixture {
  cwd: string;
  env: NodeExecutionEnv;
  local: NodeExecutionEnv;
  calls: EnvCall[];
  publications: () => [method: string, path: unknown][];
}

export async function setup(t: TestContext): Promise<EnvFixture> {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "apply-edits-env-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const local = new NodeExecutionEnv({ cwd });
  const calls: EnvCall[] = [];
  const env = new Proxy(local, {
    get(target, key): unknown {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]): unknown => {
        calls.push({ method: String(key), args });
        return Reflect.apply(value, target, args);
      };
    },
  });
  const publications: EnvFixture["publications"] = () =>
    calls
      .filter(({ method }) =>
        ["writeFile", "createDir", "remove", "renameFile", "flushFile", "flushDir"].includes(
          method,
        ),
      )
      .map(({ method, args }) => [method, args[0]]);
  return { cwd, env, local, calls, publications };
}

export function receipt(
  { details, summary }: EditingExecution,
  statuses: FileStatus[],
  modified: string[],
  error?: RegExp,
): void {
  assert.deepEqual(
    details.files.map((file) => file.status),
    statuses,
    summary,
  );
  assert.deepEqual(details.modifiedFiles, modified, summary);
  assert.equal(
    error === undefined ? details.error === undefined : error.test(details.error ?? ""),
    true,
    summary,
  );
}

export type EnvOverrides = { [K in keyof EnvExecutionEnv]?: EnvExecutionEnv[K] | undefined };

export function overrideEnv(base: EnvExecutionEnv, overrides: EnvOverrides): EnvExecutionEnv {
  return new Proxy(base, {
    get(target, prop): unknown {
      if (typeof prop === "string" && Object.hasOwn(overrides, prop)) {
        return Reflect.get(overrides, prop);
      }
      const value: unknown = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { FileError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { EditingExecution, FileStatus, ReplaceTextRequest } from "../src/editing/contracts.ts";
import type { EnvExecutionEnv, EnvFileInfo } from "../src/env/types.ts";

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

export interface EnvFixture {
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

export function entryInfo(
  path: string,
  kind: EnvFileInfo["kind"],
  extra?: Partial<Omit<EnvFileInfo, "path" | "kind">>,
): EnvFileInfo {
  const slash = path.lastIndexOf("/");
  const name = extra?.name ?? (slash >= 0 ? path.slice(slash + 1) : path);
  return {
    name,
    path,
    kind,
    size: extra?.size ?? (kind === "file" ? 1 : 0),
    mtimeMs: extra?.mtimeMs ?? (kind === "file" ? 1 : 0),
    ...(extra?.mode === undefined ? {} : { mode: extra.mode }),
  };
}

export interface VirtualMountOptions {
  readonly id: string;
  readonly cwd: string;
  readonly os?: string | undefined;
  readonly entries: ReadonlyMap<string, EnvFileInfo>;
  readonly canonical?: ReadonlyMap<string, string> | undefined;
  readonly dirEntries?: ReadonlyMap<string, readonly EnvFileInfo[]> | undefined;
  readonly overrides?: EnvOverrides | undefined;
}

export function createVirtualMountEnv(
  local: EnvExecutionEnv,
  options: VirtualMountOptions,
): EnvExecutionEnv {
  return overrideEnv(local, {
    id: options.id,
    os: options.os ?? "linux",
    cwd: options.cwd,
    absolutePath: async (raw) => ({
      ok: true,
      value: raw.startsWith("/") ? raw : `${options.cwd}/${raw}`,
    }),
    joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
    fileInfo: async (path) => {
      const entry = options.entries.get(path);
      return entry === undefined
        ? { ok: false, error: new FileError("not_found", "missing") }
        : { ok: true, value: entry };
    },
    canonicalPath: async (path) => ({
      ok: true,
      value: options.canonical?.get(path) ?? options.entries.get(path)?.path ?? path,
    }),
    listDir: async (path) => ({
      ok: true,
      value: options.dirEntries?.get(path) ?? [],
    }),
    ...options.overrides,
  });
}

export interface RespellEnvOptions {
  readonly id?: string | undefined;
  readonly dir?: string | undefined;
  readonly os?: string | undefined;
  readonly srcName?: string | undefined;
  readonly dstName?: string | undefined;
  readonly initialText?: string | undefined;
  readonly onWrite?: ((count: number) => Error | null) | undefined;
  readonly overrides?: EnvOverrides | undefined;
}

export interface RespellFixture {
  readonly env: EnvExecutionEnv;
  readonly dir: string;
  readonly srcPath: string;
  readonly dstPath: string;
  readonly infoObj: () => EnvFileInfo;
}

export function createRespellEnv(
  local: EnvExecutionEnv,
  options: RespellEnvOptions = {},
): RespellFixture {
  const dir = options.dir ?? "/mnt/MoveRespell";
  const srcName = options.srcName ?? "src.txt";
  const dstName = options.dstName ?? "SRC.txt";
  const srcPath = `${dir}/${srcName}`;
  const dstPath = `${dir}/${dstName}`;
  let currentBytes = new TextEncoder().encode(options.initialText ?? before);
  let writeIndex = 0;
  const dirInfo = entryInfo(dir, "directory");
  const infoObj = (): EnvFileInfo =>
    entryInfo(srcPath, "file", {
      name: srcName,
      size: currentBytes.byteLength,
      mtimeMs: 1,
      mode: 0o644,
    });
  const env = overrideEnv(local, {
    id: options.id ?? `mock:respell:${dir}:${srcName}`,
    os: options.os ?? "linux",
    cwd: dir,
    absolutePath: async (raw) => ({
      ok: true,
      value: raw.startsWith("/") || /^[A-Za-z]:/u.test(raw) ? raw : `${dir}/${raw}`,
    }),
    joinPath: async (parts) => ({ ok: true, value: parts.join("/") }),
    fileInfo: async (path) => {
      if (path === dir || path === `${dir}/`) {
        return { ok: true, value: dirInfo };
      }
      if (path === srcPath || path === dstPath) {
        return { ok: true, value: infoObj() };
      }
      return { ok: false, error: new FileError("not_found", "missing") };
    },
    canonicalPath: async (path) => ({
      ok: true,
      value: path === dstPath ? srcPath : path,
    }),
    openBinaryReader: async () => {
      const snap = currentBytes;
      const info = infoObj();
      return {
        ok: true,
        value: {
          info: async () => ({ ok: true, value: info }),
          read: async (offset, length) => ({
            ok: true,
            value: snap.subarray(offset, offset + length),
          }),
          close: async () => undefined,
        },
      };
    },
    writeFile: async (_path, content) => {
      writeIndex += 1;
      const err = options.onWrite?.(writeIndex) ?? null;
      if (err !== null) {
        return { ok: false, error: new FileError("unknown", err.message) };
      }
      currentBytes =
        typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content);
      return { ok: true, value: undefined };
    },
    flushFile: async () => ({ ok: true, value: undefined }),
    flushDir: async () => ({ ok: true, value: undefined }),
    renameFile: async () => ({ ok: true, value: undefined }),
    listDir: async () => ({ ok: true, value: [{ ...infoObj(), name: dstName }] }),
    ...options.overrides,
  });
  return { env, dir, srcPath, dstPath, infoObj };
}
// Observe the queue's abort subscription instead of relying on a particular resolution syscall.
export async function enqueue<T>(
  run: (signal: AbortSignal) => Promise<T>,
): Promise<{ readonly result: Promise<T>; readonly controller: AbortController }> {
  const controller = new AbortController();
  const resolved: PromiseWithResolvers<void> = Promise.withResolvers();
  const { signal } = controller;
  const add = signal.addEventListener.bind(signal);
  signal.addEventListener = (...args) => {
    add(...args);
    if (args[0] === "abort") {
      resolved.resolve();
    }
  };
  const result = run(signal);
  await resolved.promise;
  assert.equal(
    getEventListeners(controller.signal, "abort").length,
    1,
    "waiter has not reached a held queue slot",
  );
  return { result, controller };
}

import assert from "node:assert/strict";
import { cp, mkdtempDisposable, symlink } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestContext, type MockTracker } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as editing from "../src/apply-edits.ts";
import * as queue from "../src/editing/queue.ts";
import * as filesystem from "../src/file-system.ts";
import * as platform from "../src/fs/platform.ts";
import * as volume from "../src/fs/volume-support.ts";

/** Verify the copied module against its real exports before exposing its source types. */
export async function loadPrivateModule<M extends Readonly<Record<string, unknown>>>(
  source: string,
  name: string,
  original: M,
): Promise<M> {
  const candidate: unknown = await import(pathToFileURL(join(source, `${name}.ts`)).href);
  function matches(value: unknown): value is M {
    return (
      typeof value === "object" &&
      value !== null &&
      Object.entries(original).every(
        ([key, expected]) =>
          Object.hasOwn(value, key) && typeof Reflect.get(value, key) === typeof expected,
      )
    );
  }
  assert(matches(candidate), `Private module exports differ from source: ${name}`);
  return candidate;
}

interface PrivateSourceOptions {
  readonly native?: boolean | undefined;
  /** Install the interception before the first platform and volume capability checks. */
  readonly coldStart?: boolean | undefined;
  readonly setup?: (root: string, mock: MockTracker) => Promise<void>;
}

export async function withPrivateSources(
  patch: (tracker: MockTracker) => void,
  run: (source: string) => Promise<void>,
  options: PrivateSourceOptions = {},
): Promise<void> {
  const t = getTestContext();
  assert(t && "mock" in t);
  await using directory = await mkdtempDisposable(join(tmpdir(), "pi-edit-race-"));
  const source = join(directory.path, "src");
  // Copy the entire graph so queues and capability caches are private to this fixture.
  await cp(new URL("../src", import.meta.url), source, { recursive: true });
  for (const name of options.native === false ? ["node_modules"] : ["node_modules", "native"]) {
    await symlink(
      fileURLToPath(new URL(`../${name}`, import.meta.url)),
      join(directory.path, name),
      "junction",
    );
  }
  try {
    await options.setup?.(directory.path, t.mock);
    if (options.coldStart !== true) {
      // Keep one-time probe syscalls out of the interception unless the probe is under test.
      const privatePlatform = await loadPrivateModule(source, "fs/platform", platform);
      const privateVolume = await loadPrivateModule(source, "fs/volume-support", volume);
      await privatePlatform.replacementSupportInfo();
      await privateVolume.assertPublicationFilesystem(directory.path, "probe", false);
    }
    patch(t.mock);
    syncBuiltinESMExports();
    await run(source);
  } finally {
    t.mock.reset();
    syncBuiltinESMExports();
  }
}

export async function withRacingFileSystem(
  patch: (tracker: MockTracker) => void,
  run: (module: typeof filesystem) => Promise<void>,
  options?: PrivateSourceOptions,
): Promise<void> {
  await withPrivateSources(
    patch,
    async (source) => run(await loadPrivateModule(source, "file-system", filesystem)),
    options,
  );
}

export async function withRacingEditing(
  patch: (tracker: MockTracker) => void,
  run: (module: typeof editing, registered: () => Promise<void>) => Promise<void>,
  options?: PrivateSourceOptions,
): Promise<void> {
  // Only editing races need the real host queue. Load it before intercepting filesystem calls.
  const pi = await import("@earendil-works/pi-coding-agent");
  await withPrivateSources(
    patch,
    async (source) => {
      const loaded = await loadPrivateModule(source, "apply-edits", editing);
      const privateQueue = await loadPrivateModule(source, "editing/queue", queue);
      privateQueue.setDefaultMutationQueueAdapter(pi);
      await run(loaded, async () => {
        // Queue a marker behind discovery without waiting for publication of held keys.
        await privateQueue.registerMutation(() =>
          Promise.resolve({ operation: Promise.resolve() }),
        );
      });
    },
    options,
  );
}

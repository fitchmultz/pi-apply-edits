import assert from "node:assert/strict";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, type MockTracker } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as pi from "@earendil-works/pi-coding-agent";
import * as filesystem from "../src/file-system.ts";
import * as editing from "../src/apply-edits.ts";
import type { registerMutation, setDefaultMutationQueueAdapter } from "../src/editing/queue.ts";

type FileSystemModule = Readonly<
  Pick<
    typeof filesystem,
    | "captureEntrySnapshot"
    | "captureSnapshot"
    | "planEntryMove"
    | "planNewFile"
    | "preparePlannedNestedFiles"
    | "publishEntryMove"
    | "publishNewFile"
    | "publishPreparedNestedFiles"
    | "publishReplacement"
    | "supportsExistingFileReplacement"
  >
>;
type EditingModule = Readonly<typeof editing>;

interface VolumeSupportModule {
  readonly assertPublicationFilesystem: (
    directory: string,
    label: string,
    requireLinks: boolean,
  ) => Promise<void>;
}

interface PlatformSupportModule {
  readonly replacementSupportInfo: () => Promise<unknown>;
}

function isNamespace(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

// Only repository-controlled modules copied below are loaded. Verify their export
// shape before exposing the corresponding compile-time module contract.
function isFileSystemModule(value: unknown): value is FileSystemModule {
  return (
    isNamespace(value) &&
    Object.entries(filesystem).every(([name, original]) => typeof value[name] === typeof original)
  );
}

function isEditingModule(value: unknown): value is EditingModule {
  return (
    isNamespace(value) &&
    Object.entries(editing).every(([name, original]) => typeof value[name] === typeof original)
  );
}

function isVolumeSupportModule(value: unknown): value is VolumeSupportModule {
  return isNamespace(value) && typeof value["assertPublicationFilesystem"] === "function";
}

function isPlatformSupportModule(value: unknown): value is PlatformSupportModule {
  return isNamespace(value) && typeof value["replacementSupportInfo"] === "function";
}

/**
 * Private modules probe each filesystem once, before their first publication there. Probing the
 * temporary filesystem first keeps the probe's private files out of the syscalls a test intercepts.
 */
async function probeTemporaryFilesystem(source: string): Promise<void> {
  const volume: unknown = await import(pathToFileURL(join(source, "fs", "volume-support.ts")).href);
  assert(isVolumeSupportModule(volume), "private volume-support module exports differ from source");
  const platform: unknown = await import(pathToFileURL(join(source, "fs", "platform.ts")).href);
  assert(isPlatformSupportModule(platform), "private platform module exports differ from source");
  const directory = await mkdtemp(join(tmpdir(), "pi-edit-race-probe-"));
  try {
    await platform.replacementSupportInfo();
    await volume.assertPublicationFilesystem(directory, "probe", false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

interface PrivateSourceOptions {
  readonly native?: boolean | undefined;
  /** Install the interception before the first platform and volume capability checks. */
  readonly coldStart?: boolean;
}

async function withPrivateSources(
  patch: (tracker: MockTracker) => void,
  run: (source: string) => Promise<void>,
  options: PrivateSourceOptions = {},
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "pi-edit-race-modules-"));
  try {
    // Copy the entire relative graph: publication and queue owners must have private
    // module state even after production decomposition. Native modules stay shared.
    await cp(new URL("../src", import.meta.url), join(directory, "src"), { recursive: true });
    await symlink(
      fileURLToPath(new URL("../node_modules", import.meta.url)),
      join(directory, "node_modules"),
      "junction",
    );
    if (options.native !== false) {
      await symlink(
        fileURLToPath(new URL("../native", import.meta.url)),
        join(directory, "native"),
        "junction",
      );
    }
    if (options.coldStart !== true) {
      await probeTemporaryFilesystem(join(directory, "src"));
    }
    patch(mock);
    syncBuiltinESMExports();
    await run(join(directory, "src"));
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    await rm(directory, { recursive: true, force: true });
  }
}

export async function withRacingFileSystem(
  patch: (tracker: MockTracker) => void,
  run: (module: FileSystemModule) => Promise<void>,
  options: PrivateSourceOptions = {},
): Promise<void> {
  await withPrivateSources(
    patch,
    async (source) => {
      const loaded: unknown = await import(pathToFileURL(join(source, "file-system.ts")).href);
      assert(isFileSystemModule(loaded), "private filesystem module exports differ from source");
      await run(loaded);
    },
    options,
  );
}

export async function withRacingEditing(
  patch: (tracker: MockTracker) => void,
  run: (module: EditingModule, registered: () => Promise<void>) => Promise<void>,
  options: PrivateSourceOptions = {},
): Promise<void> {
  await withPrivateSources(
    patch,
    async (source) => {
      const loaded: unknown = await import(pathToFileURL(join(source, "apply-edits.ts")).href);
      assert(isEditingModule(loaded), "private editing module exports differ from source");
      const queue: unknown = await import(pathToFileURL(join(source, "editing/queue.ts")).href);
      assert(isQueue(queue));
      queue.setDefaultMutationQueueAdapter(pi);
      await run(loaded, async () => {
        // Queue a marker behind discovery, without waiting for publication of held keys.
        await queue.registerMutation(() => Promise.resolve({ operation: Promise.resolve() }));
      });
    },
    options,
  );
}

function isQueue(value: unknown): value is {
  readonly registerMutation: typeof registerMutation;
  readonly setDefaultMutationQueueAdapter: typeof setDefaultMutationQueueAdapter;
} {
  return (
    isNamespace(value) &&
    typeof value["registerMutation"] === "function" &&
    typeof value["setDefaultMutationQueueAdapter"] === "function"
  );
}

import assert from "node:assert/strict";
import nodeFs, { type PathLike } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, type MockTracker, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { chmodOwnedDirectory, unlinkOwnedPath } from "../src/fs/cleanup.ts";
import type { PublicationError } from "../src/fs/errors.ts";
import type {
  planEntryMove,
  publishDirectEntryMove,
  publishMoveDestination,
} from "../src/fs/entry-move.ts";
import type { publishEntryDelete } from "../src/fs/entry-delete.ts";
import type { publishRespelling } from "../src/fs/entry-respelling.ts";
import type { planNewFile } from "../src/fs/planning.ts";
import type { ReplacementPublicationError } from "../src/fs/replacement.ts";
import type { publishSingleNewFile } from "../src/fs/single-create.ts";
import type { captureEntrySnapshot, captureSnapshot } from "../src/fs/snapshot.ts";
import type { preparePlannedNestedFiles } from "../src/fs/nested-staging.ts";
import type { publishPreparedNestedFiles } from "../src/fs/nested-publication.ts";
import type { clonePrivateFile } from "../src/fs/platform.ts";
import type { runWithUnsupportedFilesystemHandler } from "../src/fs/support.ts";

export async function fixture(t: TestContext): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), "pi-fs-hardening-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

export function pathText(value: PathLike): string {
  return typeof value === "string" ? value : value.toString();
}

function isNamespace(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

export interface CleanupModule {
  readonly unlinkOwnedPath: typeof unlinkOwnedPath;
  readonly chmodOwnedDirectory: typeof chmodOwnedDirectory;
}

export interface SingleCreateModule {
  readonly publishSingleNewFile: typeof publishSingleNewFile;
}

export interface EntryRespellingModule {
  readonly publishRespelling: typeof publishRespelling;
}

export interface EntryMoveModule {
  readonly planEntryMove: typeof planEntryMove;
  readonly publishMoveDestination: typeof publishMoveDestination;
  readonly publishDirectEntryMove: typeof publishDirectEntryMove;
}

export interface EntryDeleteModule {
  readonly publishEntryDelete: typeof publishEntryDelete;
}

export interface PlanningModule {
  readonly planNewFile: typeof planNewFile;
}

export interface SnapshotModule {
  readonly captureEntrySnapshot: typeof captureEntrySnapshot;
  readonly captureSnapshot: typeof captureSnapshot;
}

export interface ReplacementModule {
  readonly ReplacementPublicationError: typeof ReplacementPublicationError;
}

export interface ErrorsModule {
  readonly PublicationError: typeof PublicationError;
}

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

export interface PrivateFsModules {
  readonly cleanup: CleanupModule;
  readonly singleCreate: SingleCreateModule;
  readonly entryRespelling: EntryRespellingModule;
  readonly entryMove: EntryMoveModule;
  readonly entryDelete: EntryDeleteModule;
  readonly planning: PlanningModule;
  readonly snapshot: SnapshotModule;
  readonly replacement: ReplacementModule;
  readonly errors: ErrorsModule;
  readonly stage: typeof preparePlannedNestedFiles;
  readonly publishStaged: typeof publishPreparedNestedFiles;
  readonly clonePrivate: typeof clonePrivateFile;
  readonly onUnsupported: typeof runWithUnsupportedFilesystemHandler;
}

function isSupportModule(value: unknown): value is {
  readonly runWithUnsupportedFilesystemHandler: typeof runWithUnsupportedFilesystemHandler;
} {
  return hasFunctions(value, ["runWithUnsupportedFilesystemHandler"]);
}

function isStagingModule(
  value: unknown,
): value is { readonly preparePlannedNestedFiles: typeof preparePlannedNestedFiles } {
  return hasFunctions(value, ["preparePlannedNestedFiles"]);
}

function isNestedPublicationModule(
  value: unknown,
): value is { readonly publishPreparedNestedFiles: typeof publishPreparedNestedFiles } {
  return hasFunctions(value, ["publishPreparedNestedFiles"]);
}

function isCloneModule(
  value: unknown,
): value is { readonly clonePrivateFile: typeof clonePrivateFile } {
  return hasFunctions(value, ["clonePrivateFile"]);
}

function hasFunctions(
  value: unknown,
  names: readonly string[],
): value is Readonly<Record<string, unknown>> {
  return isNamespace(value) && names.every((name) => typeof value[name] === "function");
}

function isCleanupModule(value: unknown): value is CleanupModule {
  return hasFunctions(value, ["unlinkOwnedPath", "chmodOwnedDirectory"]);
}

function isSingleCreateModule(value: unknown): value is SingleCreateModule {
  return hasFunctions(value, ["publishSingleNewFile"]);
}

function isEntryRespellingModule(value: unknown): value is EntryRespellingModule {
  return hasFunctions(value, ["publishRespelling"]);
}

function isEntryMoveModule(value: unknown): value is EntryMoveModule {
  return hasFunctions(value, ["planEntryMove", "publishMoveDestination", "publishDirectEntryMove"]);
}

function isEntryDeleteModule(value: unknown): value is EntryDeleteModule {
  return hasFunctions(value, ["publishEntryDelete"]);
}

function isPlanningModule(value: unknown): value is PlanningModule {
  return hasFunctions(value, ["planNewFile"]);
}

function isSnapshotModule(value: unknown): value is SnapshotModule {
  return hasFunctions(value, ["captureEntrySnapshot", "captureSnapshot"]);
}

function isReplacementModule(value: unknown): value is ReplacementModule {
  return hasFunctions(value, ["ReplacementPublicationError"]);
}

function isErrorsModule(value: unknown): value is ErrorsModule {
  return hasFunctions(value, ["PublicationError"]);
}

function isVolumeSupportModule(value: unknown): value is VolumeSupportModule {
  return hasFunctions(value, ["assertPublicationFilesystem"]);
}

function isPlatformSupportModule(value: unknown): value is PlatformSupportModule {
  return hasFunctions(value, ["replacementSupportInfo"]);
}

async function createFakeAndroidPrefix(root: string): Promise<string> {
  const prefix = join(root, "fake-termux");
  const bin = join(prefix, "bin");
  await mkdir(bin, { recursive: true });
  const node = process.execPath;
  const cpScript = [
    `#!${node}`,
    'import { copyFileSync, chmodSync } from "node:fs";',
    "const args = process.argv.slice(2);",
    'if (args.includes("--version")) { console.log("cp (GNU coreutils) 9.5"); process.exit(0); }',
    'const sep = args.indexOf("--");',
    "const [src, dst] = sep >= 0 ? args.slice(sep + 1) : args.slice(-2);",
    "copyFileSync(src, dst);",
    "chmodSync(dst, 0o600);",
  ].join("\n");
  const mvScript = [
    `#!${node}`,
    'import { existsSync, lstatSync, renameSync } from "node:fs";',
    "const args = process.argv.slice(2);",
    'if (args.includes("--version")) { console.log("mv (GNU coreutils) 9.5"); process.exit(0); }',
    'const exchange = args.includes("--exchange");',
    'const noClobber = args.includes("--no-clobber");',
    'const sep = args.indexOf("--");',
    "const [src, dst] = sep >= 0 ? args.slice(sep + 1) : args.slice(-2);",
    "if (exchange) {",
    "  const tmp = `${dst}.swap-${process.pid}`;",
    "  renameSync(dst, tmp);",
    "  renameSync(src, dst);",
    "  renameSync(tmp, src);",
    "  process.exit(0);",
    "}",
    "if (noClobber) {",
    "  try { lstatSync(dst); process.exit(0); } catch {}",
    "  renameSync(src, dst);",
    "  process.exit(0);",
    "}",
    "if (existsSync(src)) { renameSync(src, dst); }",
  ].join("\n");
  const getfaclScript = [`#!${node}`, 'console.log("user::rw-\\ngroup::---\\nother::---");'].join(
    "\n",
  );
  const getfattrScript = [`#!${node}`, 'console.log("");'].join("\n");
  for (const [name, content] of [
    ["cp", cpScript],
    ["mv", mvScript],
    ["getfacl", getfaclScript],
    ["getfattr", getfattrScript],
  ]) {
    const file = join(bin, name ?? "");
    await writeFile(file, content ?? "", { mode: 0o755 });
  }
  return prefix;
}

async function loadPrivateFsModules(sourceDir: string): Promise<PrivateFsModules> {
  const load = (rel: string): Promise<unknown> => import(pathToFileURL(join(sourceDir, rel)).href);
  const cleanup = await load("fs/cleanup.ts");
  const singleCreate = await load("fs/single-create.ts");
  const entryRespelling = await load("fs/entry-respelling.ts");
  const entryMove = await load("fs/entry-move.ts");
  const entryDelete = await load("fs/entry-delete.ts");
  const planning = await load("fs/planning.ts");
  const snapshot = await load("fs/snapshot.ts");
  const replacement = await load("fs/replacement.ts");
  const errors = await load("fs/errors.ts");
  const staging = await load("fs/nested-staging.ts");
  const nestedPublication = await load("fs/nested-publication.ts");
  const platform = await load("fs/platform.ts");
  const support = await load("fs/support.ts");
  assert(isCleanupModule(cleanup));
  assert(isSingleCreateModule(singleCreate));
  assert(isEntryRespellingModule(entryRespelling));
  assert(isEntryMoveModule(entryMove));
  assert(isEntryDeleteModule(entryDelete));
  assert(isPlanningModule(planning));
  assert(isSnapshotModule(snapshot));
  assert(isReplacementModule(replacement));
  assert(isErrorsModule(errors));
  assert(isStagingModule(staging));
  assert(isNestedPublicationModule(nestedPublication));
  assert(isCloneModule(platform));
  assert(isSupportModule(support));
  return {
    cleanup,
    singleCreate,
    entryRespelling,
    entryMove,
    entryDelete,
    planning,
    snapshot,
    replacement,
    errors,
    stage: staging.preparePlannedNestedFiles,
    publishStaged: nestedPublication.publishPreparedNestedFiles,
    clonePrivate: platform.clonePrivateFile,
    onUnsupported: support.runWithUnsupportedFilesystemHandler,
  };
}

async function probePrivateVolume(sourceDir: string): Promise<void> {
  const volume: unknown = await import(
    pathToFileURL(join(sourceDir, "fs", "volume-support.ts")).href
  );
  const platform: unknown = await import(pathToFileURL(join(sourceDir, "fs", "platform.ts")).href);
  if (!isVolumeSupportModule(volume) || !isPlatformSupportModule(platform)) {
    throw new Error("Private probe module exports differ from source");
  }
  const probeDir = await mkdtemp(join(tmpdir(), "pi-fs-hardening-probe-"));
  try {
    await platform.replacementSupportInfo();
    await volume.assertPublicationFilesystem(probeDir, "probe", false);
  } finally {
    await rm(probeDir, { recursive: true, force: true });
  }
}

export interface PrivateFsOptions {
  readonly simulateAndroid?: boolean | undefined;
  readonly skipProbe?: boolean | undefined;
}

export interface PrivateFsSession {
  readonly modules: PrivateFsModules;
  readonly close: () => Promise<void>;
}

export async function openPrivateFs(
  patch: (tracker: MockTracker) => void,
  options: PrivateFsOptions = {},
): Promise<PrivateFsSession> {
  const dir = await mkdtemp(join(tmpdir(), "pi-fs-hardening-mod-"));
  const originalPlatform = process.platform;
  const originalPrefix = process.env["PREFIX"];
  const close = async (): Promise<void> => {
    mock.restoreAll();
    syncBuiltinESMExports();
    if (options.simulateAndroid === true) {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      if (originalPrefix === undefined) {
        delete process.env["PREFIX"];
      } else {
        process.env["PREFIX"] = originalPrefix;
      }
    }
    await rm(dir, { recursive: true, force: true });
  };
  try {
    await nodeFs.promises.cp(new URL("../src", import.meta.url), join(dir, "src"), {
      recursive: true,
    });
    await symlink(
      fileURLToPath(new URL("../node_modules", import.meta.url)),
      join(dir, "node_modules"),
      "junction",
    );
    await symlink(
      fileURLToPath(new URL("../native", import.meta.url)),
      join(dir, "native"),
      "junction",
    );
    if (options.simulateAndroid === true) {
      const prefix = await createFakeAndroidPrefix(dir);
      process.env["PREFIX"] = prefix;
      Object.defineProperty(process, "platform", { value: "android", configurable: true });
    }
    const sourceDir = join(dir, "src");
    if (options.skipProbe !== true) {
      await probePrivateVolume(sourceDir);
    }
    patch(mock);
    syncBuiltinESMExports();
    const modules = await loadPrivateFsModules(sourceDir);
    return { modules, close };
  } catch (error) {
    await close();
    throw error;
  }
}

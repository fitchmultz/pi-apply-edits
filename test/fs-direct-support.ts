import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MockTracker } from "node:test";
import * as entryMove from "../src/fs/entry-move.ts";
import * as entryRespelling from "../src/fs/entry-respelling.ts";
import * as errors from "../src/fs/errors.ts";
import * as nestedPublication from "../src/fs/nested-publication.ts";
import * as nestedStaging from "../src/fs/nested-staging.ts";
import * as planning from "../src/fs/planning.ts";
import * as platform from "../src/fs/platform.ts";
import * as replacement from "../src/fs/replacement.ts";
import * as singleCreate from "../src/fs/single-create.ts";
import * as snapshot from "../src/fs/snapshot.ts";
import * as support from "../src/fs/support.ts";
import { loadPrivateModule, withPrivateSources } from "./racing.ts";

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
  for (const [name, content] of Object.entries({
    cp: cpScript,
    mv: mvScript,
    getfacl: getfaclScript,
    getfattr: getfattrScript,
  })) {
    await writeFile(join(bin, name), content, { mode: 0o755 });
  }
  return prefix;
}

async function loadPrivateFsModules(source: string) {
  return {
    entryMove: await loadPrivateModule(source, "fs/entry-move", entryMove),
    entryRespelling: await loadPrivateModule(source, "fs/entry-respelling", entryRespelling),
    errors: await loadPrivateModule(source, "fs/errors", errors),
    planning: await loadPrivateModule(source, "fs/planning", planning),
    replacement: await loadPrivateModule(source, "fs/replacement", replacement),
    singleCreate: await loadPrivateModule(source, "fs/single-create", singleCreate),
    snapshot: await loadPrivateModule(source, "fs/snapshot", snapshot),
    stage: (await loadPrivateModule(source, "fs/nested-staging", nestedStaging))
      .preparePlannedNestedFiles,
    publishStaged: (await loadPrivateModule(source, "fs/nested-publication", nestedPublication))
      .publishPreparedNestedFiles,
    clonePrivate: (await loadPrivateModule(source, "fs/platform", platform)).clonePrivateFile,
    onUnsupported: (await loadPrivateModule(source, "fs/support", support))
      .runWithUnsupportedFilesystemHandler,
  };
}

interface PrivateFsOptions {
  readonly simulateAndroid?: boolean | undefined;
  readonly skipProbe?: boolean | undefined;
}

export async function withPrivateFs(
  patch: (tracker: MockTracker) => void,
  run: (modules: Awaited<ReturnType<typeof loadPrivateFsModules>>) => Promise<void>,
  options: PrivateFsOptions = {},
): Promise<void> {
  await withPrivateSources(patch, async (source) => run(await loadPrivateFsModules(source)), {
    coldStart: options.skipProbe,
    async setup(root, mock) {
      if (options.simulateAndroid === true) {
        mock.property(process, "env", {
          ...process.env,
          PREFIX: await createFakeAndroidPrefix(root),
        });
        mock.property(process, "platform", "android");
      }
    },
  });
}

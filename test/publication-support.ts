import nodeFs from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MockTracker } from "node:test";
import type { ReadonlyApplyEditsBatchDetails } from "../src/editing/contracts.ts";
import { filePath } from "./editing-support.ts";

export interface FileOutcomeSummary {
  readonly path: string;
  readonly status: string;
  readonly editsApplied: number;
}

export async function withFakeAndroidEnvironment(
  run: (bin: string) => Promise<void>,
): Promise<void> {
  const bin = await mkdtemp(join(tmpdir(), "pi-fake-android-"));
  const originalPath = process.env["PATH"];
  const originalPrefix = process.env["PREFIX"];
  const originalPlatform = process.platform;
  const versionScript = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "GNU coreutils 9.4"
  exit 0
fi
exit 0
`;
  const cpScript = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("cp (GNU coreutils) 9.4\\n");
  process.exit(0);
}
const [source, target] = args.slice(-2);
if (!args.includes("--attributes-only")) fs.copyFileSync(source, target);
fs.chmodSync(target, fs.statSync(source).mode & 0o7777);
`;
  const aclScript = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("getfacl 2.3.2\\n");
  process.exit(0);
}
const path = args.at(-1);
fs.appendFileSync(${JSON.stringify(join(bin, "acl-log"))}, path + "\\n");
const mode = fs.statSync(path).mode;
for (const [name, shift] of [["user", 6], ["group", 3], ["other", 0]]) {
  const bits = mode >> shift;
  const permissions = [4, 2, 1].map((bit, index) => bits & bit ? "rwx"[index] : "-").join("");
  process.stdout.write(name + "::" + permissions + "\\n");
}
`;
  const mvScript = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("mv (GNU coreutils) 9.4\\n");
  process.exit(0);
}
const operation = args[0];
const source = args[2];
const target = args[3];
if (process.env.FAKE_MV_LOG) fs.appendFileSync(process.env.FAKE_MV_LOG, operation + "\\n");
if (operation === "--exchange") {
  const swap = source + ".swap-" + process.pid;
  fs.renameSync(source, swap);
  fs.renameSync(target, source);
  fs.renameSync(swap, target);
} else if (operation === "--no-clobber") {
  if (!fs.existsSync(target)) fs.renameSync(source, target);
}
if (
  process.env.FAKE_MV_MARKER &&
  (!process.env.FAKE_MV_TARGET || target === process.env.FAKE_MV_TARGET)
) {
  fs.writeFileSync(process.env.FAKE_MV_MARKER, "moved");
}
`;
  const scripts: readonly [string, string][] = [
    ["cp", cpScript],
    ["getfacl", aclScript],
    ["getfattr", versionScript],
    ["mv", mvScript],
  ];
  try {
    await Promise.all(
      scripts.map(async ([name, body]) => {
        const path = join(bin, name);
        await writeFile(path, body);
        await chmod(path, 0o755);
      }),
    );
    process.env["PATH"] = `${bin}:${originalPath ?? ""}`;
    delete process.env["PREFIX"];
    Object.defineProperty(process, "platform", { value: "android", configurable: true });
    await run(bin);
  } finally {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    if (originalPath === undefined) {
      delete process.env["PATH"];
    } else {
      process.env["PATH"] = originalPath;
    }
    if (originalPrefix === undefined) {
      delete process.env["PREFIX"];
    } else {
      process.env["PREFIX"] = originalPrefix;
    }
    delete process.env["FAKE_MV_LOG"];
    delete process.env["FAKE_MV_MARKER"];
    delete process.env["FAKE_MV_TARGET"];
    await rm(bin, { recursive: true, force: true });
  }
}

export function refuseLinkTo(mock: MockTracker, target: string): void {
  const originalLink = nodeFs.promises.link;
  mock.method(
    nodeFs.promises,
    "link",
    async (...args: Readonly<Parameters<typeof originalLink>>) => {
      if (filePath(args[1]) === target) {
        throw Object.assign(new Error("forced link refusal"), { code: "EPERM" });
      }
      return originalLink(...args);
    },
  );
}

export function fileOutcomes(details: ReadonlyApplyEditsBatchDetails): FileOutcomeSummary[] {
  return details.files.map(({ path, status, editsApplied }) => ({ path, status, editsApplied }));
}

export async function existingText(path: string): Promise<string | null> {
  return nodeFs.existsSync(path) ? readFile(path, "utf8") : null;
}

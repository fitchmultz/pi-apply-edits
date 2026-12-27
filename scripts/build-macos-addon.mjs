import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";

const native = resolve(import.meta.dirname, "../native");
const source = resolve(native, "macos-acl.c");

/** @returns {string} SHA-256 of the C source and build recipe, separated by NUL. */
export function sourceDigest() {
  return createHash("sha256")
    .update(readFileSync(source))
    .update("\0")
    .update(readFileSync(import.meta.filename))
    .digest("hex");
}

if (import.meta.main) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("Build the macOS addon with Apple Silicon Node and the macOS SDK");
  }
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  execFileSync(
    "cc",
    [
      "-std=c23",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-Wpedantic",
      "-O2",
      "-bundle",
      "-undefined",
      "dynamic_lookup",
      "-arch",
      "arm64",
      "-mmacosx-version-min=11.0",
      `-DPI_APPLY_EDITS_SOURCE_DIGEST="${sourceDigest()}"`,
      "-isystem",
      resolve(dirname(process.execPath), "../include/node"),
      source,
      "-o",
      values.out ?? resolve(native, "darwin-arm64.node"),
    ],
    { stdio: "inherit" },
  );
}

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { cFlags, nativeDigest, nodeHeaders } from "./native.mjs";

const native = resolve(import.meta.dirname, "../native");
const source = resolve(native, "macos-acl.c");

/** @returns {string} SHA-256 of the C source and build recipe. */
export function sourceDigest() {
  return nativeDigest(source, import.meta.filename);
}

if (import.meta.main) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("Build the macOS addon with Apple Silicon Node and the macOS SDK");
  }
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  execFileSync(
    process.env["CC"] ?? "cc",
    [
      ...cFlags,
      "-O2",
      "-fvisibility=hidden",
      "-bundle",
      "-undefined",
      "dynamic_lookup",
      "-arch",
      "arm64",
      "-mmacosx-version-min=11.0",
      `-DPI_APPLY_EDITS_SOURCE_DIGEST="${sourceDigest()}"`,
      "-isystem",
      nodeHeaders,
      source,
      "-o",
      values.out ?? resolve(native, "darwin-arm64.node"),
    ],
    { stdio: "inherit" },
  );
}

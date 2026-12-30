import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { cFlags, nativeDigest, nodeHeaders } from "./native.mjs";

const native = resolve(import.meta.dirname, "../native");
const source = resolve(native, "linux-fs.c");

/** @returns {string} SHA-256 of the implementation, headers, and build recipe. */
export function sourceDigest() {
  return nativeDigest(
    source,
    resolve(native, "linux-fs.h"),
    resolve(native, "compat_c23.h"),
    import.meta.filename,
  );
}

if (import.meta.main) {
  if (process.platform !== "linux" && process.platform !== "android") {
    throw new Error("Build the Linux filesystem addon on Linux or Android/Termux");
  }
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  execFileSync(
    process.env["CC"] ?? "clang",
    [
      ...cFlags,
      "-O2",
      "-fPIC",
      "-shared",
      "-Wl,--as-needed",
      "-fvisibility=hidden",
      `-DPI_APPLY_EDITS_SOURCE_DIGEST="${sourceDigest()}"`,
      "-isystem",
      nodeHeaders,
      source,
      "-o",
      values.out ?? resolve(native, `${process.platform}-${process.arch}.node`),
    ],
    { stdio: "inherit" },
  );
}

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";

const native = resolve(import.meta.dirname, "../native");
const source = resolve(native, "linux-fs.c");

/** @returns {string} SHA-256 of the implementation, header and build recipe. */
export function sourceDigest() {
  return createHash("sha256")
    .update(readFileSync(source))
    .update("\0")
    .update(readFileSync(resolve(native, "linux-fs.h")))
    .update("\0")
    .update(readFileSync(import.meta.filename))
    .digest("hex");
}

if (import.meta.main) {
  if (process.platform !== "linux" && process.platform !== "android") {
    throw new Error("Build the Linux filesystem addon on Linux or Android/Termux");
  }
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  execFileSync(
    process.env.CC ?? "clang",
    [
      "-std=c23",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-Wpedantic",
      "-O2",
      "-fPIC",
      "-shared",
      "-Wl,--as-needed",
      "-fvisibility=hidden",
      `-DPI_APPLY_EDITS_SOURCE_DIGEST="${sourceDigest()}"`,
      "-isystem",
      resolve(dirname(process.execPath), "../include/node"),
      source,
      "-o",
      values.out ?? resolve(native, `${process.platform}-${process.arch}.node`),
    ],
    { stdio: "inherit" },
  );
}

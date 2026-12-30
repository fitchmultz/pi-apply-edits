import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const cFlags = [
  "-std=c23",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-Wpedantic",
  "-Wswitch-enum",
  "-Wformat=2",
  "-Wmissing-prototypes",
  "-Wundef",
  "-Wconversion",
  "-Wsign-conversion",
  "-Wshadow",
];

export const nodeHeaders = resolve(dirname(process.execPath), "../include/node");

/**
 * @param {string[]} inputs Sources, private headers, and platform recipe.
 * @returns {string} SHA-256 including the shared build flags.
 */
export function nativeDigest(...inputs) {
  const hash = createHash("sha256");
  for (const path of inputs) {
    hash.update(readFileSync(path)).update("\0");
  }
  return hash.update(readFileSync(import.meta.filename)).digest("hex");
}

/** @returns {string} A compiler that supports the C23 syntax used by the fixtures. */
export function cCompiler() {
  const compiler = [process.env["CC"], "clang", "cc", "gcc"].find(
    (cc) =>
      cc !== undefined &&
      spawnSync(cc, ["-std=c23", "-x", "c", "-fsyntax-only", "-"], {
        input: "constexpr int value = 1;\n",
      }).status === 0,
  );
  if (compiler === undefined) {
    throw new Error("Native tests require a C23 compiler. Set CC to a compatible compiler.");
  }
  return compiler;
}

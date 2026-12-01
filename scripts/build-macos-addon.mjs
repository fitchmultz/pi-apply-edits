import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";

if (process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error("Build the macOS addon with Apple Silicon Node and the macOS SDK");
}
const native = resolve(import.meta.dirname, "../native");
execFileSync(
  "cc",
  [
    "-std=c11",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-O2",
    "-bundle",
    "-undefined",
    "dynamic_lookup",
    "-arch",
    "arm64",
    "-mmacosx-version-min=11.0",
    "-I",
    resolve(dirname(process.execPath), "../include/node"),
    resolve(native, "macos-acl.c"),
    "-o",
    resolve(native, "darwin-arm64.node"),
  ],
  { stdio: "inherit" },
);

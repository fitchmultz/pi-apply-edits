import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };

if (existsSync("node_modules/esbuild/package.json")) {
  await import("./build.mjs");
} else {
  // Pi installs Git packages without devDependencies. Keep build tools out of the live tree.
  await using prefix = await mkdtempDisposable(join(tmpdir(), "pi-apply-edits-"));
  const npm = process.env.npm_execpath;
  const args = [
    "install",
    "--prefix",
    prefix.path,
    "--no-save",
    "--no-package-lock",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    `esbuild@${pkg.devDependencies.esbuild}`,
  ];
  if (npm === undefined) {
    execFileSync("npm", args, { stdio: "inherit" });
  } else {
    execFileSync(process.execPath, [npm, ...args], { stdio: "inherit" });
  }
  // Resolve esbuild beside the copied script, keeping the package as the working directory.
  const script = join(prefix.path, "build.mjs");
  await copyFile("scripts/build.mjs", script);
  execFileSync(process.execPath, [script], { stdio: "inherit" });
}

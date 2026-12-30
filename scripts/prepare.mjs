import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };

if (
  existsSync("node_modules/esbuild/package.json") &&
  existsSync("node_modules/typescript/bin/tsc")
) {
  await import("./build.mjs");
} else {
  // Pi installs Git packages without devDependencies. Keep build tools out of the live tree.
  await using prefix = await mkdtempDisposable(join(tmpdir(), "pi-apply-edits-"));
  const npm = process.env["npm_execpath"];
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
    `typescript@${pkg.devDependencies.typescript}`,
    `@types/node@${pkg.devDependencies["@types/node"]}`,
    `@earendil-works/pi-durable@${pkg.devDependencies["@earendil-works/pi-durable"]}`,
    `@earendil-works/pi-roam@${pkg.devDependencies["@earendil-works/pi-roam"]}`,
    `diff@${pkg.dependencies.diff}`,
  ];
  // Bun and pnpm also set npm_execpath, sometimes to a native binary.
  if (npm?.endsWith("npm-cli.js") === true) {
    execFileSync(process.execPath, [npm, ...args], { stdio: "inherit" });
  } else {
    execFileSync("npm", args, { stdio: "inherit" });
  }
  // TypeScript resolves imports from the source tree. Keep that copy beside its type dependencies.
  for (const path of [
    "scripts/build.mjs",
    "src",
    "roam",
    "package.json",
    "tsconfig.json",
    "tsconfig.build.json",
  ]) {
    await cp(path, join(prefix.path, path), { recursive: true });
  }
  execFileSync(process.execPath, [join(prefix.path, "scripts/build.mjs")], { stdio: "inherit" });
}

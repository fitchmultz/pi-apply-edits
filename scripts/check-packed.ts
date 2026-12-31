import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pkg from "../package.json" with { type: "json" };

const [fork, manifest, tarball, ...extra] = process.argv.slice(2);
if (fork === undefined || manifest === undefined || tarball === undefined || extra.length !== 0) {
  throw new Error("Usage: node scripts/check-packed.ts <fork> <sdk-manifest> <package.tgz>");
}

// Use the same consumer sources as the host tests, without repository resolution or aliases.
using project = mkdtempDisposableSync(join(tmpdir(), "apply-edits-consumer-"));
const cwd = project.path;
const files = ["packed-root.test-d.ts", "packed-consumer.test-d.ts"];
for (const file of files) {
  copyFileSync(join(import.meta.dirname, "../test", file), join(cwd, file));
}
writeFileSync(
  join(cwd, "package.json"),
  JSON.stringify({
    private: true,
    type: "module",
    dependencies: {
      [pkg.name]: pathToFileURL(resolve(tarball)).href,
      "@types/node": pkg.devDependencies["@types/node"],
      typebox: pkg.devDependencies.typebox,
      typescript: pkg.devDependencies.typescript,
    },
  }),
);
const peers = Object.keys(pkg.peerDependencies).filter((name) =>
  name.startsWith("@earendil-works/"),
);
execFileSync(
  process.execPath,
  [
    join(fork, "scripts/use-local-packages.mjs"),
    "--manifest",
    manifest,
    "--consumer",
    cwd,
    ...peers.flatMap((peer) => ["--package", peer]),
  ],
  { stdio: "inherit" },
);
execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], {
  cwd,
  stdio: "inherit",
});
execFileSync(
  process.execPath,
  [
    "node_modules/typescript/bin/tsc",
    "--ignoreConfig",
    "--noEmit",
    "--strict",
    "--skipLibCheck",
    "false",
    "--exactOptionalPropertyTypes",
    "--module",
    "NodeNext",
    "--target",
    "ES2024",
    "--types",
    "node",
    ...files,
  ],
  { cwd, stdio: "inherit" },
);
execFileSync(process.execPath, ["packed-consumer.test-d.ts"], { cwd, stdio: "inherit" });

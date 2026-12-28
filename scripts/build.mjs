import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";

// Git installs put the compiler and its type dependencies beside a temporary project.
const project = join(import.meta.dirname, "..");
const tsc = join(project, "node_modules/typescript/bin/tsc");
if (!existsSync(tsc)) {
  throw new Error("TypeScript is required to build the package declarations.");
}

await rm("dist", { recursive: true, force: true });

// One Node graph shares queue state and the diff worker across the package and extension entries.
await build({
  entryPoints: {
    index: "src/index.ts",
    "extensions/apply-edits": "extensions/apply-edits.ts",
    "diff-worker": "src/editing/diff-worker.ts",
  },
  outdir: "dist",
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  splitting: true,
  packages: "external",
});

await build({
  entryPoints: { index: "src/durable/index.ts" },
  outdir: "dist/durable",
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2024",
  packages: "external",
  mainFields: ["module", "main"],
});

// The Roam plugin contract is a public package export consumed from node_modules.
await build({
  entryPoints: { contract: "roam/contract.ts" },
  outdir: "dist/roam",
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2024",
  packages: "external",
  mainFields: ["module", "main"],
});

execFileSync(
  process.execPath,
  [tsc, "-p", join(project, "tsconfig.build.json"), "--outDir", "dist"],
  {
    stdio: "inherit",
  },
);

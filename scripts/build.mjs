import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtempDisposable, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

// Git installs put the compiler and its type dependencies beside a temporary project.
const project = join(import.meta.dirname, "..");
const dist = join(process.cwd(), "dist");
const tsc = join(project, "node_modules/typescript/bin/tsc");
if (!existsSync(tsc)) {
  throw new Error("TypeScript is required to build the package declarations.");
}

await rm(dist, { recursive: true, force: true });

// Split only within a host. Each Node entry resolves its worker beside its own bundle.
for (const [outdir, entry] of Object.entries({
  "dist/extensions": { "apply-edits": "extensions/apply-edits.ts" },
  dist: { index: "src/index.ts" },
})) {
  await build({
    entryPoints: { ...entry, "diff-worker": "src/editing/diff-worker.ts" },
    outdir,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    splitting: true,
    packages: "external",
  });
}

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
  [tsc, "-p", join(project, "tsconfig.build.json"), "--outDir", dist],
  {
    stdio: "inherit",
  },
);

// Emit the Roam contract declarations without placing src declarations under dist/src.
await using declarations = await mkdtempDisposable(join(tmpdir(), "pi-apply-edits-dts-"));
const roamConfig = join(declarations.path, "tsconfig.json");
await writeFile(
  roamConfig,
  JSON.stringify({
    extends: join(project, "tsconfig.build.json"),
    compilerOptions: {
      rootDir: project,
      outDir: dist,
      typeRoots: [join(project, "node_modules/@types")],
    },
    files: [join(project, "roam/contract.ts")],
    include: [],
  }),
);
execFileSync(process.execPath, [tsc, "-p", roamConfig], { stdio: "inherit" });

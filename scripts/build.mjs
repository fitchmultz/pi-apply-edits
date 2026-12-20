import { rm } from "node:fs/promises";
import { build } from "esbuild";

await rm("dist", { recursive: true, force: true });
await build({
  entryPoints: ["extensions/apply-edits.ts"],
  outdir: "dist/extensions",
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  splitting: true,
  packages: "external",
});

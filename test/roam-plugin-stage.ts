import { execFileSync } from "node:child_process";
import { cp, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AppApi } from "@earendil-works/chord/plugins";
import { isRecord } from "../src/editing/contracts.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "..");

export function readJsonRecord(text: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error(`${label} must parse to a JSON object`);
  }
  return parsed;
}

async function copyRuntimeDiffDependency(pkgDir: string): Promise<void> {
  await mkdir(join(pkgDir, "node_modules"), { recursive: true });
  await cp(join(REPO_ROOT, "node_modules", "diff"), join(pkgDir, "node_modules", "diff"), {
    recursive: true,
  });
}

export async function stageLocalCheckout(
  pkgDir: string,
  options: { readonly includeRoam?: boolean } = {},
): Promise<void> {
  const includeRoam = options.includeRoam ?? true;
  await mkdir(join(pkgDir, "src"), { recursive: true });
  await Promise.all([
    cp(join(REPO_ROOT, "package.json"), join(pkgDir, "package.json")),
    ...(includeRoam
      ? [cp(join(REPO_ROOT, "roam"), join(pkgDir, "roam"), { recursive: true })]
      : []),
    cp(join(REPO_ROOT, "src", "editing"), join(pkgDir, "src", "editing"), { recursive: true }),
    cp(join(REPO_ROOT, "src", "env"), join(pkgDir, "src", "env"), { recursive: true }),
    cp(join(REPO_ROOT, "src", "patch"), join(pkgDir, "src", "patch"), { recursive: true }),
    copyRuntimeDiffDependency(pkgDir),
  ]);
}

export async function stagePackedTarball(scratchDir: string, pkgDir: string): Promise<string> {
  const packOutput = execFileSync(
    "npm",
    ["pack", "--ignore-scripts", "--pack-destination", scratchDir],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PI_OFFLINE: "1",
        npm_config_cache: join(scratchDir, ".npm-cache"),
      },
    },
  );
  const tarballName = packOutput
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .findLast((line) => line.endsWith(".tgz"));
  if (tarballName === undefined) {
    throw new Error(`npm pack did not report a tarball name:\n${packOutput}`);
  }
  const tarballPath = join(scratchDir, tarballName);
  await mkdir(pkgDir, { recursive: true });
  execFileSync("tar", ["-xzf", tarballPath, "-C", pkgDir, "--strip-components=1"], {
    encoding: "utf8",
  });
  await copyRuntimeDiffDependency(pkgDir);
  return tarballName;
}

export function roamApi(roamRoot: string): AppApi {
  return {
    name: "@earendil-works/pi-roam",
    versions: ["v1"],
    files: {
      dir: roamRoot,
      modules: [
        "server",
        "worker",
        "web",
        "web/kit",
        "testing",
        "testing/component",
        "testing/register",
      ],
      conditions: ["source"],
    },
  };
}

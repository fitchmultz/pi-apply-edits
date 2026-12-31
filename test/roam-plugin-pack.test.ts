import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  buildFacet,
  discoverPlugins,
  evaluateFacet,
  HostExports,
  type BuiltScript,
} from "@earendil-works/chord/plugins";
import * as roamV1 from "@earendil-works/pi-roam/v1";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import * as roamServer from "@earendil-works/pi-roam/v1/server";
import * as roamWeb from "@earendil-works/pi-roam/v1/web";
import * as roamWorker from "@earendil-works/pi-roam/v1/worker";
import {
  readJsonRecord,
  REPO_ROOT,
  roamApi,
  stageLocalCheckout,
  stagePackedTarball,
} from "./roam-plugin-stage.ts";

const ROAM_FACET_SPECS = {
  server: {
    platform: "node",
    hostPackages: ["@earendil-works/pi-roam/v1", "@earendil-works/pi-roam/v1/server"],
  },
  worker: {
    platform: "node",
    hostPackages: ["@earendil-works/pi-roam/v1", "@earendil-works/pi-roam/v1/worker"],
  },
  web: {
    platform: "browser",
    hostPackages: [
      "@earendil-works/pi-roam/v1",
      "@earendil-works/pi-roam/v1/web",
      "@earendil-works/pi-roam/v1/web/kit",
      "react",
      "react/jsx-runtime",
      "react-dom",
      "react-dom/client",
      "@earendil-works/elanor-react",
      "marked",
      "@earendil-works/elanor-markdown/core",
      "@earendil-works/elanor-markdown/react",
      "@base-ui/react/accordion",
      "@base-ui/react/autocomplete",
      "@base-ui/react/button",
      "@base-ui/react/collapsible",
      "@base-ui/react/context-menu",
      "@base-ui/react/popover",
      "@base-ui/react/tooltip",
    ],
  },
} as const;

type FacetKind = keyof typeof ROAM_FACET_SPECS;

interface CompiledFacetSummary {
  readonly digest: string;
  readonly sourceLength: number;
  readonly cssName: string | undefined;
  readonly cssText: string | undefined;
  readonly inputFiles: readonly string[];
  readonly evaluatedType: string;
}

async function compileAndEvaluateAllFacets(pluginsRoot: string): Promise<{
  readonly pluginName: string;
  readonly facetKinds: readonly string[];
  readonly compiled: Readonly<Record<FacetKind, CompiledFacetSummary>>;
}> {
  const roamRoot = await realpath(join(REPO_ROOT, "node_modules", "@earendil-works", "pi-roam"));
  const discovery = await discoverPlugins(
    [pluginsRoot],
    { kinds: ["server", "worker", "web"] },
    context,
  );
  const plugin = discovery.plugins[0];
  if (discovery.problems.length > 0 || discovery.plugins.length !== 1 || plugin === undefined) {
    const details = discovery.problems
      .map((problem) => `${problem.path}: ${problem.error}`)
      .join("; ");
    throw new Error(
      `Expected exactly 1 discovered plugin with 0 problems; found ${discovery.plugins.length} plugins and ${discovery.problems.length} problems (${details})`,
    );
  }

  const api = roamApi(roamRoot);
  const hostExports = new HostExports(
    { dir: roamRoot, conditions: [] },
    {
      "@earendil-works/pi-roam/v1": roamV1,
      "@earendil-works/pi-roam/v1/server": roamServer,
      "@earendil-works/pi-roam/v1/worker": roamWorker,
    },
  );
  const [reactMod, jsxRuntimeMod, elanorMod]: readonly [unknown, unknown, unknown] =
    await Promise.all([
      import("react"),
      import("react/jsx-runtime"),
      import("@earendil-works/elanor-react"),
    ]);

  const evalHostPackages: Readonly<Record<FacetKind, Readonly<Record<string, unknown>>>> = {
    server: {
      "@earendil-works/pi-roam/v1": roamV1,
      "@earendil-works/pi-roam/v1/server": roamServer,
    },
    worker: {
      "@earendil-works/pi-roam/v1": roamV1,
      "@earendil-works/pi-roam/v1/worker": roamWorker,
    },
    web: {
      "@earendil-works/pi-roam/v1": roamV1,
      "@earendil-works/pi-roam/v1/web": roamWeb,
      react: reactMod,
      "react/jsx-runtime": jsxRuntimeMod,
      "@earendil-works/elanor-react": elanorMod,
    },
  };

  const buildOne = async (kind: FacetKind): Promise<CompiledFacetSummary> => {
    const spec = ROAM_FACET_SPECS[kind];
    const built = await buildFacet(
      plugin,
      kind,
      {
        hostPackages: spec.hostPackages,
        platform: spec.platform,
        plugins: discovery.plugins,
        api,
        hostExports,
      },
      context,
    );
    if (built.kind !== "script") {
      throw new Error(`Facet "${kind}" failed to build:\n${built.errors.join("\n")}`);
    }
    const script: BuiltScript = built;
    const evaluated = evaluateFacet(script, {
      hostPackages: evalHostPackages[kind],
      plugin,
    });
    return {
      digest: script.digest,
      sourceLength: script.source.length,
      cssName: script.css?.name,
      cssText: script.css?.text,
      inputFiles: script.inputs.map((input) => input.file),
      evaluatedType: typeof evaluated,
    };
  };

  const [server, worker, web] = await Promise.all([
    buildOne("server"),
    buildOne("worker"),
    buildOne("web"),
  ]);

  return {
    pluginName: plugin.name,
    facetKinds: Object.keys(plugin.facets).sort((a, b) => a.localeCompare(b)),
    compiled: { server, worker, web },
  };
}

nodeTest(
  "Chord compiles and evaluates server, worker, and web facets from both local checkout and isolated packed tarball",
  async (t) => {
    const scratch = await mkdtemp(join(await realpath(tmpdir()), "pi-apply-edits-chord-build-"));
    t.after(() => rm(scratch, { recursive: true, force: true }));

    const localRoot = join(scratch, "local-root");
    const tarballRoot = join(scratch, "tarball-root");
    await Promise.all([
      stageLocalCheckout(join(localRoot, "pi-apply-edits")),
      stagePackedTarball(scratch, join(tarballRoot, "pi-apply-edits")),
    ]);

    const [localBuild, tarballBuild] = await Promise.all([
      compileAndEvaluateAllFacets(localRoot),
      compileAndEvaluateAllFacets(tarballRoot),
    ]);

    assert.equal(localBuild.pluginName, "pi-apply-edits/roam");
    assert.equal(tarballBuild.pluginName, "pi-apply-edits/roam");
    assert.deepEqual(localBuild.facetKinds, ["server", "web", "worker"]);
    assert.deepEqual(tarballBuild.facetKinds, ["server", "web", "worker"]);

    for (const [kind, requiredInputs] of [
      ["server", ["/roam/server.ts"]],
      ["worker", ["/roam/worker.ts"]],
      ["web", ["/roam/web.tsx", "/roam/cards.module.css"]],
    ] as const) {
      const localFacet = localBuild.compiled[kind];
      const tarballFacet = tarballBuild.compiled[kind];
      assert.equal(localFacet.sourceLength > 0, true, `${kind} local bundle non-empty`);
      assert.equal(tarballFacet.sourceLength > 0, true, `${kind} tarball bundle non-empty`);
      assert.equal(localFacet.evaluatedType, "object", `${kind} local evaluates to facet`);
      assert.equal(tarballFacet.evaluatedType, "object", `${kind} tarball evaluates to facet`);
      assert.equal(
        tarballFacet.digest,
        localFacet.digest,
        `${kind} packed tarball digest must match local checkout digest`,
      );
      for (const suffix of requiredInputs) {
        assert.equal(
          localFacet.inputFiles.some((file) => file.endsWith(suffix)),
          true,
          `${kind} inputs include ${suffix}`,
        );
      }
    }

    const localWebCssName = localBuild.compiled.web.cssName ?? "";
    const localWebCssText = localBuild.compiled.web.cssText ?? "";
    assert.equal(localWebCssName.endsWith(".css"), true, "web facet emits a CSS stylesheet");
    assert.equal(localWebCssText.length > 0, true, "web facet CSS stylesheet is non-empty");
    for (const token of [
      "--semantic-typography-code-secondary",
      "--semantic-color-background-fill-secondary-positive",
      "--semantic-color-background-fill-secondary-negative",
      "--semantic-dimension-border-width-focus-halo",
      "--semantic-color-focus-halo",
    ]) {
      assert.equal(localWebCssText.includes(token), true, `web facet CSS uses Elanor ${token}`);
    }
    assert.match(
      localWebCssText,
      /grid-template-columns:\s*max-content\s+minmax\(0,\s*1fr\)/u,
      "web facet CSS keeps a non-shrinking gutter and wrapping code column",
    );
    assert.match(
      localWebCssText,
      /diffCode\b[^{]*\{[^}]*min-inline-size:\s*0/u,
      "web facet CSS lets the diff code column shrink",
    );
    assert.equal(
      /#[0-9a-f]{3,8}\b|rgba?\(|var\(--(?:color|font)-/iu.test(localWebCssText),
      false,
      "web facet CSS has zero hardcoded colors or invented --color-/--font- tokens",
    );
    assert.equal(tarballBuild.compiled.web.cssName, localBuild.compiled.web.cssName);
    assert.equal(tarballBuild.compiled.web.cssText, localBuild.compiled.web.cssText);

    await t.test(
      "packed exports load on the host and root declarations pass strict checking",
      async () => {
        const consumerRoot = join(scratch, "consumer");
        const consumerNodeModules = join(consumerRoot, "node_modules");
        await Promise.all([
          mkdir(join(consumerNodeModules, "@fitchmultz"), { recursive: true }),
          mkdir(join(consumerNodeModules, "@earendil-works"), { recursive: true }),
          mkdir(join(consumerNodeModules, "@types"), { recursive: true }),
        ]);
        await cp(
          join(tarballRoot, "pi-apply-edits"),
          join(consumerNodeModules, "@fitchmultz", "pi-apply-edits"),
          { recursive: true },
        );
        await Promise.all([
          ...(
            [
              ["@earendil-works", "chord"],
              ["@earendil-works", "pi-durable"],
              ["@earendil-works", "pi-roam"],
              ["@types", "node"],
            ] as const
          ).map(async ([scope, name]) =>
            symlink(
              await realpath(join(REPO_ROOT, "node_modules", scope, name)),
              join(consumerNodeModules, scope, name),
              "junction",
            ),
          ),
          ...["packed-root.test-d.ts", "packed-consumer.test-d.ts"].map((file) =>
            cp(join(import.meta.dirname, file), join(consumerRoot, file)),
          ),
          writeFile(
            join(consumerRoot, "package.json"),
            JSON.stringify({
              name: "pi-apply-edits-packed-consumer",
              private: true,
              type: "module",
            }),
          ),
          writeFile(
            join(consumerRoot, "tsconfig.json"),
            JSON.stringify({
              compilerOptions: {
                strict: true,
                exactOptionalPropertyTypes: true,
                target: "ES2024",
                module: "NodeNext",
                moduleResolution: "NodeNext",
                noEmit: true,
                skipLibCheck: false,
                types: ["node"],
              },
              files: ["packed-root.test-d.ts"],
            }),
          ),
        ]);

        const consumer = join(consumerRoot, "packed-consumer.test-d.ts");
        const runtime = spawnSync(process.execPath, [consumer], {
          cwd: consumerRoot,
          encoding: "utf8",
          env: { ...process.env, PI_OFFLINE: "1" },
        });
        assert.equal(runtime.error, undefined);
        assert.equal(runtime.status, 0, `stderr:\n${runtime.stderr}\nstdout:\n${runtime.stdout}`);
        assert.deepEqual(readJsonRecord(runtime.stdout, "packed contract import"), {
          root: "function",
          durable: "function",
          queue: "function",
          tools: ["apply_patch", "replace_text", "write_files"],
          kind: "fitchmultz.apply-edits.tools",
          kindContract: "fitchmultz.apply-edits.tools",
          switches: "fitchmultz.apply-edits.switches",
          messages: "fitchmultz.apply-edits",
        });

        const typecheck = spawnSync(
          process.execPath,
          [
            join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc"),
            "-p",
            join(consumerRoot, "tsconfig.json"),
          ],
          {
            cwd: consumerRoot,
            encoding: "utf8",
            env: { ...process.env, PI_OFFLINE: "1" },
          },
        );
        assert.equal(typecheck.error, undefined);
        assert.equal(
          typecheck.status,
          0,
          `stderr:\n${typecheck.stderr}\nstdout:\n${typecheck.stdout}`,
        );
        assert.equal(typecheck.stdout.trim(), "");
      },
    );
  },
);

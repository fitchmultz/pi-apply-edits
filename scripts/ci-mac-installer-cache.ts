import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const PI_API_BASE = "https://api.github.com/repos/earendil-works/pi";
const PI_REPO_GIT = "https://github.com/earendil-works/pi.git";
const PI_RELEASES_BASE = "https://github.com/earendil-works/pi/releases";
const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const FULL_SHA_RE = /^[a-f0-9]{40}$/u;
const SHA256_RE = /^[a-f0-9]{64}$/u;
const SUMS_LINE_RE = /^([a-f0-9]{64})  ([^\s/]+)$/u;

interface ResolvedOfficialHost {
  readonly release: { readonly version: string };
  readonly cacheSha256?: string | undefined;
}

type ResolveOfficialHost = (
  version?: string,
  options?: { readonly cachePath?: string | undefined },
) => Promise<ResolvedOfficialHost>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, message: string): string {
  assert.ok(typeof value === "string" && value !== "", message);
  return value;
}

function sha256Hex(data: Buffer | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

function resolveTagCommit(tag: string): string {
  const ref = `refs/tags/${tag}`;
  const peeled = `${ref}^{}`;
  const result = spawnSync("git", ["ls-remote", "--tags", PI_REPO_GIT, ref, peeled], {
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout: 30_000,
  });
  assert.equal(result.error, undefined, `git ls-remote failed: ${String(result.error)}`);
  const detail = result.stderr.trim();
  assert.equal(
    result.status,
    0,
    `git ls-remote failed for ${tag}: ${detail !== "" ? detail : result.stdout.trim()}`,
  );
  const refs = new Map<string, string>();
  for (const line of result.stdout.trim().split(/\r?\n/u)) {
    if (line === "") {
      continue;
    }
    const [sha, name] = line.split("\t");
    if (sha !== undefined && name !== undefined) {
      refs.set(name, sha);
    }
  }
  const commit = refs.get(peeled) ?? refs.get(ref);
  assert.ok(
    typeof commit === "string" && FULL_SHA_RE.test(commit),
    `Could not resolve official tag commit for ${tag}`,
  );
  return commit;
}

async function synthesizeReleaseResponse(
  realFetch: typeof globalThis.fetch,
  tag: string,
  signal: AbortSignal | null | undefined,
): Promise<Response> {
  const sumsUrl = `${PI_RELEASES_BASE}/download/${tag}/SHA256SUMS`;
  const response = await realFetch(sumsUrl, signal ? { signal } : undefined);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return new Response(null, { status: response.status, statusText: response.statusText });
  }
  const sumsBytes = Buffer.from(await response.arrayBuffer());
  const assets: {
    readonly name: string;
    readonly browser_download_url: string;
    readonly digest: string;
  }[] = [];
  const seen = new Set<string>();
  for (const line of sumsBytes.toString("utf8").trim().split(/\r?\n/u)) {
    const match = SUMS_LINE_RE.exec(line);
    if (!match) {
      continue;
    }
    const [, hash, name] = match;
    if (hash === undefined || name === undefined || seen.has(name)) {
      continue;
    }
    seen.add(name);
    assets.push({
      name,
      browser_download_url: `${PI_RELEASES_BASE}/download/${tag}/${name}`,
      digest: `sha256:${hash}`,
    });
  }
  if (!seen.has("SHA256SUMS")) {
    assets.push({
      name: "SHA256SUMS",
      browser_download_url: sumsUrl,
      digest: `sha256:${sha256Hex(sumsBytes)}`,
    });
  }
  return Response.json({
    tag_name: tag,
    draft: false,
    prerelease: false,
    html_url: `${PI_RELEASES_BASE}/tag/${tag}`,
    assets,
  });
}

async function loadResolveOfficialHost(automationDir: string): Promise<ResolveOfficialHost> {
  const moduleUrl = pathToFileURL(join(automationDir, "scripts", "official-installer.mjs")).href;
  const loaded: unknown = await import(moduleUrl);
  assert.ok(isRecord(loaded), "Invalid official-installer.mjs module");
  const candidate = loaded["resolveOfficialHost"];
  assert.ok(typeof candidate === "function", "Missing resolveOfficialHost export");
  return async (version, options) => {
    const raw: unknown = await Reflect.apply(candidate, undefined, [version, options]);
    assert.ok(isRecord(raw) && isRecord(raw["release"]), "Invalid resolveOfficialHost result");
    const resolvedVersion = asString(
      raw["release"]["version"],
      "Missing resolved official version",
    );
    const cacheSha256 = raw["cacheSha256"];
    assert.ok(
      cacheSha256 === undefined || typeof cacheSha256 === "string",
      "Invalid resolved cacheSha256",
    );
    return { release: { version: resolvedVersion }, cacheSha256 };
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      automation: { type: "string" },
      "official-version": { type: "string" },
      output: { type: "string" },
      "expected-sha256": { type: "string" },
    },
  });
  const automation = resolve(asString(values.automation, "Missing --automation"));
  const output = resolve(asString(values.output, "Missing --output"));
  const version = asString(values["official-version"], "Missing --official-version");
  assert.match(version, SEMVER_RE, "Invalid --official-version");
  const expectedSha256 = asString(values["expected-sha256"], "Missing --expected-sha256");
  assert.match(expectedSha256, SHA256_RE, "Invalid --expected-sha256");

  const resolveOfficialHost = await loadResolveOfficialHost(automation);
  const tag = `v${version}`;
  const releaseApiUrl = `${PI_API_BASE}/releases/tags/${tag}`;
  const tagRefApiUrl = `${PI_API_BASE}/git/ref/tags/${tag}`;

  mkdirSync(dirname(output), { recursive: true });
  const stagingPath = join(
    dirname(output),
    `.official-installer-${String(process.pid)}-${randomBytes(6).toString("hex")}.json`,
  );

  const realFetch = globalThis.fetch;
  let committed = false;
  try {
    globalThis.fetch = async (input, init) => {
      const url = requestUrl(input);
      if (url === releaseApiUrl) {
        return synthesizeReleaseResponse(realFetch, tag, init?.signal);
      }
      if (url === tagRefApiUrl) {
        return Response.json({ object: { type: "commit", sha: resolveTagCommit(tag) } });
      }
      const parsed = new URL(url);
      if (parsed.hostname === "api.github.com") {
        throw new Error(`Unexpected GitHub API request during tokenless resolution: ${url}`);
      }
      return realFetch(input, init);
    };

    let resolved: ResolvedOfficialHost;
    try {
      resolved = await resolveOfficialHost(version, { cachePath: stagingPath });
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.ok(
      resolved.release.version === version,
      `Resolved official version mismatch: expected ${version}, got ${resolved.release.version}`,
    );
    const bundleSha256 = asString(
      resolved.cacheSha256,
      "Missing official installer bundle SHA-256",
    );
    assert.ok(
      bundleSha256 === expectedSha256,
      `Official installer bundle SHA-256 mismatch: expected ${expectedSha256}, got ${bundleSha256}`,
    );
    renameSync(stagingPath, output);
    committed = true;
    process.stdout.write(`${resolved.release.version}\t${bundleSha256}\n`);
  } finally {
    globalThis.fetch = realFetch;
    if (!committed) {
      rmSync(stagingPath, { force: true });
    }
  }
}

await main();

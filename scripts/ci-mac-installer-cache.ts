import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

const CODING_AGENT = "@earendil-works/pi-coding-agent";
const NPM_REGISTRY = "https://registry.npmjs.org/";
const PI_REPO_GIT = "https://github.com/earendil-works/pi.git";
const PI_RELEASES_BASE = "https://github.com/earendil-works/pi/releases";
const PI_RAW_BASE = "https://raw.githubusercontent.com/earendil-works/pi";
const INSTALLER_MANIFEST = "pi-coding-agent-install-package.json";
const INSTALLER_LOCK = "pi-coding-agent-install-package-lock.json";
const FULL_SHA_RE = /^[a-f0-9]{40}$/u;
const SHA256_RE = /^[a-f0-9]{64}$/u;
const COHORT_DECLARATIONS = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "engines",
  "bin",
];

interface OfficialRelease {
  readonly version: string;
  readonly cohort: Readonly<Record<string, string>>;
  readonly packages: Readonly<
    Record<
      string,
      Readonly<Record<string, unknown>> & {
        readonly dist: Readonly<Record<string, unknown>> & {
          readonly integrity: string;
          readonly tarball: string;
        };
      }
    >
  >;
}

interface AutomationHelpers {
  readonly officialRelease: (version: string) => Promise<{
    readonly raw: Record<string, unknown>;
    readonly parsed: OfficialRelease;
  }>;
  readonly releaseFetch: (
    service: string,
    url: string,
    options?: { readonly attemptTimeoutMs?: number },
  ) => Promise<Response>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCallable(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === "function";
}

function readRecord(value: unknown, message: string): Record<string, unknown> {
  assert.ok(isRecord(value), message);
  return value;
}

function asString(value: unknown, message: string): string {
  assert.ok(typeof value === "string" && value !== "", message);
  return value;
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function parseReleaseMetadata(record: Record<string, unknown>): OfficialRelease {
  const version = asString(record["version"], "Missing release version");
  assert.ok(typeof record["integrity"] === "string", "Missing release integrity");
  assert.ok(typeof record["tarball"] === "string", "Missing release tarball");
  const rawCohort = readRecord(record["cohort"], "Missing release cohort");
  const cohort: Record<string, string> = {};
  for (const [name, member] of Object.entries(rawCohort)) {
    cohort[name] = asString(member, `Invalid cohort entry: ${name}`);
  }
  const rawPackages = readRecord(record["packages"], "Missing release packages");
  const packages: Record<
    string,
    Record<string, unknown> & {
      readonly dist: Record<string, unknown> & {
        readonly integrity: string;
        readonly tarball: string;
      };
    }
  > = {};
  for (const [name, value] of Object.entries(rawPackages)) {
    const pkg = readRecord(value, `Invalid cohort package: ${name}`);
    const dist = readRecord(pkg["dist"], `Invalid cohort dist: ${name}`);
    const integrity = asString(dist["integrity"], `Missing dist.integrity: ${name}`);
    const tarball = asString(dist["tarball"], `Missing dist.tarball: ${name}`);
    packages[name] = { ...pkg, dist: { ...dist, integrity, tarball } };
  }
  return { version, cohort, packages };
}

async function loadAutomationHelpers(automationDir: string): Promise<AutomationHelpers> {
  const installerMod: unknown = await import(
    pathToFileURL(join(automationDir, "scripts", "official-installer.mjs")).href
  );
  const fetchMod: unknown = await import(
    pathToFileURL(join(automationDir, "scripts", "release-fetch.mjs")).href
  );
  const officialReleaseFn = isRecord(installerMod) ? installerMod["officialRelease"] : undefined;
  const releaseFetchFn = isRecord(fetchMod) ? fetchMod["releaseFetch"] : undefined;
  assert.ok(isCallable(officialReleaseFn), "Missing officialRelease export");
  assert.ok(isCallable(releaseFetchFn), "Missing releaseFetch export");
  return {
    officialRelease: async (version) => {
      const raw = readRecord(await officialReleaseFn(version), "Invalid officialRelease result");
      return { raw, parsed: parseReleaseMetadata(raw) };
    },
    releaseFetch: async (service, url, options) => {
      const response: unknown = await releaseFetchFn(service, url, options);
      assert.ok(response instanceof Response, `Invalid fetch response for ${url}`);
      return response;
    },
  };
}

function resolveTagCommit(tag: string): string {
  const result = spawnSync(
    "git",
    ["ls-remote", "--tags", PI_REPO_GIT, `refs/tags/${tag}`, `refs/tags/${tag}^{}`],
    {
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      timeout: 30_000,
    },
  );
  if (result.error !== undefined) {
    throw result.error;
  }
  assert.equal(result.status, 0, `git ls-remote failed for ${tag}: ${result.stderr}`);
  const refs = new Map<string, string>();
  for (const line of result.stdout.trim().split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") {
      continue;
    }
    const [sha, refName] = trimmed.split(/\s+/u);
    if (sha !== undefined && refName !== undefined) {
      refs.set(refName, sha);
    }
  }
  const commitSha = refs.get(`refs/tags/${tag}^{}`) ?? refs.get(`refs/tags/${tag}`);
  assert.ok(
    commitSha !== undefined && FULL_SHA_RE.test(commitSha),
    `Could not resolve commit SHA for tag ${tag}`,
  );
  return commitSha;
}

function publishedIntegrity(
  entry: Record<string, unknown>,
  name: string,
  release: OfficialRelease,
): string {
  const published = release.packages[name];
  assert.ok(published !== undefined, `Official lock contains unpublished cohort member: ${name}`);
  assert.equal(entry["version"], release.version, `Official lock version mismatch: ${name}`);
  assert.equal(
    entry["resolved"],
    published.dist.tarball,
    `Official lock artifact mismatch: ${name}`,
  );
  for (const key of COHORT_DECLARATIONS) {
    assert.ok(
      isDeepStrictEqual(entry[key] ?? {}, published[key] ?? {}),
      `Official lock declaration mismatch: ${name}/${key}`,
    );
  }
  if (entry["integrity"] !== undefined) {
    assert.equal(
      entry["integrity"],
      published.dist.integrity,
      `Official lock integrity mismatch: ${name}`,
    );
  }
  return published.dist.integrity;
}

function freezeOfficialLock(
  packages: Record<string, unknown>,
  release: OfficialRelease,
): Record<string, string> {
  const cohort: Record<string, string> = {};
  for (const [pkgPath, value] of Object.entries(packages)) {
    if (pkgPath === "") {
      continue;
    }
    const entry = readRecord(value, `Unfrozen official runtime package: ${pkgPath}`);
    const name = pkgPath.replace(/^.*node_modules\//u, "");
    if (name.startsWith("@earendil-works/")) {
      entry["integrity"] = publishedIntegrity(entry, name, release);
      cohort[name] = release.version;
    }
    const { integrity, resolved } = entry;
    assert.ok(
      typeof integrity === "string" &&
        integrity !== "" &&
        typeof resolved === "string" &&
        resolved.startsWith(NPM_REGISTRY),
      `Unfrozen official runtime package: ${pkgPath}`,
    );
  }
  return cohort;
}

async function fetchBytes(
  releaseFetch: AutomationHelpers["releaseFetch"],
  url: string,
): Promise<Buffer> {
  const response = await releaseFetch("GitHub", url, { attemptTimeoutMs: 30_000 });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Official installer download failed: ${url} (HTTP ${String(response.status)})`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      automation: { type: "string" },
      "official-version": { type: "string", default: "latest" },
      output: { type: "string" },
      "expected-sha256": { type: "string" },
    },
  });
  const automation = resolve(asString(values.automation, "Missing --automation"));
  const output = resolve(asString(values.output, "Missing --output"));
  const version = values["official-version"];
  const expectedSha256 = values["expected-sha256"];
  if (expectedSha256 !== undefined) {
    assert.match(expectedSha256, SHA256_RE, "Invalid --expected-sha256");
  }

  const { officialRelease, releaseFetch } = await loadAutomationHelpers(automation);
  const { raw: rawRelease, parsed: release } = await officialRelease(version);
  const tag = `v${release.version}`;
  const sourceRef = resolveTagCommit(tag);

  const [manifestBytes, lockBytes, sumsBytes] = await Promise.all([
    fetchBytes(releaseFetch, `${PI_RELEASES_BASE}/download/${tag}/${INSTALLER_MANIFEST}`),
    fetchBytes(releaseFetch, `${PI_RELEASES_BASE}/download/${tag}/${INSTALLER_LOCK}`),
    fetchBytes(releaseFetch, `${PI_RELEASES_BASE}/download/${tag}/SHA256SUMS`),
  ]);

  const manifestSha256 = sha256Hex(manifestBytes);
  const lockSha256 = sha256Hex(lockBytes);
  const sumsSha256 = sha256Hex(sumsBytes);
  const sumsLines = sumsBytes.toString("utf8").trim().split(/\r?\n/u);

  for (const { name, hash, source } of [
    { name: INSTALLER_MANIFEST, hash: manifestSha256, source: "package.json" },
    { name: INSTALLER_LOCK, hash: lockSha256, source: "package-lock.json" },
  ]) {
    assert.ok(sumsLines.includes(`${hash}  ${name}`), `Official SHA256SUMS mismatch: ${name}`);
    const lockedBytes = await fetchBytes(
      releaseFetch,
      `${PI_RAW_BASE}/${sourceRef}/packages/coding-agent/install-lock/${source}`,
    );
    assert.ok(
      sha256Hex(lockedBytes) === hash,
      `Official installer differs from tagged source lock: ${source} at ${sourceRef}`,
    );
  }

  const manifest = readRecord(
    JSON.parse(manifestBytes.toString("utf8")),
    "Invalid official installer manifest",
  );
  const lock = readRecord(
    JSON.parse(lockBytes.toString("utf8")),
    "Invalid official installer lock",
  );
  assert.equal(manifest["name"], `${CODING_AGENT}-install`);
  assert.equal(manifest["version"], release.version);
  assert.deepEqual(manifest["dependencies"], { [CODING_AGENT]: release.version });
  assert.equal(lock["lockfileVersion"], 3);
  const packages = readRecord(lock["packages"], "Invalid official installer lock packages");
  const root = readRecord(packages[""], "Invalid official installer root package");
  assert.equal(root["version"], release.version);
  assert.deepEqual(root["dependencies"], manifest["dependencies"]);
  assert.ok(
    isDeepStrictEqual(freezeOfficialLock(packages, release), release.cohort),
    "Official installer cohort differs from resolved npm release",
  );

  const bundle = {
    schema: 1,
    release: rawRelease,
    installer: {
      manifest,
      lock,
      provenance: {
        sourceRef,
        releaseUrl: `${PI_RELEASES_BASE}/tag/${tag}`,
        manifestSha256,
        lockSha256,
        sumsSha256,
      },
    },
  };

  const bytes = Buffer.from(`${JSON.stringify(bundle)}\n`, "utf8");
  const bundleSha256 = sha256Hex(bytes);
  if (expectedSha256 !== undefined) {
    assert.ok(
      bundleSha256 === expectedSha256,
      `Official installer bundle SHA-256 mismatch: expected ${expectedSha256}, got ${bundleSha256}`,
    );
  }
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, bytes);
  process.stdout.write(`${release.version}\t${bundleSha256}\n`);
}

await main();

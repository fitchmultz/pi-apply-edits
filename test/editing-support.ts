import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, mkdtempDisposable, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { EditingExecution } from "../src/apply-edits.ts";
import type {
  ReadonlyApplyEditsBatchDetails,
  ReadonlyApplyEditsDetails,
} from "../src/editing/contracts.ts";

import { lstatIfExists } from "../src/fs/observation.ts";

export async function inCanonicalTemporaryDirectory(
  run: (directory: string) => Promise<void>,
): Promise<void> {
  await using directory = await mkdtempDisposable(join(await realpath(tmpdir()), "pi-entry-test-"));
  await run(directory.path);
}

export async function caseInsensitiveDirectory(directory: string): Promise<boolean> {
  const probe = join(directory, "CaseProbe.tmp");
  await writeFile(probe, "");
  try {
    const entry = await lstatIfExists(probe);
    assert(entry);
    return entry.ino === (await lstatIfExists(join(directory, "caseprobe.tmp")))?.ino;
  } finally {
    await unlink(probe);
  }
}

export const execFile = promisify(execFileCallback);

export function filePath(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString("utf8");
  }
  if (value instanceof URL) {
    return fileURLToPath(value);
  }
  throw new Error("Expected a native filesystem path");
}

export function singleDetails(details: ReadonlyApplyEditsBatchDetails): ReadonlyApplyEditsDetails {
  assert.equal(details.error, undefined);
  assert.equal(details.files.length, 1);
  const [file] = details.files;
  assert(file !== undefined);
  return file;
}

export async function assertFailure(
  execution: Promise<EditingExecution> | (() => Promise<EditingExecution>),
  expected: RegExp | ((error: unknown) => boolean),
  message?: string,
): Promise<void> {
  const result = await (typeof execution === "function" ? execution() : execution);
  assert.ok(
    result.details.error !== undefined && result.details.error.length > 0,
    message ?? "expected an editing error receipt",
  );
  if (expected instanceof RegExp) {
    assert.match(result.details.error, expected);
  } else {
    assert.equal(
      expected(Object.assign(new Error(result.details.error), { details: result.details })),
      true,
    );
  }
}

export async function inTemporaryDirectory(
  run: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "pi-apply-edits-test-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

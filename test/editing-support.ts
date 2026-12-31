import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import type { BigIntStats, Stats } from "node:fs";
import { mkdtempDisposable, realpath, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { EditingExecution } from "../src/apply-edits.ts";
import type {
  ReadonlyApplyEditsBatchDetails,
  ReadonlyFileReceipt,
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

export function spoofStatField<T extends Stats | BigIntStats>(
  stats: T,
  field: "dev" | "ino" | "uid",
): T {
  return new Proxy(stats, {
    get(target, property, receiver): unknown {
      if (property === field) {
        const current = target[field];
        return typeof current === "bigint" ? current + 1n : current + 1;
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

export function singleDetails(details: ReadonlyApplyEditsBatchDetails): ReadonlyFileReceipt {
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
  await using directory = await mkdtempDisposable(join(tmpdir(), "pi-apply-edits-test-"));
  await run(directory.path);
}

export async function withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
  const controller = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(15_000, undefined, { signal: controller.signal }).then(() => {
        throw new Error(`Timed out: ${message}`);
      }),
    ]);
  } finally {
    controller.abort();
  }
}

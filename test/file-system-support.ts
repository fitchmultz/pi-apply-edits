import assert from "node:assert/strict";
import { mkdtempDisposable, realpath } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { PublicationError } from "../src/file-system.ts";

export async function temporaryDirectory(t: TestContext): Promise<string> {
  const dir = await mkdtempDisposable(join(await realpath(tmpdir()), "pi-file-system-test-"));
  t.after(() => dir.remove());
  return dir.path;
}

export async function withFsMocks<T>(t: TestContext, run: () => Promise<T>): Promise<T> {
  syncBuiltinESMExports();
  try {
    return await run();
  } finally {
    t.mock.reset();
    syncBuiltinESMExports();
  }
}

export function outcome(modifiedFiles: readonly string[], uncertainFiles: readonly string[]) {
  return (error: unknown): error is PublicationError => {
    assert.ok(error instanceof PublicationError);
    assert.deepEqual(error.modifiedFiles, modifiedFiles);
    assert.deepEqual(error.uncertainFiles, uncertainFiles);
    return true;
  };
}

export function withErrorCode(message: RegExp, code: string) {
  return (error: unknown): boolean => {
    assert(error instanceof Error);
    assert.match(error.message, message);
    const cause = error.cause;
    assert(cause instanceof Error && "code" in cause);
    assert.equal(cause.code, code);
    return true;
  };
}

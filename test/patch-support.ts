import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applyPatchToFiles } from "../src/apply-edits.ts";
import { parsePatch } from "../src/patch/parser.ts";
import type { PatchUpdate } from "../src/patch/source.ts";
import { applyPatchUpdate } from "../src/patch/update.ts";
import { inCanonicalTemporaryDirectory } from "./editing-support.ts";

export interface PatchRecoveryFixture {
  readonly name: string;
  readonly original: string;
  readonly body: string;
  readonly preview?: boolean;
  readonly expected: readonly RegExp[];
  readonly forbidden?: readonly RegExp[];
}

export function wrapPatch(body: string): string {
  return `*** Begin Patch\n${body}\n*** End Patch`;
}

export function parsePatchUpdate(body: string): PatchUpdate {
  const operation = parsePatch(wrapPatch(`*** Update File: file.txt\n${body}`)).operations[0];
  assert(operation !== undefined);
  assert.equal(operation.kind, "update");
  return operation;
}

export function applyPatch(original: string, body: string): ReturnType<typeof applyPatchUpdate> {
  return applyPatchUpdate(original, parsePatchUpdate(body));
}

export function assertPatchError(
  run: () => unknown,
  expected: readonly RegExp[],
  forbidden: readonly RegExp[] = [],
): void {
  assert.throws(run, (error: unknown) => {
    assert(error instanceof Error);
    for (const pattern of expected) {
      assert.match(error.message, pattern);
    }
    for (const pattern of forbidden) {
      assert.doesNotMatch(error.message, pattern);
    }
    return true;
  });
}

export async function assertPatchRecoveryFailure(fixture: PatchRecoveryFixture): Promise<void> {
  const preview = fixture.preview ?? false;
  await inCanonicalTemporaryDirectory(async (cwd) => {
    const path = join(cwd, "file.txt");
    await writeFile(path, fixture.original);
    const result = await applyPatchToFiles(
      wrapPatch(`*** Update File: file.txt\n${fixture.body}`),
      cwd,
      preview,
    );
    const message = result.details.error ?? "";
    for (const expected of fixture.expected) {
      assert.match(message, expected);
    }
    for (const forbidden of fixture.forbidden ?? []) {
      assert.doesNotMatch(message, forbidden);
    }
    assert.ok(message.isWellFormed());
    assert.ok(Buffer.byteLength(message) < 3_200);
    assert.deepEqual(result.details.modifiedFiles, []);
    assert.deepEqual(
      result.details.files.map((file) => [file.path, file.status]),
      [[path, "failed"]],
    );
    assert.equal(result.details.preview, preview ? true : undefined);
    assert.equal(await readFile(path, "utf8"), fixture.original);
    assert.deepEqual(await readdir(cwd), ["file.txt"]);
  });
}

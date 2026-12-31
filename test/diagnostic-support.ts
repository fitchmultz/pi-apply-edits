import assert from "node:assert/strict";
import { mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  applyPatchToFiles,
  replaceTextInFiles,
  type EditingExecution,
  type TargetedEdit,
} from "../src/apply-edits.ts";
import { patch as patchEnvelope } from "./editor-support.ts";
import { singleDetails } from "./editing-support.ts";

interface DiagnosticFile {
  readonly replace: (edit: TargetedEdit) => Promise<EditingExecution>;
  readonly patch: (chunk: string) => Promise<EditingExecution>;
  readonly read: () => Promise<string>;
}

export async function diagnosticFile(t: TestContext, content: string): Promise<DiagnosticFile> {
  const directory = await mkdtempDisposable(join(tmpdir(), "pi-diagnostics-"));
  t.after(() => directory.remove());
  const path = "file.ts";
  const target = join(directory.path, path);
  await writeFile(target, content);
  return {
    replace: (edit: TargetedEdit) =>
      replaceTextInFiles({ files: [{ path, edits: [edit] }] }, directory.path),
    patch: (chunk: string) =>
      applyPatchToFiles(patchEnvelope(`*** Update File: ${path}\n${chunk}`), directory.path),
    read: () => readFile(target, "utf8"),
  };
}

export function failed(result: EditingExecution): string {
  assert.deepEqual(result.details.modifiedFiles, []);
  assert.deepEqual(
    result.details.files.map((file) => file.status),
    ["failed"],
  );
  assert(result.details.error !== undefined);
  return result.details.error;
}

export function applied(result: EditingExecution): void {
  assert.equal(singleDetails(result.details).status, "applied");
  assert.equal(result.details.modifiedFiles.length, 1);
}

export function errorMessageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    assert(error instanceof Error);
    return error.message;
  }
  assert.fail("Expected the targeted edit to fail");
}

export function retryText(error: string, label: string): string {
  const line = error.split("\n").find((entry) => entry.startsWith(label));
  assert(line !== undefined, error);
  const value: unknown = JSON.parse(line.slice(label.length));
  assert(typeof value === "string");
  return value;
}

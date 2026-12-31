import { mkdtempDisposable, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export async function editorDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtempDisposable(join(await realpath(tmpdir()), "pi-edit-contract-"));
  t.after(() => directory.remove());
  return directory.path;
}

export function patch(...operations: readonly string[]): string {
  return `*** Begin Patch\n${operations.join("\n")}\n*** End Patch`;
}

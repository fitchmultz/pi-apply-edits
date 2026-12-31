import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export async function nativePathFixture(t: TestContext): Promise<string> {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "pi-native-paths-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, "actual", "inner"), { recursive: true });
  await symlink("actual/inner", join(cwd, "link"));
  await writeFile(join(cwd, "actual", "target"), "native\n");
  await writeFile(join(cwd, "target"), "lexical\n");
  return cwd;
}

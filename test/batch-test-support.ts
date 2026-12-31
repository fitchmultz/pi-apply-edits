import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Worker } from "node:worker_threads";
import type { WriteFilesRequest } from "../src/apply-edits.ts";

interface ReplacementFixture {
  readonly cwd: string;
  readonly files: WriteFilesRequest["files"];
  readonly paths: readonly string[];
  readonly parents: readonly string[];
}

export async function replacementFixture(
  t: TestContext,
  count: number,
  parentCount = 1,
): Promise<ReplacementFixture> {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "pi-edit-batch-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const parents = Array.from({ length: parentCount }, (_, index) => join(cwd, `dir-${index}`));
  await Promise.all(parents.map((parent) => mkdir(parent)));
  const files = Array.from({ length: count }, (_, index) => ({
    path: join(cwd, `dir-${index % parentCount}`, `file-${index}`),
    content: `after ${index}\n`,
    mode: "replace" as const,
  }));
  const paths = files.map((file) => file.path);
  await Promise.all(paths.map((path, index) => writeFile(path, `before ${index}\n`)));
  return { cwd, files, paths, parents };
}

export function observeWorkers(
  t: TestContext,
  onSpawn?: (worker: Worker, workers: readonly Worker[]) => void,
): Worker[] {
  const workers: Worker[] = [];
  const observe = (worker: Worker) => {
    workers.push(worker);
    onSpawn?.(worker, workers);
  };
  process.on("worker", observe);
  t.after(async () => {
    process.off("worker", observe);
    await Promise.allSettled(workers.map((worker) => worker.terminate()));
  });
  return workers;
}

import assert from "node:assert/strict";
import { readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  bulkRename,
  coordinated,
  createWire,
  fixtureTask,
  largeFile,
  replace,
  singleFile,
} from "./eval-ab-support.ts";

nodeTest("eval fixture mutation and export integrity checks", { concurrency: 4 }, async (t) => {
  await Promise.all([
    ...[
      {
        task: "single-file-multi-hunk",
        solution: singleFile,
        path: "src/shipping.ts",
        name: "regionalRate42",
      },
      {
        task: "large-file-surgical-edit",
        solution: largeFile,
        path: "src/ingest.ts",
        name: "partitionId42",
      },
    ].map((item) =>
      t.test(
        `${item.task}: rejects a renamed unrelated export even when the export count is unchanged`,
        async (context) => {
          const fixture = fixtureTask(item.task);
          const { workdir, clean } = await fixture.createWorkspace();
          context.after(clean);
          await item.solution(workdir);
          await replace(workdir, item.path, item.name, "renamedUnrelatedExport");
          const result = await fixture.verify(workdir);
          assert.equal(result.passed, false);
          assert.equal(result.behaviorPassed, false);
          assert.deepEqual(result.unexpectedFiles, []);
          assert.deepEqual(result.missingEdits, []);
        },
      ),
    ),
    ...[
      {
        undetected: "percentage",
        coverage: 'test("label prefix", () => assert.ok(progressLabel(2, 3).startsWith("2/3 ")));',
      },
      {
        undetected: "progressLabel",
        coverage: 'test("percentage", () => assert.equal(percentage(1, 4), 25));',
      },
    ].map((item) =>
      t.test(
        `create-and-wire rejects a submitted test suite that does not catch broken ${item.undetected}`,
        async (context) => {
          const fixture = fixtureTask("create-and-wire");
          const { workdir, clean } = await fixture.createWorkspace();
          context.after(clean);
          await createWire(workdir);
          const testPath = join(workdir, "test/progress.test.ts");
          const passingTest = await readFile(testPath, "utf8");
          const submittedTest = `${passingTest.split("\n").slice(0, 4).join("\n")}\n${item.coverage}\n`;
          await writeFile(testPath, submittedTest);
          const result = await fixture.verify(workdir);
          assert.equal(result.passed, false);
          assert.match(
            result.behaviorError ?? "",
            new RegExp(`Submitted tests passed with broken ${item.undetected} behavior`, "u"),
          );
          assert.equal(await readFile(testPath, "utf8"), submittedTest);
          assert.deepEqual((await readdir(join(workdir, "src"))).toSorted(), [
            "clamp.ts",
            "index.ts",
            "percentage.ts",
            "progress.ts",
          ]);
        },
      ),
    ),
    t.test(
      "sliced-read-disambiguation rejects dropping unrelated providerAlias exports",
      async (context) => {
        const task = fixtureTask("sliced-read-disambiguation");
        const { workdir, clean } = await task.createWorkspace();
        context.after(clean);
        await writeFile(
          join(workdir, "src/aliases.ts"),
          `export const normalizeUs = (value: string) => value.trim().toLowerCase();
export const normalizeEu = (value: string) => value.trim().toLowerCase().replace(/\\s+/g, "-");
export const normalizeApac = (value: string) => value.trim().toLowerCase();
`,
        );
        const result = await task.verify(workdir);
        assert.equal(result.passed, false);
        assert.equal(result.behaviorPassed, false);
      },
    ),
    t.test("create-and-wire rejects progressLabel duplicating percentage math", async (context) => {
      const task = fixtureTask("create-and-wire");
      const { workdir, clean } = await task.createWorkspace();
      context.after(clean);
      await createWire(workdir);
      await writeFile(
        join(workdir, "src/progress.ts"),
        "export const progressLabel = (done: number, total: number) => `${done}/${total} (${total > 0 ? Math.round((100 * done) / total) : 0}%)`;\n",
      );
      const result = await task.verify(workdir);
      assert.equal(result.passed, false);
      assert.equal(result.behaviorPassed, false);
    }),
    ...[
      {
        task: "multi-file-coordinated-refactor",
        solution: coordinated,
        testPath: "test/quote.test.ts",
        mutatedName: "estimateDelivery",
      },
      {
        task: "bulk-symbol-rename",
        solution: bulkRename,
        testPath: "test/money.test.ts",
        mutatedName: "netCents",
      },
    ].map((item) =>
      t.test(
        `${item.task} rejects a weakened test that does not catch broken ${item.mutatedName}`,
        async (context) => {
          const fixture = fixtureTask(item.task);
          const { workdir, clean } = await fixture.createWorkspace();
          context.after(clean);
          await item.solution(workdir);
          await writeFile(
            join(workdir, item.testPath),
            'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("vacuous", () => assert.ok(true));\n',
          );
          const result = await fixture.verify(workdir);
          assert.equal(result.passed, false);
          assert.match(
            result.behaviorError ?? "",
            new RegExp(`Submitted tests passed with broken ${item.mutatedName} behavior`, "u"),
          );
        },
      ),
    ),
    t.test(
      "mutation checks preserve dangling and external symlinks in fixture copies",
      async (context) => {
        const fixture = fixtureTask("multi-file-coordinated-refactor");
        const { workdir, clean } = await fixture.createWorkspace();
        context.after(clean);
        await coordinated(workdir);
        await symlink("does-not-exist", join(workdir, "dangling"));
        await symlink(devNull, join(workdir, "external"));
        const path = join(workdir, "test/quote.test.ts");
        await writeFile(
          path,
          `${await readFile(path, "utf8")}
import { readlinkSync } from "node:fs";
test("symlinks stay verbatim", () => {
  assert.equal(readlinkSync(new URL("../dangling", import.meta.url)), "does-not-exist");
  assert.equal(readlinkSync(new URL("../external", import.meta.url)), ${JSON.stringify(devNull)});
});
`,
        );
        const result = await fixture.verify(workdir);
        assert.equal(result.behaviorPassed, true, result.behaviorError);
        assert.deepEqual(result.unexpectedFiles, ["dangling", "external"]);
      },
    ),
  ]);
});

nodeTest("sequential behavior and mutation checks share one deadline", async (context) => {
  const fixture = fixtureTask("multi-file-coordinated-refactor");
  const { workdir, clean } = await fixture.createWorkspace();
  context.after(clean);
  await coordinated(workdir);
  const path = join(workdir, "test/quote.test.ts");
  await writeFile(
    path,
    `${await readFile(path, "utf8")}\nawait new Promise((resolve) => setTimeout(resolve, 400));\n`,
  );
  assert.equal((await fixture.verify(workdir, 1_000)).behaviorPassed, false);
  const relaxed = await fixture.verify(workdir, 10_000);
  assert.equal(relaxed.passed, true, relaxed.behaviorError);
});

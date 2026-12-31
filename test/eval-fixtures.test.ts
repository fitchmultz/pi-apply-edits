import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { evalTasks } from "../scripts/eval/tasks.ts";
import { references } from "./eval-ab-support.ts";

nodeTest(
  "synthetic eval fixtures fail before editing, pass references, and reject extra files",
  { concurrency: 4 },
  async (t) => {
    await Promise.all(
      evalTasks.map((task) =>
        t.test(task.id, async (context) => {
          const reference = references[task.id];
          assert.ok(reference);
          const { workdir, clean } = await task.createWorkspace();
          context.after(clean);
          const initial = await task.verify(workdir);
          assert.equal(initial.passed, false);
          assert.equal(initial.behaviorPassed, false);
          assert.deepEqual(initial.unexpectedFiles, []);
          await reference(workdir);
          const edited = await task.verify(workdir);
          assert.equal(edited.passed, true, edited.behaviorError);
          assert.deepEqual(edited.missingEdits, []);
          await writeFile(join(workdir, "README.md"), "unintended tracked change\n");
          await mkdir(join(workdir, "scratch"));
          await writeFile(join(workdir, "scratch/leftover.txt"), "unintended ignored file\n");
          const extra = await task.verify(workdir);
          assert.equal(extra.behaviorPassed, true);
          assert.equal(extra.passed, false);
          assert.deepEqual(extra.unexpectedFiles, ["README.md", "scratch/leftover.txt"]);
        }),
      ),
    );
  },
);

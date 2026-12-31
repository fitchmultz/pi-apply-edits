import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { replacementFixture } from "./batch-test-support.ts";
import { withTimeout, filePath } from "./editing-support.ts";
import { withRacingEditing } from "./racing.ts";

const originalOpen = nodeFs.promises.open;

function firstWindow(label: string) {
  const ready: PromiseWithResolvers<void> = Promise.withResolvers();
  let started = 0;
  return {
    enter() {
      started++;
      if (started === 4) {
        ready.resolve();
      }
      return withTimeout(ready.promise, `Four ${label} operations must make progress together`);
    },
    count: () => started,
  };
}

nodeTest(
  "four files plan and stage together; a speculative failure waits for its turn",
  {
    timeout: 30_000,
  },
  async (t) => {
    const { cwd, files, paths, parents } = await replacementFixture(t, 8);
    const planning = firstWindow("planning");
    const staging = firstWindow("staging");
    let planned = false;
    let firstPlanned: number | undefined;
    let firstCompleted: number | undefined;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const [path, flags] = args;
            if (typeof path !== "string") {
              return originalOpen(...args);
            }
            if (!planned && paths.includes(path)) {
              await planning.enter();
            }
            if (
              basename(path) === "replacement" &&
              flags === (nodeFs.constants.O_RDWR | nodeFs.constants.O_NOFOLLOW)
            ) {
              await staging.enter();
              const handle = await originalOpen(...args);
              const write = handle.writeFile.bind(handle);
              handle.writeFile = async (data, options) => {
                if (Buffer.isBuffer(data) && data.toString("utf8") === "after 2\n") {
                  throw new Error("injected preparation failure");
                }
                return write(data, options);
              };
              return handle;
            }
            return originalOpen(...args);
          },
        );
      },
      async (editing) => {
        const result = await editing.writeFiles({ files }, cwd, undefined, (message) => {
          if (message.startsWith("Planned 1/")) {
            firstPlanned = planning.count();
          }
          if (message.startsWith("Planned 8/")) {
            planned = true;
          }
          if (message.startsWith("Completed 1/")) {
            firstCompleted = staging.count();
          }
        });
        assert.match(
          result.details.error ?? "",
          /publishing files\[2\].*injected preparation failure/,
        );
        assert.deepEqual(result.details.modifiedFiles, paths.slice(0, 2));
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          [
            "applied",
            "applied",
            "failed",
            "unattempted",
            "unattempted",
            "unattempted",
            "unattempted",
            "unattempted",
          ],
        );
        assert.equal(firstPlanned, 4);
        assert.equal(firstCompleted, 4);
      },
    );
    assert.deepEqual(
      await Promise.all(paths.map((path) => readFile(path, "utf8"))),
      files.map((file, index) => (index < 2 ? file.content : `before ${index}\n`)),
    );
    for (const parent of parents) {
      assert.deepEqual((await readdir(parent)).sort(), paths.map((path) => basename(path)).sort());
    }
  },
);

nodeTest(
  "a fatal preflight keeps later speculative evidence out of receipts and never stages",
  async (t) => {
    const { cwd, files, paths, parents } = await replacementFixture(t, 4);
    const invalid = paths[1];
    assert(invalid !== undefined);
    await rm(invalid);
    await mkdir(invalid);
    const stages: string[] = [];
    const originalMkdir = nodeFs.promises.mkdir;
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "mkdir",
          async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
            const [path] = args;
            if (typeof path === "string" && parents.includes(dirname(path))) {
              stages.push(path);
            }
            return originalMkdir(...args);
          },
        );
      },
      async (editing) => {
        const result = await editing.writeFiles({ files }, cwd);
        assert.match(result.details.error ?? "", /files\[1\].*not a regular file/);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map((file) => [file.status, file.bytesBefore]),
          [
            ["unattempted", 9],
            ["failed", undefined],
            ["unattempted", undefined],
            ["unattempted", undefined],
          ],
        );
        assert.deepEqual(stages, []);
        assert.deepEqual(
          await Promise.all(
            paths.filter((path) => path !== invalid).map((path) => readFile(path, "utf8")),
          ),
          ["before 0\n", "before 2\n", "before 3\n"],
        );
      },
    );
  },
);

for (const change of ["growth", "shrink"] as const) {
  nodeTest(`staging verification rejects ${change} before publication`, async (t) => {
    const { cwd, files, paths } = await replacementFixture(t, 2);
    await withRacingEditing(
      (mock) => {
        mock.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const handle = await originalOpen(...args);
            const [path, flags] = args;
            if (
              typeof path !== "string" ||
              basename(path) !== "replacement" ||
              (flags !== (nodeFs.constants.O_RDONLY | nodeFs.constants.O_NONBLOCK) &&
                flags !==
                  (nodeFs.constants.O_RDONLY |
                    nodeFs.constants.O_NONBLOCK |
                    nodeFs.constants.O_NOFOLLOW))
            ) {
              return handle;
            }
            const inspect = handle.stat.bind(handle);
            mock.method(
              handle,
              "stat",
              async (...options: Readonly<Parameters<typeof inspect>>) => {
                const before = await inspect(...options);
                if (change === "growth") {
                  nodeFs.appendFileSync(path, "more");
                } else {
                  nodeFs.truncateSync(path, 1);
                }
                return before;
              },
              { times: 1 },
            );
            return handle;
          },
        );
      },
      async (editing) => {
        const result = await editing.writeFiles({ files }, cwd);
        assert.match(result.details.error ?? "", /File changed while verifying/);
        assert.deepEqual(result.details.modifiedFiles, []);
        assert.deepEqual(
          result.details.files.map((file) => file.status),
          ["failed", "unattempted"],
        );
        assert.deepEqual(await Promise.all(paths.map((path) => readFile(path, "utf8"))), [
          "before 0\n",
          "before 1\n",
        ]);
      },
    );
  });
}

const middleOperations = [
  {
    name: "unchanged file",
    path: "file-1",
    mode: "replace",
    content: "before 1\n",
    statuses: ["applied", "unchanged", "applied"],
  },
  {
    name: "failed plan",
    path: "missing",
    mode: "replace",
    content: "never written\n",
    statuses: ["applied", "failed", "applied"],
  },
  {
    name: "create",
    path: "created",
    mode: "create",
    content: "created\n",
    statuses: ["applied", "applied", "applied"],
  },
] as const;

for (const { name, path, mode, content, statuses } of middleOperations) {
  nodeTest(
    `replacement staging respects a middle ${name}`,
    { skip: process.platform === "android" },
    async (t) => {
      const { cwd, files, parents } = await replacementFixture(t, 3, 3);
      const [first, , last] = files;
      const [firstParent, middleParent, lastParent] = parents;
      assert(first && last);
      assert(firstParent !== undefined && middleParent !== undefined && lastParent !== undefined);
      const middle = { path: join(middleParent, path), content, mode };
      const lastStages: PromiseWithResolvers<void> = Promise.withResolvers();
      const originalMkdir = nodeFs.promises.mkdir;
      let observed: { first: string; middleExists: boolean } | undefined;

      await withRacingEditing(
        (mock) => {
          mock.method(
            nodeFs.promises,
            "mkdir",
            async (...args: Readonly<Parameters<typeof originalMkdir>>) => {
              const target = filePath(args[0]);
              if (basename(target).startsWith(".pi-apply-edits-")) {
                const parent = dirname(target);
                if (parent === firstParent && mode === "replace") {
                  await withTimeout(
                    lastStages.promise,
                    "later replacement must stage before the first can finish",
                  );
                } else if (parent === lastParent && observed === undefined) {
                  observed = {
                    first: nodeFs.readFileSync(first.path, "utf8"),
                    middleExists: nodeFs.existsSync(middle.path),
                  };
                  lastStages.resolve();
                }
              }
              return originalMkdir(...args);
            },
          );
        },
        async (editing) => {
          const result = await editing.writeFiles({ files: [first, middle, last] }, cwd);
          assert.deepEqual(
            result.details.files.map((file) => file.status),
            statuses,
          );
          if (name === "failed plan") {
            assert.match(result.details.error ?? "", /Applied 2\/3 files/);
            assert.deepEqual(await readdir(middleParent), ["file-1"]);
          } else {
            assert.equal(result.details.error, undefined, result.summary);
            assert.equal(await readFile(middle.path, "utf8"), content);
          }
        },
      );
      assert.deepEqual(observed, {
        first: mode === "create" ? first.content : "before 0\n",
        middleExists: name !== "failed plan",
      });
      assert.equal(await readFile(first.path, "utf8"), first.content);
      assert.equal(await readFile(last.path, "utf8"), last.content);
    },
  );
}

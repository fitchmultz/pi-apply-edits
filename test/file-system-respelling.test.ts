import assert from "node:assert/strict";
import nodeFs from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  captureEntrySnapshot,
  captureSnapshot,
  planEntryMove,
  publishEntryMove,
} from "../src/file-system.ts";
import { lstatIfExists } from "../src/fs/observation.ts";
import { ReplacementPublicationError } from "../src/fs/replacement.ts";
import { inCanonicalTemporaryDirectory as fixture } from "./editing-support.ts";
import { outcome, withFsMocks } from "./file-system-support.ts";
import { withRacingFileSystem } from "./racing.ts";

nodeTest(
  "case-only rename leaves the original entry intact when volume verification fails",
  async (t) => {
    await fixture(async (cwd) => {
      const source = join(cwd, "readme.md");
      await writeFile(source, "original");
      const entry = await captureEntrySnapshot(source);
      assert(entry);
      const plan = await planEntryMove(entry, join(cwd, "README.md"));
      if (plan.respelling !== true) {
        t.skip("requires a case-insensitive temporary directory");
        return;
      }
      const open = nodeFs.promises.open;
      await withRacingFileSystem(
        (tracker) => {
          tracker.method(nodeFs.promises, "open", async (...args: Parameters<typeof open>) => {
            if (args[1] === "wx") {
              throw Object.assign(new Error("volume probe failure"), { code: "EIO" });
            }
            return open(...args);
          });
        },
        async (fs) => {
          await assert.rejects(
            fs.publishEntryMove(plan),
            /Could not check the filesystem.*volume probe failure/,
          );
        },
        { coldStart: true },
      );
      assert.deepEqual(await readdir(cwd), ["readme.md"]);
      assert.equal(await readFile(source, "utf8"), "original");
    });
  },
);

nodeTest("pure respelling honours cancellation in beforeCommit", async (t) => {
  await fixture(async (directory) => {
    const source = join(directory, "readme.md");
    const target = join(directory, "README.md");
    await writeFile(source, "source\n");
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    const plan = await planEntryMove(entry, target);
    if (plan.respelling !== true) {
      t.skip("requires a case-insensitive temporary directory");
      return;
    }
    const abort = new AbortController();
    await assert.rejects(
      publishEntryMove(plan, undefined, abort.signal, { beforeCommit: () => abort.abort() }),
      outcome([], []),
    );
    assert.deepEqual(await readdir(directory), ["readme.md"]);
    assert.equal(await readFile(source, "utf8"), "source\n");
  });
});

nodeTest("pure respelling preserves a symbolic-link entry", async (t) => {
  await fixture(async (directory) => {
    const source = join(directory, "link");
    const target = join(directory, "LINK");
    await symlink("missing", source);
    if (!(await lstatIfExists(target))) {
      t.skip("requires a case-insensitive temporary directory");
      return;
    }
    const entry = await captureEntrySnapshot(target);
    assert.ok(entry);
    assert.equal(entry.actualPath, source);
    const plan = await planEntryMove(entry, target);
    assert.equal(plan.respelling, true);
    assert.deepEqual(await publishEntryMove(plan), []);
    assert.deepEqual(await readdir(directory), ["LINK"]);
    assert.equal(await readlink(target), "missing");
    assert.equal((await lstat(target, { bigint: true })).ino, entry.stats.ino);
  });
});

nodeTest(
  "content respelling rejects external writes in beforeCommit without renaming",
  async (t) => {
    await fixture(async (directory) => {
      const source = join(directory, "readme.md");
      const target = join(directory, "README.md");
      await writeFile(source, "old\n");
      const entry = await captureEntrySnapshot(source);
      const snapshot = await captureSnapshot(source);
      assert.ok(entry && snapshot);
      const plan = await planEntryMove(entry, target);
      if (plan.respelling !== true) {
        t.skip("requires a case-insensitive temporary directory");
        return;
      }
      await assert.rejects(
        publishEntryMove(plan, { snapshot, bytes: Buffer.from("requested\n") }, undefined, {
          beforeCommit: async () => {
            assert.equal(await readFile(source, "utf8"), "requested\n");
            await writeFile(source, "external\n");
          },
        }),
        (error: unknown) => {
          assert(outcome([source], [])(error));
          assert.match(error.message, /changed before.*respelling/i);
          assert.doesNotMatch(error.message, /No changes were written/);
          return true;
        },
      );
      assert.deepEqual(await readdir(directory), ["readme.md"]);
      assert.equal(await readFile(source, "utf8"), "external\n");
    });
  },
);

nodeTest("content respelling cancellation retains the earlier committed content", async (t) => {
  await fixture(async (directory) => {
    const source = join(directory, "readme.md");
    const target = join(directory, "README.md");
    await writeFile(source, "old\n");
    const entry = await captureEntrySnapshot(source);
    const snapshot = await captureSnapshot(source);
    assert.ok(entry && snapshot);
    const plan = await planEntryMove(entry, target);
    if (plan.respelling !== true) {
      t.skip("requires a case-insensitive temporary directory");
      return;
    }
    const abort = new AbortController();
    await assert.rejects(
      publishEntryMove(plan, { snapshot, bytes: Buffer.from("requested\n") }, abort.signal, {
        beforeCommit: () => abort.abort(),
      }),
      (error: unknown) => {
        assert(outcome([source], [])(error));
        assert.match(error.message, /aborted.*content change was already published/i);
        return true;
      },
    );
    assert.deepEqual(await readdir(directory), ["readme.md"]);
    assert.equal(await readFile(source, "utf8"), "requested\n");
  });
});

nodeTest("pure respelling applies APFS sharp-S case folding", async (t) => {
  await fixture(async (directory) => {
    const source = join(directory, "straße.md");
    const target = join(directory, "STRAẞE.md");
    await writeFile(source, "source\n");
    const entry = await captureEntrySnapshot(source);
    assert.ok(entry);
    const folded = await lstatIfExists(target);
    if (!folded || folded.ino !== entry.stats.ino) {
      t.skip("requires a filesystem that folds sharp-S case like APFS");
      return;
    }
    const plan = await planEntryMove(entry, target);
    assert.equal(plan.respelling, true);
    assert.deepEqual(await publishEntryMove(plan), []);
    assert.deepEqual(await readdir(directory), ["STRAẞE.md"]);
    assert.equal(await readFile(target, "utf8"), "source\n");
    assert.equal((await lstat(target, { bigint: true })).ino, entry.stats.ino);
  });
});

nodeTest("respelling detects changes after the renamed entry is published", async (t) => {
  for (const race of ["metadata changed", "parent became a link"] as const) {
    await t.test(race, async (subtest) => {
      await fixture(async (directory) => {
        const parent = join(directory, "parent");
        const movedParent = join(directory, "moved-parent");
        const source = join(parent, "name");
        const target = join(parent, "NAME");
        await mkdir(parent);
        await writeFile(source, "keep", { mode: 0o644 });
        const entry = await captureEntrySnapshot(source);
        assert(entry);
        const plan = await planEntryMove(entry, target);
        if (plan.respelling !== true) {
          subtest.skip("requires a case-insensitive temporary directory");
          return;
        }

        const originalRename = nodeFs.promises.rename;
        subtest.mock.method(
          nodeFs.promises,
          "rename",
          async (...args: Parameters<typeof originalRename>) => {
            await originalRename(...args);
            if (args[0] !== source || args[1] !== target) {
              return;
            }
            if (race === "metadata changed") {
              await chmod(target, 0o600);
            } else {
              await originalRename(parent, movedParent);
              await symlink(movedParent, parent);
            }
          },
        );
        await withFsMocks(subtest, async () => {
          await assert.rejects(publishEntryMove(plan), (error: unknown) => {
            assert(outcome([], [source, target])(error));
            assert.match(
              error.message,
              race === "metadata changed"
                ? /Move destination could not be verified/
                : /Entry parent changed before commit/,
            );
            return true;
          });
        });
        assert.deepEqual(await readdir(parent), ["NAME"]);
        assert.equal(await readFile(target, "utf8"), "keep");
        const published = await lstat(target, { bigint: true });
        assert.equal(published.ino, entry.stats.ino);
        if (race === "metadata changed") {
          assert.equal(published.mode & 0o777n, 0o600n);
        } else {
          assert.equal(await readlink(parent), movedParent);
        }
      });
    });
  }
});

nodeTest(
  "edited respelling syncs one parent and retains sync warnings when the rename fails",
  async (t) => {
    for (const fail of [false, true]) {
      await t.test(
        fail ? "rename refused after content commit" : "fully published",
        async (subtest) => {
          await fixture(async (directory) => {
            const source = join(directory, "note.txt");
            const target = join(directory, "NOTE.txt");
            await writeFile(source, "old\n");
            const entry = await captureEntrySnapshot(source);
            const snapshot = await captureSnapshot(source);
            assert(entry && snapshot);
            const plan = await planEntryMove(entry, target);
            if (plan.respelling !== true) {
              subtest.skip("requires a case-insensitive temporary directory");
              return;
            }

            const synced: string[] = [];
            const publication = publishEntryMove(
              plan,
              { snapshot, bytes: Buffer.from("new\n") },
              undefined,
              {
                deferParentSync: async (parent) => {
                  synced.push(parent);
                  if (fail) {
                    throw new Error("sync refused");
                  }
                },
                beforeCommit: () => {
                  if (fail) {
                    throw new Error("rename refused");
                  }
                },
              },
            );
            if (fail) {
              await assert.rejects(publication, (error: unknown) => {
                assert(error instanceof ReplacementPublicationError);
                assert(outcome([source], [])(error));
                assert.equal(error.warnings.length, 1);
                assert.match(error.warnings[0] ?? "", /sync refused/);
                assert.match(error.message, /rename refused/);
                return true;
              });
            } else {
              assert.deepEqual(await publication, []);
            }
            assert.deepEqual(synced, [directory]);
            assert.deepEqual(await readdir(directory), [fail ? "note.txt" : "NOTE.txt"]);
            assert.equal(await readFile(fail ? source : target, "utf8"), "new\n");
          });
        },
      );
    }
  },
);

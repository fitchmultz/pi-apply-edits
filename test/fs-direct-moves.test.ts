import assert from "node:assert/strict";
import nodeFs, { type PathLike } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  captureEntrySnapshot,
  captureSnapshot,
  planEntryMove,
  planNewFile,
  publishEntryMove,
} from "../src/file-system.ts";
import { publishDirectEntryMove, publishMoveDestination } from "../src/fs/entry-move.ts";
import {
  filePath,
  execFile as execText,
  inCanonicalTemporaryDirectory as fixture,
} from "./editing-support.ts";
import { temporaryDirectory } from "./file-system-support.ts";
import { withPrivateFs } from "./fs-direct-support.ts";
import { withRacingFileSystem } from "./racing.ts";

nodeTest(
  "failed verifyReservedDirectories rollback keeps destination uncertain, not modified",
  async (t) => {
    const cwd = await temporaryDirectory(t);
    const source = join(cwd, "src.txt");
    const dest = join(cwd, "dst.txt");
    const reserved = join(cwd, "reserved");
    await writeFile(source, "hello\n");
    await mkdir(reserved);
    const reservedStats = await lstat(reserved, { bigint: true });
    const entry = await captureEntrySnapshot(source);
    assert(entry !== undefined);
    const plan = await planEntryMove(entry, dest);
    const originalLstat = nodeFs.promises.lstat;
    let checks = 0;

    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "lstat",
          async (...args: Readonly<Parameters<typeof originalLstat>>) => {
            if (filePath(args[0]) === reserved && ++checks === 2) {
              // The directory escaped after link verification; preserve a same-inode writer.
              await rm(reserved, { recursive: true, force: true });
              await writeFile(dest, "external\n");
            }
            return originalLstat(...args);
          },
        );
      },
      async ({ entryMove, errors }) => {
        let caught: unknown;
        try {
          await entryMove.publishMoveDestination(
            plan,
            { path: entry.actualPath, stats: entry.stats },
            undefined,
            new Map([[reserved, reservedStats]]),
          );
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof errors.PublicationError);
        assert.deepEqual(caught.modifiedFiles, []);
        assert.deepEqual(caught.uncertainFiles, [dest]);
        assert.match(caught.message, /Destination rollback was incomplete/);
        assert.equal(await readFile(dest, "utf8"), "external\n");
        assert.equal(await readFile(source, "utf8"), "external\n");
        assert.equal((await lstat(dest)).ino, (await lstat(source)).ino);
      },
    );
  },
);

nodeTest(
  "ReplacementMove.cleanup checks CleanupOutcome and reports escaped prepared candidate",
  async (t) => {
    const cwd = await temporaryDirectory(t);
    const source = join(cwd, "source.txt");
    const dest = join(cwd, "dest.txt");
    const escaped = join(cwd, "escaped-candidate");
    await writeFile(source, "old\n");
    const entry = await captureEntrySnapshot(source);
    const snapshot = await captureSnapshot(source);
    assert(entry !== undefined && snapshot !== undefined);
    const plan = await planEntryMove(entry, dest);

    const warnings = await publishDirectEntryMove(
      plan,
      { snapshot, bytes: Buffer.from("new\n") },
      undefined,
      {
        afterCommit: async () => {
          const stagingDir = (await readdir(cwd)).find((name) => name.endsWith(".tmpdir"));
          assert(stagingDir !== undefined);
          await rename(join(cwd, stagingDir, "move"), escaped);
        },
      },
    );

    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /Prepared move file is no longer at/);
    assert.equal(await readFile(dest, "utf8"), "new\n");
    assert.equal(await readFile(escaped, "utf8"), "new\n");
    const leftoverDirs = (await readdir(cwd)).filter((name) => name.endsWith(".tmpdir"));
    assert.deepEqual(leftoverDirs, []);
  },
);

nodeTest(
  "Android atomic-entry rollback checks parent, published state, and post-rollback verification",
  async (t) => {
    const cwd = await temporaryDirectory(t);
    const source = join(cwd, "atomic-src.txt");
    const dest = join(cwd, "atomic-dst.txt");
    const reserved = join(cwd, "reserved");
    await writeFile(source, "atomic\n");
    await mkdir(reserved);
    const reservedStats = await lstat(reserved, { bigint: true });
    const originalLstat = nodeFs.promises.lstat;
    let checks = 0;

    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "lstat",
          async (...args: Readonly<Parameters<typeof originalLstat>>) => {
            if (filePath(args[0]) === reserved && ++checks === 2) {
              await rm(reserved, { recursive: true, force: true });
              // Mutate mode on destination (same inode, different samePublishedState).
              await chmod(dest, 0o600);
            }
            return originalLstat(...args);
          },
        );
      },
      async ({ entryMove, snapshot, errors }) => {
        const entry = await snapshot.captureEntrySnapshot(source);
        assert(entry !== undefined);
        const plan = await entryMove.planEntryMove(entry, dest);
        let caught: unknown;
        try {
          await entryMove.publishMoveDestination(
            plan,
            { path: entry.actualPath, stats: entry.stats },
            undefined,
            new Map([[reserved, reservedStats]]),
          );
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof errors.PublicationError);
        assert.match(caught.message, /Move destination changed before rollback/);
        assert.deepEqual(caught.modifiedFiles, []);
        assert.deepEqual(new Set(caught.uncertainFiles), new Set([dest, source]));
      },
      { simulateAndroid: true },
    );

    // Clean atomic-entry rollback succeeds and restores source with destination absent.
    const source2 = join(cwd, "atomic-src2.txt");
    const dest2 = join(cwd, "atomic-dst2.txt");
    const reserved2 = join(cwd, "reserved2");
    await writeFile(source2, "atomic2\n");
    await mkdir(reserved2);
    const reserved2Stats = await lstat(reserved2, { bigint: true });
    let checks2 = 0;

    await withPrivateFs(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "lstat",
          async (...args: Readonly<Parameters<typeof originalLstat>>) => {
            if (filePath(args[0]) === reserved2 && ++checks2 === 2) {
              await rm(reserved2, { recursive: true, force: true });
            }
            return originalLstat(...args);
          },
        );
      },
      async ({ entryMove, snapshot, errors }) => {
        const entry = await snapshot.captureEntrySnapshot(source2);
        assert(entry !== undefined);
        const plan = await entryMove.planEntryMove(entry, dest2);
        let caught: unknown;
        try {
          await entryMove.publishMoveDestination(
            plan,
            { path: entry.actualPath, stats: entry.stats },
            undefined,
            new Map([[reserved2, reserved2Stats]]),
          );
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof errors.PublicationError);
        assert.deepEqual(caught.modifiedFiles, []);
        assert.deepEqual(caught.uncertainFiles, []);
      },
      { simulateAndroid: true },
    );

    assert.equal(await readFile(source2, "utf8"), "atomic2\n");
    await assert.rejects(lstat(dest2), /ENOENT/);
  },
);

nodeTest(
  "DestinationMove.run checks throwIfAborted immediately before filesystem checks",
  async (t) => {
    const cwd = await temporaryDirectory(t);
    const source = join(cwd, "src.txt");
    const dest = join(cwd, "dst.txt");
    await writeFile(source, "hello\n");
    const entry = await captureEntrySnapshot(source);
    assert(entry !== undefined);
    const plan = await planEntryMove(entry, dest);
    const controller = new AbortController();
    controller.abort();
    let hookCalled = false;

    await assert.rejects(
      publishMoveDestination(
        plan,
        {
          path: entry.actualPath,
          stats: entry.stats,
          hooks: {
            beforeCommit: () => {
              hookCalled = true;
            },
          },
        },
        controller.signal,
      ),
      /Operation aborted before file content was committed/,
    );
    assert.equal(hookCalled, false);
    await assert.rejects(lstat(dest), /ENOENT/);
  },
);

nodeTest(
  "DestinationMove.validate rejects non-writable source parent before publishing destination",
  { skip: process.getuid?.() === 0 && "root can write to 0o500 directories" },
  async (t) => {
    const cwd = await temporaryDirectory(t);
    const srcDir = join(cwd, "src-dir");
    const dstDir = join(cwd, "dst-dir");
    await mkdir(srcDir);
    await mkdir(dstDir);
    const source = join(srcDir, "file.txt");
    const dest = join(dstDir, "file.txt");
    await writeFile(source, "hello\n");
    const entry = await captureEntrySnapshot(source);
    assert(entry !== undefined);
    const plan = await planEntryMove(entry, dest);

    await chmod(srcDir, 0o500);
    try {
      await assert.rejects(
        publishMoveDestination(plan, { path: entry.actualPath, stats: entry.stats }),
        /Directory must be writable to publish/,
      );
    } finally {
      await chmod(srcDir, 0o700);
    }
    await assert.rejects(lstat(dest), /ENOENT/);
    assert.equal(await readFile(source, "utf8"), "hello\n");
  },
);

nodeTest(
  "probeEntryLink verifies sameLinkedSnapshot and cleans up probe files on error",
  async (t) => {
    const cwd = await temporaryDirectory(t);
    const source = join(cwd, "src.txt");
    const dest = join(cwd, "dst.txt");
    await writeFile(source, "hello\n");
    const originalLink = nodeFs.promises.link;

    // Simulate a broken filesystem where link() copies to a new inode instead of hard-linking.
    await withRacingFileSystem(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "link",
          async (...args: Readonly<Parameters<typeof originalLink>>) => {
            await writeFile(filePath(args[1]), "");
          },
        );
      },
      async (fsMod) => {
        const entry = await fsMod.captureEntrySnapshot(source);
        assert(entry !== undefined);
        await assert.rejects(
          fsMod.planEntryMove(entry, dest),
          /No-clobber moves are unavailable.*did not preserve the source entry/,
        );
      },
    );

    // Probe source (which had our expected identity) was removed even though probe target had a foreign inode.
    const tmpFiles = (await readdir(cwd)).filter((name) => name.startsWith(".pi-apply-edits-"));
    assert.equal(tmpFiles.length, 1);
  },
);

nodeTest(
  "probeEntryLink uses fd stat for regular probes and discloses unverified probe path when probe stat fails",
  async (t) => {
    const cwd = await temporaryDirectory(t);
    const linkSource = join(cwd, "sym-src");
    const linkDest = join(cwd, "sym-dst");
    await symlink("target-file", linkSource);
    const originalLstat = nodeFs.promises.lstat;
    const originalSymlink = nodeFs.promises.symlink;
    let probePath = "";

    // Inject lstat(probe) failure immediately after symlink probe creation.
    await withRacingFileSystem(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "symlink",
          async (...args: Readonly<Parameters<typeof originalSymlink>>) => {
            probePath = filePath(args[1]);
            return originalSymlink(...args);
          },
        );
        tracker.method(
          nodeFs.promises,
          "lstat",
          async (...args: Readonly<Parameters<typeof originalLstat>>) => {
            if (probePath.length > 0 && filePath(args[0]) === probePath) {
              throw Object.assign(new Error("forced probe lstat failure"), { code: "EIO" });
            }
            return originalLstat(...args);
          },
        );
      },
      async (fsMod) => {
        const entry = await fsMod.captureEntrySnapshot(linkSource);
        assert(entry !== undefined);
        let caught: unknown;
        try {
          await fsMod.planEntryMove(entry, linkDest);
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof Error);
        assert.match(caught.message, /forced probe lstat failure/);
        assert.match(
          caught.message,
          /Probe identity could not be verified; an unverified probe entry may remain at/,
        );
        assert.ok(caught.message.includes(probePath));
        assert.doesNotMatch(caught.message, /No changes were written/);
      },
    );
    assert.ok((await lstat(probePath)).isSymbolicLink());

    // Regular-file probe captures stats from open("wx") fd; handle.stat failure discloses probe path.
    const regularDir = join(cwd, "regular");
    await mkdir(regularDir);
    const regularSource = join(regularDir, "file.txt");
    const regularDest = join(regularDir, "moved.txt");
    await writeFile(regularSource, "hello\n");
    const originalOpen = nodeFs.promises.open;
    let openedProbePath = "";

    await withRacingFileSystem(
      (tracker) => {
        tracker.method(
          nodeFs.promises,
          "open",
          async (...args: Readonly<Parameters<typeof originalOpen>>) => {
            const handle = await originalOpen(...args);
            const path = filePath(args[0]);
            if (args[1] === "wx" && basename(path).startsWith(".pi-apply-edits-")) {
              openedProbePath = path;
              tracker.method(handle, "stat", async () => {
                throw Object.assign(new Error("forced probe fstat failure"), { code: "EIO" });
              });
            }
            return handle;
          },
        );
      },
      async (fsMod) => {
        const entry = await fsMod.captureEntrySnapshot(regularSource);
        assert(entry !== undefined);
        let caught: unknown;
        try {
          await fsMod.planEntryMove(entry, regularDest);
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof Error);
        assert.match(caught.message, /forced probe fstat failure/);
        assert.match(
          caught.message,
          /Probe identity could not be verified; an unverified probe entry may remain at/,
        );
        assert.ok(caught.message.includes(openedProbePath));
        assert.doesNotMatch(caught.message, /No changes were written/);
      },
    );
    assert.ok((await lstat(openedProbePath)).isFile());
  },
);

nodeTest(
  "move staging cleanup preserves the original failure and the unowned traversal entry",
  async (t) => {
    const cwd = await temporaryDirectory(t);
    const source = join(cwd, "source");
    const traversal = join(cwd, "traverse");
    const target = join(cwd, "target");
    const neighbor = join(traversal, "neighbor");
    await writeFile(source, "original");
    const entry = await captureEntrySnapshot(source);
    assert(entry);
    const destination = await planNewFile(`${traversal}/../target`);
    const primary = new Error("move link refused");
    const original = nodeFs.promises.link;
    await withPrivateFs(
      (tracker) => {
        tracker.method(nodeFs.promises, "link", async (...args: Parameters<typeof original>) => {
          if (args[1] === target) {
            await writeFile(neighbor, "external");
            throw primary;
          }
          return original(...args);
        });
      },
      async ({ entryMove, errors }) => {
        await assert.rejects(
          entryMove.publishMoveDestination(
            { entry, destination },
            { path: source, stats: entry.stats },
          ),
          (error: unknown) => {
            assert(error instanceof errors.PublicationError);
            assert.equal(error.cause, primary);
            assert.match(error.message, /move link refused.*Cleanup was incomplete/s);
            assert.deepEqual(error.modifiedFiles, []);
            assert.deepEqual(error.uncertainFiles, []);
            return true;
          },
        );
      },
    );
    await assert.rejects(lstat(target), /ENOENT/);
    assert.equal(await readFile(source, "utf8"), "original");
    assert.equal(await readFile(neighbor, "utf8"), "external");
  },
);

nodeTest(
  "a move probe fails cleanup if its verified link escapes",
  {
    skip: process.platform === "android" || process.platform === "win32",
  },
  async (t) => {
    const cwd = await temporaryDirectory(t);
    const source = join(cwd, "source");
    const dest = join(cwd, "target");
    const escaped = join(cwd, "escaped");
    const nativeLink = nodeFs.promises.link;
    const nativeLstat = nodeFs.promises.lstat;
    await writeFile(source, "original");
    const entry = await captureEntrySnapshot(source);
    assert(entry);
    let linked: PathLike | undefined;
    let checks = 0;
    await withPrivateFs(
      (tracker) => {
        tracker.method(nodeFs.promises, "link", async (...args: Parameters<typeof nativeLink>) => {
          await nativeLink(...args);
          linked = args[1];
        });
        tracker.method(
          nodeFs.promises,
          "lstat",
          async (...args: Parameters<typeof nativeLstat>) => {
            if (linked !== undefined && args[0] === linked && ++checks === 2) {
              await rename(filePath(linked), escaped);
            }
            return nativeLstat(...args);
          },
        );
      },
      async ({ entryMove }) => {
        await assert.rejects(
          entryMove.planEntryMove(entry, dest),
          /move probe cleanup failed.*location is uncertain/,
        );
      },
    );
    assert.deepEqual(await readdir(cwd), ["escaped", "source"]);
    assert.equal(await readFile(source, "utf8"), "original");
    assert.equal(await readFile(escaped, "utf8"), "");
  },
);

nodeTest(
  "content moves preserve macOS ACLs and extended attributes",
  { skip: process.platform !== "darwin" },
  async () => {
    await fixture(async (directory) => {
      const source = join(directory, "source");
      const target = join(directory, "target");
      await writeFile(source, "old");
      await execText("/usr/bin/xattr", ["-w", "com.pi-apply-edits.test", "kept", source]);
      await execText("/bin/chmod", ["+a", "everyone allow readattr", source]);
      const entry = await captureEntrySnapshot(source);
      assert.ok(entry);
      const plan = await planEntryMove(entry, target);
      const snapshot = await captureSnapshot(source);
      assert.ok(snapshot);
      await publishEntryMove(plan, { snapshot, bytes: Buffer.from("new") });
      assert.equal(
        (await execText("/usr/bin/xattr", ["-p", "com.pi-apply-edits.test", target])).stdout.trim(),
        "kept",
      );
      assert.match((await execText("/bin/ls", ["-le", target])).stdout, /everyone allow readattr/);
      await execText("/bin/chmod", ["-N", target]);
    });
  },
);

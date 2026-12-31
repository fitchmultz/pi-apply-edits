import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import childProcess from "node:child_process";
import nodeFs from "node:fs";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test as nodeTest, type MockTracker } from "node:test";
import { filePath, inCanonicalTemporaryDirectory } from "./editing-support.ts";
import { withRacingEditing } from "./racing.ts";

const copySuffix = {
  replacement: "/replacement",
  "content move": "/move",
  "nested staging": "/publish/moved.txt",
  "nested publication": "/move",
} as const;
type Flow = keyof typeof copySuffix;
type Cancellation = "during cp" | "after cp" | "during native copy";

function watchPrivateCleanup(mock: MockTracker, onCleanup: () => void): void {
  const { unlink, rmdir, rm } = nodeFs.promises;
  const record = (path: unknown): void => {
    if (filePath(path).includes(".pi-apply-edits-")) {
      onCleanup();
    }
  };
  mock.method(nodeFs.promises, "unlink", async (...args: Readonly<Parameters<typeof unlink>>) => {
    record(args[0]);
    await unlink(...args);
  });
  mock.method(nodeFs.promises, "rmdir", async (...args: Readonly<Parameters<typeof rmdir>>) => {
    record(args[0]);
    await rmdir(...args);
  });
  mock.method(nodeFs.promises, "rm", async (...args: Readonly<Parameters<typeof rm>>) => {
    record(args[0]);
    await rm(...args);
  });
}

async function verifyCancelledCopy(flow: Flow, cancellation: Cancellation): Promise<void> {
  await inCanonicalTemporaryDirectory(async (directory) => {
    const source = join(directory, "f.txt");
    const destination = flow === "content move" ? "moved.txt" : "missing/moved.txt";
    const controller = new AbortController();
    const events: string[] = [];
    let copyStarted = false;
    let copyTarget: string | undefined;
    const abort = () => {
      events.push("abort");
      controller.abort();
    };
    await writeFile(source, "old\nunchanged\n");

    await withRacingEditing(
      (mock) => {
        watchPrivateCleanup(mock, () => {
          if (copyStarted) {
            events.push("cleanup");
          }
        });
        if (cancellation === "during native copy") {
          return;
        }
        const { execFile } = childProcess;
        mock.method(
          childProcess,
          "execFile",
          (
            file: string,
            args: readonly string[],
            options: Readonly<{ encoding: "utf8"; signal?: AbortSignal; env?: NodeJS.ProcessEnv }>,
            callback: (...result: readonly unknown[]) => void,
          ) => {
            const target = args.at(-1);
            if (
              copyTarget !== undefined ||
              basename(file) !== "cp" ||
              target?.endsWith(copySuffix[flow]) !== true
            ) {
              return execFile(file, args, options, callback);
            }
            copyStarted = true;
            copyTarget = target;
            // Let a real cp outlive SIGTERM so premature cleanup can run while it is still live.
            const child =
              cancellation === "during cp"
                ? execFile(
                    "sh",
                    ["-c", 'trap "" TERM; printf ready; sleep 0.05; exec "$0" "$@"', file, ...args],
                    options,
                    callback,
                  )
                : execFile(file, args, options, callback);
            if (cancellation === "during cp") {
              child.stdout?.once("data", abort);
            }
            child.once("close", () => {
              events.push("copy completed");
              if (cancellation === "after cp") {
                abort();
              }
            });
            return child;
          },
        );
      },
      async (module) => {
        let nativeCopyId: number | undefined;
        const hook =
          cancellation === "during native copy"
            ? createHook({
                init(id, type) {
                  if (type === "pi-apply-edits:macos-fs" && nativeCopyId === undefined) {
                    copyStarted = true;
                    nativeCopyId = id;
                    queueMicrotask(abort);
                  }
                },
                before(id) {
                  if (id === nativeCopyId) {
                    events.push("copy completed");
                  }
                },
              }).enable()
            : undefined;
        try {
          const result =
            flow === "replacement"
              ? await module.replaceTextInFiles(
                  { files: [{ path: "f.txt", edits: [{ oldText: "old", newText: "new" }] }] },
                  directory,
                  controller.signal,
                )
              : await module.applyPatchToFiles(
                  `*** Begin Patch\n*** Update File: f.txt\n*** Move to: ${destination}\n@@\n-old\n+new\n*** End Patch\n`,
                  directory,
                  false,
                  controller.signal,
                );
          const error = result.details.error ?? "";
          assert.match(error, /aborted/);
          assert.equal(/\nUncertain paths: (.*)\n/u.exec(error)?.[1] ?? "none", "none");
          assert.deepEqual(result.details.modifiedFiles, []);
          assert.deepEqual(
            result.details.files.map(({ path, moveTo, status }) => ({ path, moveTo, status })),
            [
              {
                path: source,
                moveTo: flow === "replacement" ? undefined : join(directory, destination),
                status: "failed",
              },
            ],
          );
        } finally {
          hook?.disable();
        }
      },
    );

    const prefix =
      cancellation === "after cp" ? ["copy completed", "abort"] : ["abort", "copy completed"];
    assert.deepEqual(events.slice(0, prefix.length), prefix, events.join(", "));
    const cleanup = events.slice(prefix.length);
    assert(cleanup.length > 0 && cleanup.every((event) => event === "cleanup"), events.join(", "));
    assert.equal(await readFile(source, "utf8"), "old\nunchanged\n");
    if (flow === "nested publication") {
      // The final parent may already exist, but it must never contain the moved file.
      await assert.rejects(lstat(join(directory, destination)), { code: "ENOENT" });
      assert.deepEqual(
        (await readdir(directory)).filter((name) => name !== "missing"),
        ["f.txt"],
      );
    } else {
      assert.deepEqual(await readdir(directory), ["f.txt"]);
    }
    if (cancellation !== "during native copy") {
      assert(copyTarget !== undefined, "The copy was not observed");
      await assert.rejects(lstat(copyTarget), { code: "ENOENT" });
    }
  });
}

const stagedFlows = ["replacement", "content move", "nested staging"] as const;

nodeTest(
  "Linux and Android remove private copies only after cp exits",
  {
    skip: process.platform !== "linux" && process.platform !== "android",
  },
  async (t) => {
    for (const flow of stagedFlows) {
      for (const cancellation of ["during cp", "after cp"] as const) {
        await t.test(`${flow}: ${cancellation}`, () => verifyCancelledCopy(flow, cancellation));
      }
    }
  },
);

nodeTest(
  "macOS removes private copies only after native completion",
  { skip: process.platform !== "darwin" },
  async (t) => {
    for (const flow of stagedFlows) {
      await t.test(flow, () => verifyCancelledCopy(flow, "during native copy"));
    }
  },
);

nodeTest(
  "Android nested move publication cleans private copies only after cp exits",
  { skip: process.platform !== "android" },
  async (t) => {
    for (const cancellation of ["during cp", "after cp"] as const) {
      await t.test(cancellation, () => verifyCancelledCopy("nested publication", cancellation));
    }
  },
);

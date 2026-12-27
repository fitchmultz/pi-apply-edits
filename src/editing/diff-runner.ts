import { Worker } from "node:worker_threads";
import { computeDiff, OMITTED_DIFF, type BoundedPatch, type DiffInput } from "./diff.ts";
import { countTextLines } from "./text.ts";

/** One synchronous computation per message, so responses arrive in submission order. */
class DiffWorker {
  private readonly worker: Worker;
  private readonly pending: PromiseWithResolvers<BoundedPatch | undefined>[] = [];
  private readonly evict: (worker: DiffWorker) => void;
  private stopped = false;
  private closing: Promise<number> | undefined;

  constructor(evict: (worker: DiffWorker) => void) {
    this.evict = evict;
    const entry = import.meta.url.endsWith(".ts") ? "./diff-worker.ts" : "./diff-worker.js";
    this.worker = new Worker(new URL(entry, import.meta.url), { execArgv: [] });
    this.worker.on("message", (patch: BoundedPatch) => this.pending.shift()?.resolve(patch));
    this.worker.on("messageerror", () => this.fail());
    this.worker.on("error", () => this.stop());
    this.worker.on("exit", () => this.stop());
  }

  private stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.evict(this);
    for (const request of this.pending.splice(0)) {
      request.resolve(undefined);
    }
  }

  private fail(): void {
    if (this.stopped) {
      return;
    }
    this.stop();
    this.closing = this.worker.terminate();
  }

  async run(input: DiffInput): Promise<BoundedPatch> {
    if (this.stopped) {
      return computeDiff(input);
    }
    const request = Promise.withResolvers<BoundedPatch | undefined>();
    this.worker.postMessage(input, []);
    this.pending.push(request);
    return (await request.promise) ?? computeDiff(input);
  }

  async close(): Promise<void> {
    this.closing ??= this.worker.terminate();
    await this.closing;
  }
}

// Share the limit across simultaneous calls. No idle workers survive the last planning window.
const workers: (DiffWorker | undefined)[] = [];
let users = 0;
let next = 0;
let shutdown = Promise.resolve();

async function closeWorkers(): Promise<void> {
  await Promise.all(
    workers.filter((worker) => worker !== undefined).map((worker) => worker.close()),
  );
  workers.length = 0;
  next = 0;
}

export class BatchDiffs {
  private active = false;

  async patch(input: DiffInput, bytes: number): Promise<BoundedPatch> {
    const { oldText, newText } = input;
    if (oldText === newText) {
      return { diff: "", diffTruncated: false, addedLines: 0, deletedLines: 0 };
    }
    if (bytes > 1024 * 1024) {
      return OMITTED_DIFF;
    }
    const lines = countTextLines(oldText) + countTextLines(newText);
    if (lines > 20_000) {
      return OMITTED_DIFF;
    }
    if (lines < 1000 && bytes < 64 * 1024) {
      return computeDiff(input);
    }
    if (!this.active) {
      this.active = true;
      users++;
    }
    try {
      // A new batch can start while the previous pair of workers is still exiting.
      await shutdown;
      const slot = next++ % 2;
      const worker =
        workers[slot] ??
        new DiffWorker((stopped) => {
          if (workers[slot] === stopped) {
            workers[slot] = undefined;
          }
        });
      workers[slot] = worker;
      return await worker.run(input);
    } catch {
      // Hosts that prohibit worker creation still get the same bounded receipt.
      return computeDiff(input);
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (!this.active) {
      return;
    }
    this.active = false;
    if (--users === 0) {
      shutdown = closeWorkers();
      await shutdown;
    }
  }
}

import { Worker } from "node:worker_threads";
import { computeDiff, OMITTED_DIFF, type BoundedPatch, type DiffInput } from "./diff.ts";
import { countTextLines } from "./text.ts";

// Share the limit across simultaneous calls. No idle workers survive the last planning window.
const workers: (DiffWorker | undefined)[] = [];
const retiring = new Set<Promise<void>>();
const retiringSlots: (Promise<void> | undefined)[] = [];
let users = 0;
let next = 0;
let shutdown = Promise.resolve();

function trackRetiring(closing: Promise<void>): Promise<void> {
  const tracked = closing.finally(() => {
    retiring.delete(tracked);
  });
  retiring.add(tracked);
  return tracked;
}

/** One synchronous computation per message, so responses arrive in submission order. */
class DiffWorker {
  private readonly worker: Worker;
  private readonly pending: PromiseWithResolvers<BoundedPatch | undefined>[] = [];
  private readonly evict: (worker: DiffWorker, closing: Promise<void> | undefined) => void;
  private stopped = false;
  private closing: Promise<void> | undefined;

  constructor(evict: (worker: DiffWorker, closing: Promise<void> | undefined) => void) {
    this.evict = evict;
    const entry = import.meta.url.endsWith(".ts") ? "./diff-worker.ts" : "./diff-worker.js";
    this.worker = new Worker(new URL(entry, import.meta.url), { execArgv: [] });
    this.worker.on("message", (patch: BoundedPatch) => this.pending.shift()?.resolve(patch));
    this.worker.on("messageerror", () => this.fail());
    this.worker.on("error", () => this.fail());
    this.worker.on("exit", () => this.stop());
  }

  private stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.evict(this, this.closing);
    for (const request of this.pending.splice(0)) {
      request.resolve(undefined);
    }
  }

  private fail(): void {
    if (this.stopped) {
      return;
    }
    this.closing = this.terminate();
    this.stop();
  }

  private terminate(): Promise<void> {
    this.closing ??= trackRetiring(
      this.worker.terminate().then(
        () => undefined,
        () => undefined,
      ),
    );
    return this.closing;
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
    await this.terminate();
  }
}

async function drainRetiring(): Promise<void> {
  while (retiring.size > 0) {
    await Promise.all(retiring);
  }
}

function createSlotWorker(slot: number): DiffWorker {
  const created = new DiffWorker((stopped, closing) => {
    if (workers[slot] !== stopped) {
      return;
    }
    workers[slot] = undefined;
    if (closing !== undefined) {
      retiringSlots[slot] = closing;
    }
  });
  workers[slot] = created;
  return created;
}

async function acquireSlotWorker(
  slot: number,
  active: () => boolean,
): Promise<DiffWorker | undefined> {
  while (active()) {
    const worker = workers[slot];
    if (worker !== undefined) {
      return worker;
    }
    const retiringSlot = retiringSlots[slot];
    if (retiringSlot !== undefined) {
      await retiringSlot;
      if (retiringSlots[slot] === retiringSlot) {
        retiringSlots[slot] = undefined;
      }
      continue;
    }
    return createSlotWorker(slot);
  }
  return undefined;
}

function closeWorkers(): Promise<void> {
  const toClose = workers.splice(0);
  next = 0;
  const prev = shutdown;
  const closing = Promise.all(
    toClose.filter((worker) => worker !== undefined).map((worker) => worker.close()),
  );
  shutdown = prev.then(() => closing).then(drainRetiring);
  return shutdown;
}

export class BatchDiffs {
  private active = false;
  private activation = 0;

  private activate(): void {
    if (!this.active) {
      this.active = true;
      users++;
    }
  }

  private async runInSlot(
    input: DiffInput,
    slot: number,
    activation: number,
  ): Promise<BoundedPatch> {
    const worker = await acquireSlotWorker(
      slot,
      () => this.active && this.activation === activation,
    );
    if (worker === undefined || !this.active || this.activation !== activation) {
      return computeDiff(input);
    }
    return worker.run(input);
  }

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
    this.activate();
    const activation = this.activation;
    try {
      // A new batch can start while the previous pair of workers is still exiting.
      await shutdown;
      if (!this.active || this.activation !== activation) {
        return computeDiff(input);
      }
      const slot = next++ % 2;
      return await this.runInSlot(input, slot, activation);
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
    this.activation++;
    if (--users === 0) {
      await closeWorkers();
    }
  }
}

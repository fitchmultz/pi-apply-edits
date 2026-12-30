import { Worker } from "node:worker_threads";
import { computeDiff, precheckDiff, type BoundedPatch, type DiffInput } from "./diff.ts";

// Share the limit across simultaneous calls. No idle workers survive the last planning window.
const workers: (DiffWorker | undefined)[] = [];
const retiringSlots: ({ readonly closing: Promise<void>; reserved: boolean } | undefined)[] = [];
let users = 0;
let next = 0;
let shutdown = Promise.resolve();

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
    this.closing ??= this.worker.terminate().then(
      () => undefined,
      () => undefined,
    );
    return this.closing;
  }

  pendingCount(): number {
    return this.pending.length;
  }

  async run(input: DiffInput): Promise<BoundedPatch | undefined> {
    if (this.stopped) {
      return undefined;
    }
    const request = Promise.withResolvers<BoundedPatch | undefined>();
    this.worker.postMessage(input, []);
    this.pending.push(request);
    return request.promise;
  }

  async close(): Promise<void> {
    await this.terminate();
  }
}

function createSlotWorker(slot: number): DiffWorker {
  const created = new DiffWorker((stopped, closing) => {
    if (workers[slot] !== stopped) {
      return;
    }
    workers[slot] = undefined;
    if (closing !== undefined) {
      retiringSlots[slot] = { closing, reserved: false };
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
      retiringSlot.reserved = true;
      await retiringSlot.closing;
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
  const toDrain = retiringSlots.splice(0);
  next = 0;
  const prev = shutdown;
  const closing = Promise.all([
    ...toDrain.flatMap((pending) => (pending === undefined ? [] : [pending.closing])),
    ...toClose.filter((worker) => worker !== undefined).map((worker) => worker.close()),
  ]);
  shutdown = Promise.all([prev, closing]).then(() => undefined);
  return shutdown;
}

function chooseSlot(): number {
  const firstReserved = retiringSlots[0]?.reserved === true;
  const secondReserved = retiringSlots[1]?.reserved === true;
  if (firstReserved !== secondReserved) {
    return firstReserved ? 1 : 0;
  }
  const firstPending = workers[0]?.pendingCount() ?? 0;
  const secondPending = workers[1]?.pendingCount() ?? 0;
  if (firstPending !== secondPending) {
    return firstPending < secondPending ? 0 : 1;
  }
  return next++ % 2;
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
  ): Promise<BoundedPatch | undefined> {
    const worker =
      workers[slot] ??
      (await acquireSlotWorker(slot, () => this.active && this.activation === activation));
    if (worker === undefined || !this.active || this.activation !== activation) {
      return undefined;
    }
    return worker.run(input);
  }

  async patch(input: DiffInput, bytes: number): Promise<BoundedPatch> {
    const precheck = precheckDiff(input, bytes);
    if (typeof precheck !== "number") {
      return precheck;
    }
    if (precheck < 1000) {
      return computeDiff(input);
    }
    this.activate();
    const activation = this.activation;
    // A new batch can start while the previous pair of workers is still exiting.
    await shutdown;
    let patch: BoundedPatch | undefined;
    try {
      if (this.active && this.activation === activation) {
        patch = await this.runInSlot(input, chooseSlot(), activation);
      }
    } catch {
      // Hosts that prohibit worker creation still get the same bounded receipt.
    }
    return patch ?? computeDiff(input);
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

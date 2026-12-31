import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import * as pi from "@earendil-works/pi-coding-agent";
import {
  registerMutation,
  setDefaultMutationQueueAdapter,
  type MutationQueueAdapter,
} from "../src/editing/queue.ts";

export function useQueueAdapter(t: TestContext, adapter: MutationQueueAdapter = pi): void {
  setDefaultMutationQueueAdapter(adapter);
  t.after(() => setDefaultMutationQueueAdapter(undefined));
}

export async function awaitRegistrationTurn(): Promise<void> {
  await registerMutation(() => Promise.resolve({ operation: Promise.resolve() }));
}

export function assertStatuses(
  files: readonly { readonly status: string }[],
  expected: readonly string[],
  summary?: string,
): void {
  assert.deepEqual(
    files.map((file) => file.status),
    expected,
    summary,
  );
}

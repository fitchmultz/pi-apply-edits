import { parentPort } from "node:worker_threads";
import { computeDiff, type DiffInput } from "./diff.ts";

const port = parentPort;
port?.on("message", (input: DiffInput) => {
  port.postMessage(computeDiff(input));
});

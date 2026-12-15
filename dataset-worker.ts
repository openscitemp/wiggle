/// <reference lib="webworker" />

import { directDriver } from "./dataset-driver.ts";
import type { DecodeMessage, DecodeResult } from "./dataset-protocol.ts";

const worker = self as unknown as DedicatedWorkerGlobalScope;
const pending = new Map<number, AbortController>();

worker.addEventListener("message", ({ data }: MessageEvent<DecodeMessage>) => {
  if (data.kind === "cancel") {
    pending.get(data.id)?.abort();
    return;
  }
  const controller = new AbortController();
  pending.set(data.id, controller);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]);
  void directDriver.read(data.resource, data.selection, signal).then(payload => {
    signal.throwIfAborted();
    const transfer = payload.kind === "grid" ? [payload.values.buffer, payload.mask.buffer] as ArrayBuffer[] : [];
    worker.postMessage({ kind: "data", id: data.id, payload } satisfies DecodeResult, transfer);
  }).catch((error: unknown) => {
    worker.postMessage({ kind: "error", id: data.id, message: String(error) } satisfies DecodeResult);
  }).finally(() => { pending.delete(data.id); });
});

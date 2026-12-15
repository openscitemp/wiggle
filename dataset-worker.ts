/// <reference lib="webworker" />

import { listAsset, previewAsset } from "./assets.ts";
import { retry } from "./retry.ts";
import { directDriver } from "./dataset-driver.ts";
import type { DataOperation, DecodeMessage, DecodeResult, WorkerData } from "./dataset-protocol.ts";

const worker = self as unknown as DedicatedWorkerGlobalScope;
const pending = new Map<number, AbortController>();

async function execute(request: DataOperation, signal: AbortSignal): Promise<WorkerData> {
  if (request.kind === "browse") return { kind: "directory", assets: await listAsset(request.asset, signal) };
  if (request.kind !== "read") return previewAsset(request.asset, signal);
  return retry(() => directDriver.read(request.resource, request.selection, signal), signal);
}

worker.addEventListener("message", ({ data }: MessageEvent<DecodeMessage>) => {
  if (data.kind === "cancel") {
    pending.get(data.id)?.abort();
    return;
  }
  const controller = new AbortController();
  pending.set(data.id, controller);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]);
  void execute(data, signal).then(payload => {
    signal.throwIfAborted();
    const transfer = payload.kind === "grid" ? [payload.values.buffer, payload.mask.buffer] as ArrayBuffer[]
      : payload.kind === "preview" ? [payload.bytes.buffer] : [];
    worker.postMessage({ kind: "data", id: data.id, payload } satisfies DecodeResult, transfer);
  }).catch((error: unknown) => {
    worker.postMessage({ kind: "error", id: data.id, message: String(error) } satisfies DecodeResult);
  }).finally(() => { pending.delete(data.id); });
});

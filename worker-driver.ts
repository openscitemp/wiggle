import type { DatasetDriver, Payload } from "./data.ts";
import { supportsResource, type DecodeMessage, type DecodeResult } from "./dataset-protocol.ts";

interface Job {
  readonly resolve: (payload: Payload) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
}

export function createWorkerDriver(): DatasetDriver & { close(): void } {
  const worker = new Worker(new URL("./dataset-worker.ts", import.meta.url), { type: "module" });
  const pending = new Map<number, Job>();
  let next = 0;
  let closed = false;
  function close(error: unknown): void {
    if (closed) return;
    closed = true;
    worker.terminate();
    for (const job of pending.values()) {
      job.cleanup();
      job.reject(error);
    }
    pending.clear();
  }
  worker.addEventListener("error", event => close(new Error(event.message || "Dataset worker failed.")));
  worker.addEventListener("messageerror", () => close(new Error("Invalid dataset worker response.")));
  worker.addEventListener("message", ({ data }: MessageEvent<DecodeResult>) => {
    const job = pending.get(data.id);
    if (!job) return;
    pending.delete(data.id);
    job.cleanup();
    if (data.kind === "data") job.resolve(data.payload);
    else job.reject(new Error(data.message));
  });
  return {
    supports: supportsResource,
    async read(resource, selection, signal) {
      signal.throwIfAborted();
      if (closed) throw new Error("Dataset worker is closed.");
      if (pending.size >= 8) throw new Error("Dataset worker is at capacity.");
      const id = next++;
      return new Promise<Payload>((resolve, reject) => {
        const cancel = () => {
          worker.postMessage({ kind: "cancel", id } satisfies DecodeMessage);
          reject(signal.reason);
        };
        const cleanup = () => signal.removeEventListener("abort", cancel);
        pending.set(id, { resolve, reject, cleanup });
        signal.addEventListener("abort", cancel, { once: true });
        try {
          worker.postMessage({ kind: "read", id, resource, selection } satisfies DecodeMessage);
        } catch (error) {
          cleanup();
          pending.delete(id);
          reject(error);
        }
      });
    },
    close: () => close(new DOMException("Dataset worker closed.", "AbortError")),
  };
}

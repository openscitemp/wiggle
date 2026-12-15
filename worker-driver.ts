import type { Asset, Preview } from "./assets.ts";
import type { DatasetDriver, Payload } from "./data.ts";
import { supportsResource, type DataOperation, type DecodeMessage, type DecodeResult, type WorkerData } from "./dataset-protocol.ts";

interface Job {
  readonly resolve: (payload: WorkerData) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
}
export interface WorkerDriver extends DatasetDriver {
  preview(asset: Asset, signal: AbortSignal): Promise<Preview>;
  browse(asset: Asset, signal: AbortSignal): Promise<readonly Asset[]>;
  close(): void;
}

export function createWorkerDriver(): WorkerDriver {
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
  function request(data: DataOperation, signal: AbortSignal): Promise<WorkerData> {
    signal.throwIfAborted();
    if (closed) throw new Error("Dataset worker is closed.");
    if (pending.size >= 8) throw new Error("Dataset worker is at capacity.");
    const id = next++;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        worker.postMessage({ kind: "cancel", id } satisfies DecodeMessage);
        reject(signal.reason);
      };
      const cleanup = () => signal.removeEventListener("abort", cancel);
      pending.set(id, { resolve, reject, cleanup });
      signal.addEventListener("abort", cancel, { once: true });
      try { worker.postMessage({ ...data, id } satisfies DecodeMessage); }
      catch (error) {
        cleanup();
        pending.delete(id);
        reject(error);
      }
    });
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
    async read(resource, selection, signal): Promise<Payload> {
      const result = await request({ kind: "read", resource, selection }, signal);
      if (result.kind === "preview" || result.kind === "directory") throw new Error("Unexpected dataset worker response.");
      return result;
    },
    async preview(asset, signal) {
      const result = await request({ kind: "preview", asset }, signal);
      if (result.kind !== "preview") throw new Error("Unexpected preview response.");
      return result;
    },
    async browse(asset, signal) {
      const result = await request({ kind: "browse", asset }, signal);
      if (result.kind !== "directory") throw new Error("Unexpected directory response.");
      return result.assets;
    },
    close: () => close(new DOMException("Dataset worker closed.", "AbortError")),
  };
}

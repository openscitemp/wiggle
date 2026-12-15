import { createStore } from "zustand/vanilla";
import type { LoadingEvent, LoadingStatus } from "./loading-state.ts";

export const loadingStore = createStore<LoadingStatus>()(() => ({ visible: false }));
let worker: Worker | undefined;
let nextId = 0;

function send(event: LoadingEvent): void {
  if (!worker) {
    worker = new Worker(new URL("./loading-worker.ts", import.meta.url), { type: "module" });
    worker.addEventListener("message", ({ data }: MessageEvent<LoadingStatus>) => loadingStore.setState(data, true));
  }
  worker.postMessage(event);
}

export function beginDisplayWork() {
  const id = ++nextId;
  send({ id, type: "begin" });
  return {
    report(percentage: number): void {
      send({ id, type: "progress", percentage });
    },
    coverage(ready: number, total: number): void {
      send({ id, type: "coverage", ready, total });
    },
    finish(this: void): void {
      send({ id, type: "finish" });
    },
  };
}

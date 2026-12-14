import { createStore } from "zustand/vanilla";
import type { ProgressReporter } from "../data/protocols.ts";

export const loadingStore = createStore(() => ({ percentage: 0, visible: false }));
const pending = new Map<symbol, number>();
let hideTimer: ReturnType<typeof setTimeout> | undefined;

function render(): void {
  const percentage = pending.size === 0 ? 100
    : Math.round(Array.from(pending.values()).reduce((sum, value) => sum + value, 0) / pending.size);
  if (percentage !== loadingStore.getState().percentage || !loadingStore.getState().visible) {
    loadingStore.setState({ percentage, visible: true });
  }
}

export async function duringLoad<Result>(work: (progress: ProgressReporter) => Promise<Result>): Promise<Result> {
  const key = Symbol("load");
  clearTimeout(hideTimer);
  pending.set(key, 0);
  render();
  const report: ProgressReporter = percentage => {
    if (!pending.has(key) || !Number.isFinite(percentage)) return;
    pending.set(key, Math.max(0, Math.min(100, percentage)));
    render();
  };
  try {
    return await work(report);
  } finally {
    pending.delete(key);
    render();
    if (pending.size === 0) hideTimer = setTimeout(() => loadingStore.setState({ visible: false }), 100);
  }
}

/** Limits active data work; cancelling a queued request never starts its I/O. */
export class TaskPool {
  private active = 0;
  private readonly queue: (() => void)[] = [];

  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("A task pool needs a positive concurrency limit.");
  }

  run<Value>(work: () => Promise<Value>, signal?: AbortSignal): Promise<Value> {
    return new Promise((resolve, reject) => {
      const abort = (): void => {
        const index = this.queue.indexOf(start);
        if (index >= 0) this.queue.splice(index, 1);
        reject(signal?.reason instanceof Error ? signal.reason : new DOMException("Data request cancelled.", "AbortError"));
      };
      const start = (): void => {
        signal?.removeEventListener("abort", abort);
        this.active++;
        void Promise.resolve().then(() => { signal?.throwIfAborted(); return work(); })
          .then(resolve, reject).finally(() => { this.active--; this.pump(); });
      };
      if (signal?.aborted) { reject(signal.reason instanceof Error ? signal.reason : new DOMException("Data request cancelled.", "AbortError")); return; }
      signal?.addEventListener("abort", abort, { once: true });
      this.queue.push(start);
      this.pump();
    });
  }

  private pump(): void {
    while (this.active < this.limit && this.queue.length) this.queue.shift()!();
  }
}

export async function abortable<Value>(pending: Promise<Value>, signal?: AbortSignal): Promise<Value> {
  signal?.throwIfAborted();
  if (!signal) return pending;
  let abort: () => void = () => undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason instanceof Error ? signal.reason : new DOMException("Data request cancelled.", "AbortError"));
      signal.addEventListener("abort", abort, { once: true });
    })]);
  } finally { signal.removeEventListener("abort", abort); }
}

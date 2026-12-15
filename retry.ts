export class HttpError extends Error {
  readonly status: number;
  readonly retryAfter?: string;

  constructor(response: Response) {
    super("HTTP " + response.status);
    this.status = response.status;
    this.retryAfter = response.headers.get("retry-after") ?? undefined;
  }
}

export function isTransient(error: unknown): boolean {
  if (error instanceof HttpError) return [408, 425, 429, 500, 502, 503, 504].includes(error.status);
  return error instanceof Error && (error.name === "TimeoutError" || error instanceof TypeError
    && /fetch|network|connection/i.test(error.message));
}

export function waitForRetry(signal: AbortSignal, milliseconds: number): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function retry<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (const delay of [0, 1000, 3000]) {
    if (delay) await waitForRetry(signal, delay);
    signal.throwIfAborted();
    try { return await operation(); }
    catch (error) {
      signal.throwIfAborted();
      if (delay === 3000 || !isTransient(error)) throw error;
      if (error instanceof HttpError && error.retryAfter) {
        const seconds = Number(error.retryAfter);
        const wait = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(error.retryAfter) - Date.now();
        if (wait > 15_000) throw error;
        if (wait > 0) await waitForRetry(signal, wait);
      }
    }
  }
  throw new Error("Retry loop did not run.");
}

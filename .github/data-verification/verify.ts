import { setTimeout } from "node:timers/promises";
import { probeKey, type Check } from "./catalog.ts";
import type { Failure, Probe, Prober } from "./probe.ts";

const concurrency = 12;
type Browser = { probe: Prober; close: () => Promise<void> };

async function visit<T, R>(items: readonly T[], operation: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array(items.length);
  let cursor = 0;
  let failed = false;
  let error: unknown;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!failed && cursor < items.length) {
      const index = cursor++;
      try {
        results[index] = await operation(items[index]);
      } catch (cause) {
        if (!failed) error = cause;
        failed = true;
      }
    }
  }));
  if (failed) throw error;
  return results;
}

async function retry(probe: Prober, check: Probe, delays: readonly number[]): Promise<Failure | undefined> {
  let failure = await probe(check);
  for (const delay of delays) {
    if (!failure?.retryable) break;
    await setTimeout(delay);
    failure = await probe(check);
  }
  return failure;
}

export async function verify(
  checks: readonly Check[], curl: Prober, openBrowser: () => Promise<Browser>, retryDelays = [1_250, 4_000],
) {
  const started = performance.now();
  const curlResults = await visit(checks, async check => ({ check, failure: await retry(curl, check, retryDelays) }));
  const curlSeconds = (performance.now() - started) / 1000;
  const successes = new Set<string>();
  const fallback = curlResults.flatMap(({ check, failure }) => {
    if (failure) return [{ check, curlError: failure.reason }];
    successes.add(probeKey(check));
    return [];
  });
  const curlVerified = successes.size;

  let failures: { url: string; kind: Probe["kind"]; datasets: string[]; curlError: string; chromiumError: string }[] = [];
  if (fallback.length) {
    const browser = await openBrowser();
    try {
      const results = await visit(fallback, async ({ check, curlError }) => {
        const failure = await retry(browser.probe, check, retryDelays);
        if (!failure) {
          successes.add(probeKey(check));
          return [];
        }
        return [{ url: check.url, kind: check.kind, datasets: [...check.datasets], curlError, chromiumError: failure.reason }];
      });
      failures = results.flat();
    } finally {
      await browser.close();
    }
  }
  return {
    successes, failures, curlVerified, curlSeconds,
    chromiumAttempted: fallback.length,
    chromiumVerified: successes.size - curlVerified,
    totalSeconds: (performance.now() - started) / 1000,
  };
}

import { availableParallelism } from "node:os";
import { setTimeout } from "node:timers/promises";
import { probeKey, type Check } from "./catalog.ts";
import { limits, timeoutMs, type Failure, type PrefixReport, type Probe, type Prober } from "./probe.ts";

const concurrency = Math.min(12, availableParallelism() * 4);
const progressIntervalMs = 15_000;
type Browser = { probe: Prober; close: () => Promise<void> };
type Progress = (message: string) => void;
type Options = { retryDelays?: readonly number[]; requestTimeoutMs?: number; progress?: Progress };
type Attempts = { attempts: number; retries: number; timeouts: number };
type Rejection = { url: string; kind: Probe["kind"]; datasets: string[]; curlError: string; chromiumError?: string };

async function visit<T, R>(
  stage: string, items: readonly T[], operation: (item: T) => Promise<R>, progress?: Progress,
): Promise<R[]> {
  const results: R[] = Array(items.length);
  const started = performance.now();
  let cursor = 0;
  let completed = 0;
  let failed = false;
  let error: unknown;
  const heartbeat = progress && setInterval(() => {
    const seconds = ((performance.now() - started) / 1000).toFixed(0);
    progress(`${stage} checked ${completed}/${items.length} endpoints in ${seconds} s (${cursor - completed} in flight).`);
  }, progressIntervalMs);
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (!failed && cursor < items.length) {
        const index = cursor++;
        try {
          results[index] = await operation(items[index]);
          completed++;
        } catch (cause) {
          if (!failed) error = cause;
          failed = true;
        }
      }
    }));
  } finally {
    clearInterval(heartbeat);
  }
  if (failed) throw error;
  return results;
}

async function retry(
  stage: string, probe: Prober, check: Probe, counts: Attempts, options: Required<Omit<Options, "progress">> & Pick<Options, "progress">,
  reportPrefix?: (report: PrefixReport) => void,
): Promise<Failure | undefined> {
  const { progress, requestTimeoutMs, retryDelays } = options;
  for (let index = 0; ; index++) {
    const attempt = index + 1;
    const started = performance.now();
    counts.attempts++;
    let failure: Failure | undefined;
    try {
      failure = await probe(check, requestTimeoutMs, reportPrefix);
    } catch (cause) {
      throw new Error(`${stage} probe failed unexpectedly for ${check.kind} ${check.url} on attempt ${attempt}`, { cause });
    }
    if (failure?.timedOut) counts.timeouts++;
    const durationMs = Math.round(performance.now() - started);
    const { url, kind } = check;
    if (failure?.retryable && index < retryDelays.length) {
      const delayMs = retryDelays[index];
      counts.retries++;
      progress?.(`${stage} retry ${JSON.stringify({ url, kind, attempt, durationMs, delayMs, reason: failure.reason })}`);
      await setTimeout(delayMs);
      continue;
    }
    if (failure?.timedOut || index > 0) {
      progress?.(`${stage} ${failure ? "attempt failed" : "recovered"} ${JSON.stringify({ url, kind, attempt, durationMs, reason: failure?.reason })}`);
    }
    return failure;
  }
}

export async function verify(
  checks: readonly Check[], curl: Prober, openBrowser: () => Promise<Browser>,
  { retryDelays = [1_250, 4_000], requestTimeoutMs = timeoutMs, progress }: Options = {},
) {
  const options = { retryDelays, requestTimeoutMs, progress };
  const started = performance.now();
  const curlAttempts: Attempts = { attempts: 0, retries: 0, timeouts: 0 };
  const prefixes = { candidates: checks.filter(check => limits[check.kind] > 0).length, attempted: 0, passed: 0, bytesConsumed: 0, bytesAccepted: 0 };
  progress?.(`curl checking ${checks.length} endpoints with up to ${concurrency} concurrent probes, ${requestTimeoutMs} ms per request, and ${retryDelays.length} retries per endpoint.`);
  const curlResults = await visit("curl", checks, async check => ({
    check, failure: await retry("curl", curl, check, curlAttempts, options, report => {
      prefixes.attempted++;
      prefixes.bytesConsumed += report.bytesConsumed;
      if (!report.reason) {
        prefixes.passed++;
        prefixes.bytesAccepted += report.bytesConsumed;
      }
      progress?.(`curl prefix ${JSON.stringify({ url: check.url, kind: check.kind, ...report })}`);
    }),
  }), progress);
  const curlSeconds = (performance.now() - started) / 1000;
  const successes = new Set<string>();
  const failures: Rejection[] = [];
  const fallback = curlResults.flatMap(({ check, failure }) => {
    if (!failure) successes.add(probeKey(check));
    else if (!limits[check.kind]) return [{ check, curlError: failure.reason }];
    else {
      const diagnostic = { url: check.url, kind: check.kind, datasets: [...check.datasets], curlError: failure.reason };
      failures.push(diagnostic);
      progress?.(`Endpoint rejected ${JSON.stringify(diagnostic)}`);
    }
    return [];
  });
  const curlVerified = successes.size;
  progress?.(`curl verified ${curlVerified}/${checks.length} endpoints in ${curlSeconds.toFixed(1)} s (${curlAttempts.attempts} HEAD attempts, ${curlAttempts.retries} retries, ${curlAttempts.timeouts} request timeouts).`);
  progress?.(`curl prefixes ${JSON.stringify({ ...prefixes, skipped: prefixes.candidates - prefixes.attempted })}`);

  if (fallback.length) {
    const chromiumStarted = performance.now();
    const chromiumAttempts: Attempts = { attempts: 0, retries: 0, timeouts: 0 };
    progress?.(`Chromium checking ${fallback.length} endpoints that failed curl.`);
    const browser = await openBrowser();
    progress?.(`Chromium ready in ${((performance.now() - chromiumStarted) / 1000).toFixed(1)} s.`);
    try {
      const results = await visit("Chromium", fallback, async ({ check, curlError }) => {
        const failure = await retry("Chromium", browser.probe, check, chromiumAttempts, options);
        if (!failure) {
          successes.add(probeKey(check));
          return [];
        }
        const diagnostic = { url: check.url, kind: check.kind, datasets: [...check.datasets], curlError, chromiumError: failure.reason };
        progress?.(`Endpoint rejected ${JSON.stringify(diagnostic)}`);
        return [diagnostic];
      }, progress);
      failures.push(...results.flat());
    } finally {
      await browser.close();
    }
    const chromiumSeconds = (performance.now() - chromiumStarted) / 1000;
    progress?.(`Chromium verified ${successes.size - curlVerified}/${fallback.length} fallback endpoints in ${chromiumSeconds.toFixed(1)} s (${chromiumAttempts.attempts} HEAD attempts, ${chromiumAttempts.retries} retries, ${chromiumAttempts.timeouts} request timeouts).`);
  }
  return {
    successes, failures, curlVerified,
    chromiumAttempted: fallback.length,
    chromiumVerified: successes.size - curlVerified,
    totalSeconds: (performance.now() - started) / 1000,
  };
}

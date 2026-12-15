import { availableParallelism } from "node:os";
import { probeKey, type Check } from "./catalog.ts";
import { limits, timeoutMs, type Failure, type PrefixReport, type Prober, type SendRequest } from "./probe.ts";
import { HostBudgetError, RequestScheduler } from "./scheduler.ts";

const concurrency = Math.min(12, availableParallelism() * 4);
const progressIntervalMs = 15_000;
const workflowBudgetMs = 20 * 60 * 1000;
type Browser = { probe: Prober; close: () => Promise<void> };
type Progress = (message: string) => void;
type Options = { retryDelays?: readonly number[]; requestTimeoutMs?: number; progress?: Progress };
type Attempts = { attempts: number; retries: number; timeouts: number };
type Rejection = { url: string; kind: Check["kind"]; datasets: string[]; curlError: string; chromiumError?: string };

export async function verify(
  checks: readonly Check[], curl: Prober, openBrowser: () => Promise<Browser>,
  { retryDelays = [1_250, 4_000], requestTimeoutMs = timeoutMs, progress }: Options = {},
) {
  const started = performance.now();
  const scheduler = new RequestScheduler(concurrency);
  const successes = new Set<string>();
  const curlAttempts: Attempts = { attempts: 0, retries: 0, timeouts: 0 };
  const chromiumAttempts: Attempts = { attempts: 0, retries: 0, timeouts: 0 };
  const prefixes = { candidates: checks.filter(check => limits[check.kind] > 0).length, attempted: 0, passed: 0, bytesConsumed: 0, bytesAccepted: 0 };
  let curlCompleted = 0;
  let curlVerified = 0;
  let chromiumStarted = 0;
  let chromiumCompletedAt = 0;
  let chromiumAttempted = 0;
  let chromiumCompleted = 0;
  let chromiumVerified = 0;
  let browser: Promise<Browser> | undefined;

  async function retry(stage: "curl" | "Chromium", probe: Prober, check: Check, counts: Attempts, reportPrefix?: (report: PrefixReport) => void): Promise<Failure | undefined> {
    const { hostname, search } = new URL(check.url);
    // Give query routes more time to complete retries while other probes are active.
    const firstAttemptPriority = search ? 2 : 3;
    let readyAt = performance.now();
    for (let index = 0; ; index++) {
      const attempt = index + 1;
      let attemptStarted = 0;
      let budgetError: HostBudgetError | undefined;
      const priority = stage === "Chromium" ? 0 : index === 0 ? firstAttemptPriority : 1;
      const send: SendRequest = (operation, failureOf) => scheduler.run(hostname, readyAt, priority, async () => {
        if (!attemptStarted) {
          attemptStarted = performance.now();
          counts.attempts++;
        }
        try {
          const result = await operation();
          const failure = failureOf(result);
          const minimumDelay = failure?.status === 429 ? retryDelays[index] ?? retryDelays.at(-1) ?? 0 : 0;
          const cooldownMs = Math.max(minimumDelay, failure?.retryAfterMs ?? 0);
          if (cooldownMs > 0) {
            const until = performance.now() + cooldownMs;
            if (until > started + workflowBudgetMs) {
              budgetError = new HostBudgetError(`${failure?.reason} requires a ${cooldownMs} ms cooldown for ${hostname}, exceeding the 20-minute workflow budget`);
              if (!scheduler.hostError(hostname)) progress?.(budgetError.message);
              scheduler.closeHost(hostname, budgetError);
            } else {
              scheduler.deferHost(hostname, until);
            }
          }
          return result;
        } catch (cause) {
          throw new Error(`${stage} probe failed unexpectedly for ${check.kind} ${check.url} on attempt ${attempt}`, { cause });
        }
      });

      let failure: Failure | undefined;
      try {
        failure = await probe(check, requestTimeoutMs, send, reportPrefix);
      } catch (cause) {
        if (cause instanceof HostBudgetError) return { reason: cause.message };
        throw cause;
      }
      if (budgetError) return { reason: budgetError.message };
      if (failure?.timedOut) counts.timeouts++;
      const durationMs = Math.round(performance.now() - attemptStarted);
      const { url, kind } = check;
      if (failure?.retryable && index < retryDelays.length) {
        const delayMs = Math.max(retryDelays[index], failure.retryAfterMs ?? 0);
        counts.retries++;
        progress?.(`${stage} retry ${JSON.stringify({ url, kind, attempt, durationMs, delayMs, reason: failure.reason })}`);
        readyAt = performance.now() + delayMs;
        continue;
      }
      if (failure?.timedOut || index > 0) {
        progress?.(`${stage} ${failure ? "attempt failed" : "recovered"} ${JSON.stringify({ url, kind, attempt, durationMs, reason: failure?.reason })}`);
      }
      return failure;
    }
  }

  async function verifyEndpoint(check: Check): Promise<Rejection | undefined> {
    const curlFailure = await retry("curl", curl, check, curlAttempts, report => {
      prefixes.attempted++;
      prefixes.bytesConsumed += report.bytesConsumed;
      if (!report.reason) {
        prefixes.passed++;
        prefixes.bytesAccepted += report.bytesConsumed;
      }
      progress?.(`curl prefix ${JSON.stringify({ url: check.url, kind: check.kind, ...report })}`);
    });
    if (!curlFailure) {
      curlVerified++;
      successes.add(probeKey(check));
    }
    if (++curlCompleted === checks.length) {
      const seconds = (performance.now() - started) / 1000;
      progress?.(`curl verified ${curlVerified}/${checks.length} endpoints in ${seconds.toFixed(1)} s (${curlAttempts.attempts} HEAD attempts, ${curlAttempts.retries} retries, ${curlAttempts.timeouts} request timeouts).`);
      progress?.(`curl prefixes ${JSON.stringify({ ...prefixes, skipped: prefixes.candidates - prefixes.attempted })}`);
    }
    if (!curlFailure) return;

    const diagnostic: Rejection = { url: check.url, kind: check.kind, datasets: [...check.datasets], curlError: curlFailure.reason };
    if (!limits[check.kind] && !scheduler.hostError(new URL(check.url).hostname)) {
      chromiumAttempted++;
      if (!browser) {
        chromiumStarted = performance.now();
        progress?.("Chromium checking eligible endpoints as curl failures arrive.");
        browser = openBrowser().then(value => {
          progress?.(`Chromium ready in ${((performance.now() - chromiumStarted) / 1000).toFixed(1)} s.`);
          return value;
        });
      }
      const { probe } = await browser;
      const failure = await retry("Chromium", probe, check, chromiumAttempts);
      chromiumCompleted++;
      chromiumCompletedAt = performance.now();
      if (!failure) {
        chromiumVerified++;
        successes.add(probeKey(check));
        return;
      }
      diagnostic.chromiumError = failure.reason;
    }
    progress?.(`Endpoint rejected ${JSON.stringify(diagnostic)}`);
    return diagnostic;
  }

  progress?.(`curl checking ${checks.length} endpoints with up to ${concurrency} concurrent requests shared with Chromium, four per hostname, ${requestTimeoutMs} ms per request, and ${retryDelays.length} retries per endpoint.`);
  const heartbeat = progress && setInterval(() => {
    const seconds = ((performance.now() - started) / 1000).toFixed(0);
    progress(`curl checked ${curlCompleted}/${checks.length} endpoints in ${seconds} s (${scheduler.active} shared requests in flight; Chromium checked ${chromiumCompleted}/${chromiumAttempted} fallbacks).`);
  }, progressIntervalMs);
  const completed = await Promise.allSettled(checks.map(async check => {
    try {
      return await verifyEndpoint(check);
    } catch (cause) {
      scheduler.stop(cause);
      throw cause;
    }
  }));
  clearInterval(heartbeat);
  if (browser) await browser.then(value => value.close(), () => {});
  const failures: Rejection[] = [];
  for (const result of completed) {
    if (result.status === "rejected") throw result.reason;
    if (result.value) failures.push(result.value);
  }
  if (chromiumAttempted) {
    const seconds = (chromiumCompletedAt - chromiumStarted) / 1000;
    progress?.(`Chromium verified ${chromiumVerified}/${chromiumAttempted} fallback endpoints in ${seconds.toFixed(1)} s (${chromiumAttempts.attempts} HEAD attempts, ${chromiumAttempts.retries} retries, ${chromiumAttempts.timeouts} request timeouts).`);
  }

  return {
    successes, failures, curlVerified, chromiumAttempted, chromiumVerified,
    totalSeconds: (performance.now() - started) / 1000,
  };
}

import { availableParallelism } from "node:os";
import { probeKey, type Check } from "./catalog.ts";
import {
    limits,
    timeoutMs,
    type Failure,
    type PrefixReport,
    type Prober,
    type SendRequest,
} from "./probe.ts";
import { HostBudgetError } from "./host-budget-error.ts";
import { RequestScheduler } from "./scheduler.ts";

const concurrency = Math.min(12, availableParallelism() * 4);
const progressIntervalMs = 15_000;
const workflowBudgetMs = 20 * 60 * 1000;
type Browser = { probe: Prober; close: () => Promise<void> };
type Progress = (message: string) => void;
type Options = {
    retryDelays?: readonly number[];
    requestTimeoutMs?: number;
    progress?: Progress;
};
type Attempts = { attempts: number; retries: number; timeouts: number };
type Rejection = {
    url: string;
    kind: Check["kind"];
    datasets: string[];
    curlError: string;
    chromiumError?: string;
};

export async function verify(
    checks: readonly Check[],
    curl: Prober,
    openBrowser: () => Promise<Browser>,
    {
        retryDelays = [1_250, 4_000],
        requestTimeoutMs = timeoutMs,
        progress,
    }: Options = {},
) {
    const started = performance.now();
    const scheduler = new RequestScheduler(concurrency);
    const successes = new Set<string>();
    const curlAttempts: Attempts = { attempts: 0, retries: 0, timeouts: 0 };
    const chromiumAttempts: Attempts = { attempts: 0, retries: 0, timeouts: 0 };
    const prefixes = {
        candidates: checks.filter((check) => limits[check.kind] > 0).length,
        attempted: 0,
        passed: 0,
        bytesConsumed: 0,
        bytesAccepted: 0,
    };

    let curlCompleted = 0;
    let curlVerified = 0;
    let chromiumStarted = 0;
    let chromiumCompletedAt = 0;
    let chromiumAttempted = 0;
    let chromiumCompleted = 0;
    let chromiumVerified = 0;
    let browser: Promise<Browser> | undefined;

    type Stage = "curl" | "Chromium";
    type Attempt = {
        number: number;
        readyAt: number;
        started: number;
        failure?: HostBudgetError;
    };

    function minimumCooldown(
        failure: Failure | undefined,
        index: number,
    ): number {
        return failure?.status === 429
            ? (retryDelays[index] ?? retryDelays.at(-1) ?? 0)
            : 0;
    }

    function cooldown(
        hostname: string,
        failure: Failure | undefined,
        index: number,
    ): HostBudgetError | undefined {
        const delay = Math.max(
            minimumCooldown(failure, index),
            failure?.retryAfterMs ?? 0,
        );

        if (delay <= 0) return;
        const until = performance.now() + delay;

        if (until <= started + workflowBudgetMs) {
            scheduler.deferHost(hostname, until);

            return;
        }

        return closeOverBudgetHost(hostname, failure, delay);
    }

    function closeOverBudgetHost(
        hostname: string,
        failure: Failure | undefined,
        delay: number,
    ): HostBudgetError {
        const error = new HostBudgetError(
            `${failure?.reason} requires a ${delay} ms cooldown for ${hostname}, exceeding the 20-minute workflow budget`,
        );

        if (!scheduler.hostError(hostname)) progress?.(error.message);
        scheduler.closeHost(hostname, error);

        return error;
    }

    function scheduleAttempt(
        stage: Stage,
        check: Check,
        attempt: Attempt,
        counts: Attempts,
    ): SendRequest {
        const { hostname, search } = new URL(check.url);
        // Give query routes more time to complete retries while other probes are active.
        const initial = search ? 2 : 3;
        const priority =
            stage === "Chromium" ? 0 : attempt.number === 1 ? initial : 1;

        return (operation, failureOf) =>
            scheduler.run(hostname, attempt.readyAt, priority, async () => {
                if (!attempt.started) {
                    attempt.started = performance.now();
                    counts.attempts++;
                }

                try {
                    const result = await operation();
                    const error = cooldown(
                        hostname,
                        failureOf(result),
                        attempt.number - 1,
                    );

                    if (error) attempt.failure = error;

                    return result;
                } catch (cause) {
                    throw new Error(
                        `${stage} probe failed unexpectedly for ${check.kind} ${check.url} on attempt ${attempt.number}`,
                        { cause },
                    );
                }
            });
    }

    async function runAttempt(
        stage: Stage,
        probe: Prober,
        check: Check,
        attempt: Attempt,
        counts: Attempts,
        reportPrefix?: (report: PrefixReport) => void,
    ): Promise<Failure | undefined> {
        try {
            const failure = await probe(
                check,
                requestTimeoutMs,
                scheduleAttempt(stage, check, attempt, counts),
                reportPrefix,
            );

            return attempt.failure
                ? { reason: attempt.failure.message }
                : failure;
        } catch (cause) {
            if (cause instanceof HostBudgetError)
                return { reason: cause.message };
            throw cause;
        }
    }

    function reportCompletion(
        stage: Stage,
        attempt: Attempt,
        check: Check,
        failure?: Failure,
    ): void {
        if (!failure?.timedOut && attempt.number === 1) return;
        const { url, kind } = check;
        const durationMs = Math.round(performance.now() - attempt.started);
        progress?.(
            `${stage} ${failure ? "attempt failed" : "recovered"} ${JSON.stringify({ url, kind, attempt: attempt.number, durationMs, reason: failure?.reason })}`,
        );
    }

    function retryWait(
        index: number,
        failure: Failure | undefined,
    ): number | undefined {
        const delay = retryDelays[index];
        if (!failure?.retryable || delay === undefined) return;

        return Math.max(delay, failure.retryAfterMs ?? 0);
    }

    async function retry(
        stage: Stage,
        probe: Prober,
        check: Check,
        counts: Attempts,
        reportPrefix?: (report: PrefixReport) => void,
    ): Promise<Failure | undefined> {
        let readyAt = performance.now();

        for (let index = 0; ; index++) {
            const attempt: Attempt = { number: index + 1, readyAt, started: 0 };
            const failure = await runAttempt(
                stage,
                probe,
                check,
                attempt,
                counts,
                reportPrefix,
            );

            if (attempt.failure) return failure;
            if (failure?.timedOut) counts.timeouts++;
            const delayMs = retryWait(index, failure);

            if (delayMs !== undefined) {
                const durationMs = Math.round(
                    performance.now() - attempt.started,
                );

                const { url, kind } = check;
                counts.retries++;
                progress?.(
                    `${stage} retry ${JSON.stringify({ url, kind, attempt: attempt.number, durationMs, delayMs, reason: failure?.reason })}`,
                );
                readyAt = performance.now() + delayMs;
                continue;
            }

            reportCompletion(stage, attempt, check, failure);

            return failure;
        }
    }

    async function chromiumFallback(
        check: Check,
    ): Promise<Failure | undefined> {
        chromiumAttempted++;

        if (!browser) {
            chromiumStarted = performance.now();
            progress?.(
                "Chromium checking eligible endpoints as curl failures arrive.",
            );
            browser = openBrowser().then((value) => {
                progress?.(
                    `Chromium ready in ${((performance.now() - chromiumStarted) / 1000).toFixed(1)} s.`,
                );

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
        }

        return failure;
    }

    function finishCurl(check: Check, failure: Failure | undefined): void {
        if (!failure) {
            curlVerified++;
            successes.add(probeKey(check));
        }

        if (++curlCompleted !== checks.length) return;
        const seconds = (performance.now() - started) / 1000;
        progress?.(
            `curl verified ${curlVerified}/${checks.length} endpoints in ${seconds.toFixed(1)} s (${curlAttempts.attempts} HEAD attempts, ${curlAttempts.retries} retries, ${curlAttempts.timeouts} request timeouts).`,
        );
        progress?.(
            `curl prefixes ${JSON.stringify({ ...prefixes, skipped: prefixes.candidates - prefixes.attempted })}`,
        );
    }

    async function verifyEndpoint(
        check: Check,
    ): Promise<Rejection | undefined> {
        const curlFailure = await retry(
            "curl",
            curl,
            check,
            curlAttempts,
            (report) => {
                prefixes.attempted++;
                prefixes.bytesConsumed += report.bytesConsumed;

                if (!report.reason) {
                    prefixes.passed++;
                    prefixes.bytesAccepted += report.bytesConsumed;
                }

                progress?.(
                    `curl prefix ${JSON.stringify({ url: check.url, kind: check.kind, ...report })}`,
                );
            },
        );

        finishCurl(check, curlFailure);
        if (!curlFailure) return;

        const diagnostic: Rejection = {
            url: check.url,
            kind: check.kind,
            datasets: [...check.datasets],
            curlError: curlFailure.reason,
        };

        if (
            !limits[check.kind] &&
            !scheduler.hostError(new URL(check.url).hostname)
        ) {
            const failure = await chromiumFallback(check);
            if (!failure) return;
            diagnostic.chromiumError = failure.reason;
        }

        progress?.(`Endpoint rejected ${JSON.stringify(diagnostic)}`);

        return diagnostic;
    }

    function startProgress() {
        if (!progress) return undefined;
        progress(
            `curl checking ${checks.length} endpoints with up to ${concurrency} concurrent requests shared with Chromium, four per hostname, ${requestTimeoutMs} ms per request, and ${retryDelays.length} retries per endpoint.`,
        );

        return setInterval(() => {
            const seconds = ((performance.now() - started) / 1000).toFixed(0);
            progress(
                `curl checked ${curlCompleted}/${checks.length} endpoints in ${seconds} s (${scheduler.active} shared requests in flight; Chromium checked ${chromiumCompleted}/${chromiumAttempted} fallbacks).`,
            );
        }, progressIntervalMs);
    }

    const heartbeat = startProgress();
    const completed = await Promise.allSettled(
        checks.map(async (check) => {
            try {
                return await verifyEndpoint(check);
            } catch (cause) {
                scheduler.stop(cause);
                throw cause;
            }
        }),
    );

    clearInterval(heartbeat);
    if (browser)
        await browser.then(
            (value) => value.close(),
            () => {},
        );
    const failures = rejectedEndpoints(completed);

    if (chromiumAttempted) {
        const seconds = (chromiumCompletedAt - chromiumStarted) / 1000;
        progress?.(
            `Chromium verified ${chromiumVerified}/${chromiumAttempted} fallback endpoints in ${seconds.toFixed(1)} s (${chromiumAttempts.attempts} HEAD attempts, ${chromiumAttempts.retries} retries, ${chromiumAttempts.timeouts} request timeouts).`,
        );
    }

    return {
        successes,
        failures,
        curlVerified,
        chromiumAttempted,
        chromiumVerified,
        totalSeconds: (performance.now() - started) / 1000,
    };
}

function rejectedEndpoints(
    completed: readonly PromiseSettledResult<Rejection | undefined>[],
): Rejection[] {
    const failures: Rejection[] = [];

    for (const result of completed) {
        if (result.status === "rejected") throw result.reason;
        if (result.value) failures.push(result.value);
    }

    return failures;
}

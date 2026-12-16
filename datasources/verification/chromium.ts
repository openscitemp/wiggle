import {
    checkMetadata,
    origin,
    requestTimeout,
    statusFailure,
    timeoutMs,
    type Prober,
} from "./probe.ts";

export async function openChromium(): Promise<{
    probe: Prober;
    close: () => Promise<void>;
}> {
    const { chromium } = await import("playwright");
    const executablePath = process.env.PLAYWRIGHT_CHROME_PATH;
    const browser = await chromium.launch({
        ...(executablePath === undefined ? {} : { executablePath }),
        timeout: timeoutMs,
    });

    try {
        const page = await browser.newPage();
        const bootstrap = `${origin}/wiggle/__data_access__/`;
        await page.route(
            bootstrap,
            (route) =>
                route.fulfill({
                    contentType: "text/html",
                    body: "<!doctype html>",
                }),
            { times: 1 },
        );
        await page.goto(bootstrap, { timeout: timeoutMs });

        const probe: Prober = ({ url, kind }, deadlineMs, send) =>
            send(
                async () => {
                    const reply = await page.evaluate(
                        async ({ url, timeout }) => {
                            const signal = AbortSignal.timeout(timeout);

                            try {
                                const response = await fetch(url, {
                                    method: "HEAD",
                                    credentials: "omit",
                                    cache: "no-store",
                                    signal,
                                });

                                return {
                                    status: response.status,
                                    contentType:
                                        response.headers.get("content-type") ??
                                        "",
                                    contentLength:
                                        response.headers.get("content-length"),
                                    retryAfter:
                                        response.headers.get("retry-after"),
                                };
                            } catch (error) {
                                return {
                                    error: String(error),
                                    timedOut: signal.aborted,
                                };
                            }
                        },
                        { url, timeout: deadlineMs },
                    );

                    if (reply.error !== undefined)
                        return reply.timedOut
                            ? requestTimeout(deadlineMs)
                            : { reason: reply.error };

                    return (
                        statusFailure(reply.status, reply.retryAfter) ??
                        checkMetadata(
                            kind,
                            reply.contentType,
                            reply.contentLength,
                        )
                    );
                },
                (failure) => failure,
            );

        return { probe, close: () => browser.close() };
    } catch (error) {
        await browser.close();
        throw error;
    }
}

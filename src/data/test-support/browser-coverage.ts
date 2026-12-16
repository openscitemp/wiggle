import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "playwright";

type Profile = Awaited<ReturnType<Page["coverage"]["stopJSCoverage"]>>[number];
type Reply = {
    id?: number;
    result?: { result?: Profile[] };
    error?: { message: string };
};

async function workerProfiles(page: Page) {
    const cdp = await page.context().newCDPSession(page);
    const workers = new Map<string, Promise<void>>();
    const pending = new Map<
        number,
        {
            sessionId: string;
            response: PromiseWithResolvers<Reply["result"]>;
        }
    >();

    let nextId = 0;
    let failure: Error | undefined;

    cdp.on("Target.receivedMessageFromTarget", ({ message }) => {
        const reply = JSON.parse(message) as Reply;
        if (reply.id === undefined) return;
        const call = pending.get(reply.id);
        if (!call) return;
        if (reply.error) call.response.reject(new Error(reply.error.message));
        else call.response.resolve(reply.result);
    });
    cdp.on("Target.detachedFromTarget", ({ sessionId }) => {
        workers.delete(sessionId);

        for (const call of pending.values()) {
            if (call.sessionId === sessionId) call.response.resolve(undefined);
        }
    });

    async function send(sessionId: string, method: string, params?: object) {
        const id = ++nextId;
        const response = Promise.withResolvers<Reply["result"]>();
        pending.set(id, { sessionId, response });

        try {
            const message = JSON.stringify({ id, method, params });
            const [result] = await Promise.all([
                response.promise,
                cdp.send("Target.sendMessageToTarget", { sessionId, message }),
            ]);

            return result;
        } catch (error) {
            if (workers.has(sessionId)) throw error;

            return undefined;
        } finally {
            pending.delete(id);
        }
    }

    async function profile(sessionId: string) {
        try {
            await send(sessionId, "Profiler.enable");
            await send(sessionId, "Profiler.startPreciseCoverage", {
                callCount: true,
                detailed: true,
            });
        } finally {
            await send(sessionId, "Runtime.runIfWaitingForDebugger");
        }
    }

    cdp.on("Target.attachedToTarget", ({ sessionId }) => {
        workers.set(
            sessionId,
            profile(sessionId).catch((error: unknown) => {
                failure = new Error(
                    "Could not start Chromium worker coverage.",
                    {
                        cause: error,
                    },
                );
            }),
        );
    });
    await cdp.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        filter: [
            { type: "worker" },
            { type: "service_worker" },
            { exclude: true },
        ],
    });

    return async () => {
        const captured = await Promise.all(
            [...workers].map(async ([sessionId, ready]) => {
                await ready;
                if (!workers.has(sessionId)) return [];
                const result = await send(
                    sessionId,
                    "Profiler.takePreciseCoverage",
                );

                return result?.result ?? [];
            }),
        );

        if (failure) throw failure;

        return captured.flat();
    };
}

export async function captureBrowserCoverage(
    page: Page,
    {
        directory,
        root,
        origin,
    }: { directory: string | undefined; root: string; origin: string },
) {
    if (!directory) {
        const disabled = () => Promise.resolve();

        return {
            workers: disabled,
            beforeNavigation: disabled,
            write: disabled,
        };
    }

    const app = new URL("/wiggle/", origin).href;
    const profiles: Profile[] = [];
    const takeWorkerProfiles = await workerProfiles(page);
    await page.coverage.startJSCoverage();

    async function workers(): Promise<void> {
        profiles.push(...(await takeWorkerProfiles()));
    }

    return {
        workers,
        async beforeNavigation(): Promise<void> {
            await workers();
            profiles.push(...(await page.coverage.stopJSCoverage()));
            await page.coverage.startJSCoverage();
        },
        async write(): Promise<void> {
            await workers();
            profiles.push(...(await page.coverage.stopJSCoverage()));
            const result = profiles.flatMap(({ scriptId, url, functions }) => {
                if (!url.startsWith(app) || !url.endsWith(".js")) return [];

                return [
                    {
                        scriptId,
                        url: pathToFileURL(join(root, url.slice(app.length)))
                            .href,
                        functions,
                    },
                ];
            });

            assert(
                result.some(({ url }) => url.endsWith("/data.js")),
                "Missing browser SDK coverage",
            );
            assert(
                result.some(({ url }) =>
                    /\/assets\/worker-(?!optional-)/u.test(url),
                ),
                "Missing data worker coverage",
            );
            assert(
                result.some(({ url }) => url.endsWith("/service-worker.js")),
                "Missing service worker coverage",
            );
            await writeFile(
                join(directory, `chromium-${process.pid}.json`),
                JSON.stringify({ result }),
            );
        },
    };
}

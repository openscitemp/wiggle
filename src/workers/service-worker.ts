/// <reference lib="webworker" />

import { cachedCatalog, catalogPath } from "../data/catalog/cache.ts";

declare const __WIGGLE_SHELL__: {
    readonly version: string;
    readonly paths: readonly string[];
};

const worker = self as unknown as ServiceWorkerGlobalScope;
const scope = worker.registration.scope;
const versionPrefix = `wiggle-shell-v2:${scope}:`;
const shellCache = versionPrefix + __WIGGLE_SHELL__.version;
const shell = new Set(
    __WIGGLE_SHELL__.paths.map((path) => new URL(path, scope).href),
);

const catalogUrl = new URL(catalogPath, scope).href;

worker.addEventListener("install", (event) => {
    event.waitUntil(
        (async () => {
            const cache = await caches.open(shellCache);
            const signal = AbortSignal.timeout(15_000);
            await cache.addAll(
                [...shell].map(
                    (url) =>
                        new Request(url, {
                            signal,
                            credentials: "omit",
                            cache: "reload",
                        }),
                ),
            );
        })(),
    );
});

worker.addEventListener("activate", (event) => {
    event.waitUntil(
        (async () => {
            const versions = await caches.keys();
            await Promise.all(
                versions
                    .filter(
                        (name) =>
                            name.startsWith(versionPrefix) &&
                            name !== shellCache,
                    )
                    .map((name) => caches.delete(name)),
            );
            await worker.clients.claim();
        })(),
    );
});

async function serveCatalog(request: Request): Promise<Response> {
    try {
        return await fetch(request);
    } catch (error) {
        request.signal.throwIfAborted();
        const verified = await cachedCatalog(catalogUrl);
        if (verified) return verified;
        throw error;
    }
}

worker.addEventListener("fetch", (event) => {
    const { request } = event;
    if (
        request.method !== "GET" ||
        request.cache === "no-store" ||
        request.headers.has("range")
    )
        return;

    if (request.url === catalogUrl) event.respondWith(serveCatalog(request));
    else if (shell.has(request.url)) {
        event.respondWith(
            (async () =>
                (await (await caches.open(shellCache)).match(request)) ??
                fetch(request))(),
        );
    }
});

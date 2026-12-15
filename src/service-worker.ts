/// <reference lib="webworker" />

import { CACHE_VERSION } from "./common/version.ts";

const scope = self as unknown as ServiceWorkerGlobalScope;
const APPLICATION_CACHE = `wiggle-application-v${CACHE_VERSION}`;
const DATA_CACHE = "wiggle-data-v1";
const APPLICATION_ASSETS = ["./"];

scope.addEventListener("install", event => {
  event.waitUntil(caches.open(APPLICATION_CACHE).then(cache => cache.addAll(APPLICATION_ASSETS)));
  void scope.skipWaiting();
});

scope.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith("wiggle-application-") && key !== APPLICATION_CACHE)
      .map(key => caches.delete(key)));
    await scope.clients.claim();
  })());
});

scope.addEventListener("fetch", event => {
  if (event.request.method !== "GET" || event.request.cache === "no-store") return;
  event.respondWith(requiresRevalidation(event.request) ? networkFirst(event.request) : cacheFirst(event.request));
});

function requiresRevalidation(request: Request): boolean {
  const url = new URL(request.url);
  return url.origin === location.origin
    && (request.mode === "navigate" || url.pathname.endsWith("/data.js")
      || (url.pathname.includes("/manifests/") && url.pathname.endsWith(".json")));
}

async function networkFirst(request: Request): Promise<Response> {
  const cache = await caches.open(APPLICATION_CACHE);
  try {
    const response = await fetch(request, { cache: "no-store" });
    if (response.ok) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirst(request: Request): Promise<Response> {
  const range = request.headers.get("range");
  const cacheName = new URL(request.url).origin === location.origin ? APPLICATION_CACHE : DATA_CACHE;
  const cache = await caches.open(cacheName);
  const key = range ? rangeCacheKey(request.url, range) : request;
  const cached = await cache.match(key);
  if (cached) return range ? partialResponse(cached) : cached;
  const response = await fetch(request, { cache: "no-store" });
  if (response.ok) {
    const stored = range ? new Response(await response.clone().arrayBuffer(), {
      status: 200,
      headers: response.headers,
    }) : response.clone();
    await cache.put(key, stored);
  }
  return response;
}

function rangeCacheKey(url: string, range: string): Request {
  const key = new URL("./__wiggle_range_cache__", scope.registration.scope);
  key.searchParams.set("url", url);
  key.searchParams.set("range", range);
  return new Request(key);
}

function partialResponse(cached: Response): Response {
  return new Response(cached.body, { status: 206, statusText: "Partial Content", headers: cached.headers });
}

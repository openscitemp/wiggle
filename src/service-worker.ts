/// <reference lib="webworker" />

import { CACHE_VERSION } from "./common/version.ts";

const scope = self as unknown as ServiceWorkerGlobalScope;
const APPLICATION_CACHE = `wiggle-application-v${CACHE_VERSION}`;
const APPLICATION_ASSETS = ["./"];
const APPLICATION_DESTINATIONS = new Set(["document", "font", "image", "script", "style", "worker"]);

scope.addEventListener("install", event => {
  event.waitUntil(caches.open(APPLICATION_CACHE).then(cache => cache.addAll(APPLICATION_ASSETS)));
  void scope.skipWaiting();
});

scope.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key === "wiggle-data-v1"
      || key.startsWith("wiggle-application-") && key !== APPLICATION_CACHE)
      .map(key => caches.delete(key)));
    await scope.clients.claim();
  })());
});

scope.addEventListener("fetch", event => {
  if (event.request.method !== "GET" || event.request.cache === "no-store" || event.request.headers.has("range")
    || new URL(event.request.url).origin !== location.origin) return;
  const revalidate = requiresRevalidation(event.request);
  if (!revalidate && !APPLICATION_DESTINATIONS.has(event.request.destination)) return;
  event.respondWith(revalidate ? networkFirst(event.request) : cacheFirst(event.request));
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
  const cache = await caches.open(APPLICATION_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request, { cache: "no-store" });
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

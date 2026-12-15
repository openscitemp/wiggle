/// <reference lib="webworker" />

const worker = self as unknown as ServiceWorkerGlobalScope;

// Retire the v1 registration at its deployed URL for returning visitors.
worker.addEventListener("install", event => event.waitUntil(worker.skipWaiting()));
worker.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name === "wiggle-data-v1" || name.startsWith("wiggle-application-"))
      .map(name => caches.delete(name)));
    await worker.registration.unregister();
  })());
});

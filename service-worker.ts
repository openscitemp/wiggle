/// <reference lib="webworker" />

declare const __WIGGLE_RELEASE__: string;

const worker = self as unknown as ServiceWorkerGlobalScope;
const root = new URL(worker.registration.scope);
const prefix = "wiggle-v2-shell-";
const name = prefix + __WIGGLE_RELEASE__;
const manifestUrl = new URL("release-assets.json", root).href;
const catalogUrl = new URL("catalog.json", root).href;

interface Manifest {
  readonly release: string;
  readonly shell: readonly string[];
  readonly assets: readonly string[];
}
let allowed: Promise<Set<string>> | undefined;

function assets(manifest: Manifest): Set<string> {
  if (manifest.release !== __WIGGLE_RELEASE__) throw new Error("Worker and release manifest revisions differ.");
  const urls = [...manifest.shell, ...manifest.assets].map(path => new URL(path, root));
  if (urls.some(url => url.origin !== root.origin || !url.pathname.startsWith(root.pathname))) {
    throw new Error("Release assets must stay inside the app scope.");
  }
  return new Set(urls.map(url => url.href));
}

worker.addEventListener("install", event => {
  event.waitUntil((async () => {
    const response = await fetch(manifestUrl, { cache: "no-store" });
    if (!response.ok) throw new Error("Missing release asset manifest.");
    const manifest = await response.clone().json() as Manifest;
    const allow = assets(manifest);
    const cache = await caches.open(name);
    await cache.addAll(manifest.shell.map(path => new Request(new URL(path, root), { cache: "reload" })));
    await cache.put(manifestUrl, response);
    allowed = Promise.resolve(allow);
  })());
});

worker.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(key => key !== name && (
      key.startsWith(prefix) || key.startsWith("wiggle-application-") || key === "wiggle-data-v1"
    )).map(key => caches.delete(key)));
    await worker.clients.claim();
  })());
});

async function allowedAssets(cache: Cache): Promise<Set<string>> {
  return allowed ??= (async () => {
    const response = await cache.match(manifestUrl);
    if (!response) return new Set<string>();
    return assets(await response.json() as Manifest);
  })();
}

async function serve(request: Request): Promise<Response> {
  const cache = await caches.open(name);
  const url = new URL(request.url);
  const revalidate = request.mode === "navigate" || request.url === catalogUrl
    || ["data.js", "visualization.js", "map-renderer.js"].some(path => url.href === new URL(path, root).href);
  if (request.url !== catalogUrl && !(await allowedAssets(cache)).has(request.url)) return fetch(request);
  if (!revalidate) {
    const cached = await cache.match(request);
    if (cached) return cached;
  }
  try {
    const response = await fetch(request, revalidate ? { cache: "no-store" } : undefined);
    if (response.ok && !response.redirected && response.type === "basic") await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw error;
  }
}

worker.addEventListener("fetch", event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || request.cache === "no-store" || request.headers.has("range")
    || url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) return;
  event.respondWith(serve(request));
});

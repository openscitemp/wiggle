export const catalogPath = "catalog.json";

function catalogCacheName(catalogUrl: string): string {
    return `wiggle-catalog-v2:${catalogUrl}`;
}

export function cachedCatalog(
    url: string,
): Promise<Response | undefined> | undefined {
    return globalThis.caches?.match(url, { cacheName: catalogCacheName(url) });
}

export async function cacheVerifiedCatalog(
    url: string,
    bytes: Uint8Array<ArrayBuffer>,
): Promise<void> {
    if (!globalThis.caches) return;
    const cache = await caches.open(catalogCacheName(url));
    await cache.put(
        url,
        new Response(bytes, {
            headers: { "Content-Type": "application/json" },
        }),
    );
}

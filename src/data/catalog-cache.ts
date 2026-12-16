export const catalogPath = "catalog.json";

export function catalogCacheName(catalogUrl: string): string {
  return `wiggle-catalog-v2:${catalogUrl}`;
}

export async function cacheVerifiedCatalog(url: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  if (!globalThis.caches) return;
  const cache = await caches.open(catalogCacheName(url));
  await cache.put(url, new Response(bytes, { headers: { "Content-Type": "application/json" } }));
}

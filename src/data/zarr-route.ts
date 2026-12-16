import type { Resource } from "./catalog.ts";

export function zarrRoot(resource: Resource, route: { kind: string; url: string }): URL | undefined {
  if (route.kind !== "file" || resource.kind !== "service" || !resource.formats.includes("zarr")) return;
  const root = new URL(resource.url);
  if (root.protocol !== "https:" || root.username || root.password || root.search || root.hash || !/\.zarr\/?$/u.test(root.pathname)) return;
  if (!root.pathname.endsWith("/")) root.pathname += "/";
  return new URL(route.url).href === new URL(".zmetadata", root).href ? root : undefined;
}

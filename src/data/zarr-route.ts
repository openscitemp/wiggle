import type { Resource } from "./catalog.ts";

function isStoreUrl(url: URL): boolean {
    return (
        url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        /\.zarr\/?$/u.test(url.pathname)
    );
}

export function zarrRoot(
    resource: Resource,
    route: { kind: string; url: string },
): URL | undefined {
    if (
        route.kind !== "file" ||
        resource.kind !== "service" ||
        !resource.formats.includes("zarr")
    )
        return;
    const root = new URL(resource.url);
    if (!isStoreUrl(root)) return;
    if (!root.pathname.endsWith("/")) root.pathname += "/";

    return new URL(route.url).href === new URL(".zmetadata", root).href
        ? root
        : undefined;
}

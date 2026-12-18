import {
    declaredResourceRoutes,
    type Catalog,
    type Probe,
    type Resource,
} from "../catalog/index.ts";
import { zarrRoot } from "../../common/download-format.ts";
import {
    DataError,
    isIndex,
    type ReadRequest,
    type ResourceSelection,
} from "../protocol.ts";

export type Route = Readonly<{
    url: string;
    kind: Resource["kind"] | Probe["kind"];
}>;

export function isByteRoute(kind: Route["kind"]): boolean {
    return kind === "file" || kind === "range" || kind === "tiff";
}

export function normalizedRouteUrl(value: string): string {
    const url = new URL(value);
    url.hash = "";

    return url.href;
}

function isDelimitedFile(resource: Resource, route: Route): boolean {
    const delimited =
        resource.formats.includes("csv") !== resource.formats.includes("tsv");

    const compressed =
        resource.formats.some((format) =>
            ["zip", "gzip", "gz", "bzip2", "tar"].includes(format),
        ) || /\.(?:zip|gz|bz2|xz|zst|7z)$/iu.test(new URL(route.url).pathname);

    return route.kind === "file" && delimited && !compressed;
}

export function routeCapabilities(
    resource: Resource,
    route: Route,
): readonly ReadRequest["kind"][] {
    if (route.kind === "json") {
        const supported: ReadRequest["kind"][] = ["json"];
        if (resource.formats.includes("geojson")) supported.push("features");
        if (resource.formats.includes("coveragejson"))
            supported.push("coverage");

        return supported;
    }

    if (!isByteRoute(route.kind)) return [];
    if (zarrRoot(resource, route)) return ["range", "grid-metadata", "grid"];

    return isDelimitedFile(resource, route) ? ["range", "table"] : ["range"];
}

export function resourceRoutes(resource: Resource) {
    const seen = new Set<string>();

    return declaredResourceRoutes(resource).flatMap((route) => {
        const url = normalizedRouteUrl(route.url);
        const supports = routeCapabilities(resource, route).filter((kind) => {
            const key = `${url} ${kind}`;
            if (seen.has(key)) return false;
            seen.add(key);

            return true;
        });

        return supports.length ? [{ ...route, supports }] : [];
    });
}

export function resolveRoute(
    catalog: Catalog,
    { datasetId, resourceIndex, probeIndex }: ResourceSelection,
) {
    const dataset = catalog.byId.get(datasetId);
    const resource =
        dataset?.kind === "dataset" && isIndex(resourceIndex)
            ? dataset.resources[resourceIndex]
            : undefined;

    if (!resource)
        throw new DataError(
            "invalid-selection",
            "Select a resource from a catalog dataset.",
        );
    const route = selectedRoute(resource, probeIndex);
    if (!route)
        throw new DataError(
            "invalid-selection",
            "Select a declared access route for this resource.",
        );

    return { resource, route };
}

function selectedRoute(
    resource: Resource,
    probeIndex: number | undefined,
): Route | undefined {
    const explicit = isIndex(probeIndex)
        ? resource.probes?.[probeIndex]
        : undefined;

    return probeIndex === undefined && resource.kind === "file"
        ? resource
        : explicit;
}

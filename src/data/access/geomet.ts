import type { Resource } from "../catalog/index.ts";
import type { Bounds } from "../decoders/geojson.ts";
import { DataError } from "../protocol.ts";

export type GeoMetQuery = {
    url: string;
    featureLimit?: number;
    fixedTimeLabel?: string | undefined;
};

function validBounds(value: readonly number[]): value is Bounds {
    const [west = NaN, south = NaN, east = NaN, north = NaN] = value;

    return (
        value.length === 4 &&
        orderedWithin(west, east, 180) &&
        orderedWithin(south, north, 90)
    );
}

function orderedWithin(first: number, last: number, max: number): boolean {
    return (
        Number.isFinite(first) &&
        Number.isFinite(last) &&
        first >= -max &&
        last <= max &&
        first < last
    );
}

function isGeoMetRoute(
    resource: Resource,
    url: URL,
    kind: "features" | "coverage",
): boolean {
    const routes = {
        features: ["OGC API Features", "items"],
        coverage: ["OGC API Coverages", "coverage"],
    } as const;

    const [protocol, endpoint] = routes[kind];
    if (
        url.origin !== "https://api.weather.gc.ca" ||
        url.searchParams.getAll("f").join() !== "json"
    )
        return false;
    const metadata = resource.metadata;
    if (!metadata || metadata.protocol !== protocol) return false;

    return matchesCollection(url.pathname, metadata.collectionID, endpoint);
}

function matchesCollection(
    path: string,
    collection: unknown,
    endpoint: string,
): boolean {
    if (typeof collection !== "string" || !/^[\w.:-]+$/u.test(collection))
        return false;

    return [collection, encodeURIComponent(collection)].some(
        (value) => path === `/collections/${value}/${endpoint}`,
    );
}

function validateWindow(
    url: URL,
    bounds: Bounds | undefined,
    requireSample: boolean,
): void {
    if (url.searchParams.has("bbox-crs") || !validOptionalBounds(bounds)) {
        throw new DataError(
            "invalid-selection",
            "Select a WGS 84 bounding box ordered west, south, east, north without a different bbox CRS.",
        );
    }

    const existing = url.searchParams.getAll("bbox");
    if (!bounds || (!requireSample && !existing.length)) return;
    const declared = sampleBounds(existing);

    if (!containsBounds(declared, bounds)) {
        throw new DataError(
            "invalid-selection",
            "Choose a window contained within the declared sample bounding box.",
        );
    }
}

function validOptionalBounds(bounds: unknown): boolean {
    return (
        bounds === undefined || (Array.isArray(bounds) && validBounds(bounds))
    );
}

function sampleBounds(values: readonly string[]): readonly number[] {
    return (
        onlyParameter(values)
            ?.split(",")
            .map((value) => (value.trim() ? Number(value) : NaN)) ?? []
    );
}

function containsBounds(outer: readonly number[], inner: Bounds): boolean {
    return (
        validBounds(outer) &&
        inner[0] >= outer[0] &&
        inner[1] >= outer[1] &&
        inner[2] <= outer[2] &&
        inner[3] <= outer[3]
    );
}

function onlyParameter(values: readonly string[]): string | undefined {
    return values.length === 1 ? values[0] : undefined;
}

function featureCount(
    url: URL,
    limit: number | undefined,
    bounds: Bounds | undefined,
): number {
    const declared = Number(onlyParameter(url.searchParams.getAll("limit")));
    const count = limit ?? declared;

    if (
        !positiveInteger(declared) ||
        !positiveInteger(count) ||
        count > 100 ||
        (count > declared && !bounds)
    ) {
        throw new DataError(
            "invalid-selection",
            "Use a bounding box when requesting more features than the declared sample, up to 100.",
        );
    }

    return count;
}

function positiveInteger(value: number): boolean {
    return Number.isSafeInteger(value) && value >= 1;
}

function coverageTime(url: URL): string | undefined {
    const date = onlyParameter(url.searchParams.getAll("datetime"));

    return date && /^\d{4}(?:-(?:0[1-9]|1[0-2]))?$/u.test(date)
        ? date
        : undefined;
}

function featureQuery(
    url: URL,
    target: string,
    limit: number | undefined,
    bounds: Bounds | undefined,
) {
    const count = featureCount(url, limit, bounds);
    if (limit === undefined) return { url: target, featureLimit: count };
    url.searchParams.set("limit", String(count));

    return { url: url.href, featureLimit: count };
}

export function geoMetSelection(
    resource: Resource,
    declaredUrl: string,
    kind: "features" | "coverage",
    bounds?: Bounds,
    limit?: number,
): GeoMetQuery {
    const selected = bounds !== undefined || limit !== undefined;
    const url = new URL(declaredUrl);

    if (!isGeoMetRoute(resource, url, kind)) {
        if (!selected) return { url: declaredUrl };
        throw new DataError(
            "invalid-selection",
            "Spatial selection requires a declared GeoMet collection route.",
        );
    }

    if (selected) validateWindow(url, bounds, kind === "coverage");
    if (bounds) url.searchParams.set("bbox", bounds.join(","));
    const target = selected ? url.href : declaredUrl;
    if (kind === "features") return featureQuery(url, target, limit, bounds);

    return { url: target, fixedTimeLabel: coverageTime(url) };
}

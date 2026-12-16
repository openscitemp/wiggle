import { LRUCache } from "lru-cache";
import { decodeJson } from "./decoders/json.ts";
import type { Catalog, Probe, Resource } from "./catalog.ts";
import { parseCoverage, type Coverage } from "./decoders/coveragejson.ts";
import {
    parseFeatures,
    type Bounds,
    type Features,
} from "./decoders/geojson.ts";
import { parseTable, type Table } from "./decoders/delimited.ts";
import { geoMetSelection, type GeoMetQuery } from "./geomet.ts";
import {
    DataError,
    resourceLimit,
    type ResourceSelection,
} from "./protocol.ts";
import {
    jsonBytes,
    readProperPrefix,
    readRange,
    request,
} from "./transport.ts";
import { zarrRoot } from "../common/download-format.ts";
import type {
    GridMetadata,
    GridSelection,
    NumericGrid,
} from "./decoders/zarr.ts";

export type ReadRequest =
    | Readonly<{ kind: "range"; first: number; last: number }>
    | Readonly<{ kind: "json" }>
    | Readonly<{ kind: "features"; bounds?: Bounds; limit?: number }>
    | Readonly<{ kind: "coverage"; bounds?: Bounds }>
    | Readonly<{ kind: "grid-metadata" }>
    | (Readonly<{ kind: "grid" }> & GridSelection)
    | Readonly<{ kind: "table"; maxBytes?: number; maxRows?: number }>;
export type ReadOptions = Readonly<{
    cache?: "default" | "reload" | "none";
    signal?: AbortSignal;
}>;
export type AccessPayload =
    | Readonly<{
          kind: "range";
          bytes: Uint8Array<ArrayBuffer>;
          first: number;
          last: number;
      }>
    | Readonly<{ kind: "json"; value: unknown }>
    | Readonly<{ kind: "table"; value: Table }>
    | Readonly<{ kind: "features"; value: Features }>
    | Readonly<{ kind: "coverage"; value: Coverage }>
    | ScientificPayload;
type ScientificPayload =
    | Readonly<{ kind: "grid-metadata"; value: GridMetadata }>
    | Readonly<{ kind: "grid"; value: NumericGrid }>;
/** @public */
export type ReadProvenance = Readonly<{
    sourceSha256: string;
    datasetId: string;
    provider: string;
    url: string;
    declaredUrl: string;
    scope: "resource" | "declared-route";
    verificationGroup?: string | undefined;
}>;
export type AccessResult = Readonly<{
    data: AccessPayload;
    provenance: ReadProvenance;
    cached: boolean;
}>;
type Route = Readonly<{ url: string; kind: Resource["kind"] | Probe["kind"] }>;

function isByteRoute(kind: Route["kind"]): boolean {
    return kind === "file" || kind === "range" || kind === "tiff";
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

function routeCapabilities(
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
    const candidates: { route: Probe; probeIndex: number | undefined }[] = (
        resource.probes ?? []
    ).map((route, probeIndex) => ({ route, probeIndex }));

    if (resource.kind === "file")
        candidates.unshift({
            route: { kind: resource.kind, url: resource.url },
            probeIndex: undefined,
        });
    const seen = new Set<string>();

    return candidates.flatMap(({ route, probeIndex }) => {
        const key = `${route.kind} ${route.url}`;
        const supports = routeCapabilities(resource, route);
        if (seen.has(key) || !supports.length) return [];
        seen.add(key);

        return [{ ...route, probeIndex, supports }];
    });
}

function isIndex(value: unknown): value is number {
    return (
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    );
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

const cacheBudget = 8 * 1024 * 1024;
const cacheLifetime = 5 * 60 * 1000;
const cacheEntries = 128;
type CachedContent = Uint8Array<ArrayBuffer> | ScientificPayload;
type CacheEntry = Readonly<{
    content: CachedContent;
    expires: number;
    requestId: number;
}>;

function retainedSize(content: CachedContent): number {
    if (content instanceof Uint8Array) return content.byteLength;
    if (content.kind === "grid-metadata")
        return new TextEncoder().encode(JSON.stringify(content.value))
            .byteLength;
    const { values, mask, ...metadata } = content.value;

    return (
        values.byteLength +
        mask.byteLength +
        new TextEncoder().encode(JSON.stringify(metadata)).byteLength
    );
}

function retainableContent(
    data: AccessPayload,
    contents: CachedContent,
): CachedContent {
    return data.kind === "range" || data.kind === "grid"
        ? structuredClone(contents)
        : contents;
}

function gridKey(spec: Extract<ReadRequest, { kind: "grid" }>) {
    const { variable, bounds, indices } = spec;

    if (
        !gridWindow(variable, bounds) ||
        !indices ||
        typeof indices !== "object" ||
        Array.isArray(indices)
    ) {
        throw new DataError(
            "invalid-selection",
            "Select a grid variable, geographic window and named indices.",
        );
    }

    const axes = Object.keys(indices);

    if (
        axes.length > 8 ||
        axes.some((axis) => axis.length > 512 || !isIndex(indices[axis]))
    ) {
        throw new DataError(
            "invalid-selection",
            "Select non-negative grid dimension indices.",
        );
    }

    return [variable, bounds, axes.sort().map((axis) => [axis, indices[axis]])];
}

function gridWindow(variable: unknown, bounds: unknown): boolean {
    return (
        typeof variable === "string" &&
        !!variable &&
        variable.length <= 512 &&
        Array.isArray(bounds) &&
        bounds.length === 4 &&
        bounds.every(Number.isFinite)
    );
}

type GridRequest = Extract<ReadRequest, { kind: "grid" | "grid-metadata" }>;
type ByteRequest = Exclude<ReadRequest, GridRequest>;

function planRead(resource: Resource, route: Route, spec: ReadRequest) {
    const query: GeoMetQuery =
        spec.kind === "features" || spec.kind === "coverage"
            ? geoMetSelection(
                  resource,
                  route.url,
                  spec.kind,
                  spec.bounds,
                  spec.kind === "features" ? spec.limit : undefined,
              )
            : { url: route.url };

    const table = spec.kind === "table" ? tableLimits(spec) : undefined;
    const options = readKeyOptions(spec, table?.maxBytes);
    const representation =
        spec.kind === "features" || spec.kind === "coverage"
            ? "json"
            : spec.kind;

    return {
        query,
        table,
        key: JSON.stringify([query.url, representation, options]),
    };
}

function tableLimits(spec: Extract<ReadRequest, { kind: "table" }>) {
    const maxRows = spec.maxRows ?? 250;
    const maxBytes = spec.maxBytes ?? 65_536;

    if (!withinLimit(maxRows, 5_000) || !withinLimit(maxBytes, resourceLimit)) {
        throw new DataError(
            "invalid-selection",
            "Use a table preview of at most 5,000 rows and 1 MiB.",
        );
    }

    return { maxRows, maxBytes };
}

function withinLimit(value: unknown, max: number): boolean {
    return isIndex(value) && value > 0 && value <= max;
}

function readKeyOptions(
    spec: ReadRequest,
    maxBytes: number | undefined,
): readonly unknown[] {
    if (maxBytes !== undefined) return [maxBytes];
    if (spec.kind === "range") return [spec.first, spec.last];
    if (spec.kind === "grid") return gridKey(spec);

    return [];
}

async function readGrid(
    resource: Resource,
    route: Route,
    spec: GridRequest,
    signal: AbortSignal,
): Promise<ScientificPayload> {
    const root = zarrRoot(resource, route);
    if (!root)
        throw new DataError(
            "invalid-selection",
            "Select a declared consolidated Zarr route.",
        );
    const { readZarr } = await import("./decoders/zarr.ts");
    const value = await readZarr(
        root,
        signal,
        spec.kind === "grid" ? spec : undefined,
    );

    return "values" in value
        ? { kind: "grid", value }
        : { kind: "grid-metadata", value };
}

async function fetchBytes(
    route: Route,
    spec: ByteRequest,
    query: GeoMetQuery,
    maxBytes: number | undefined,
    signal: AbortSignal,
) {
    if (spec.kind === "range")
        return readRange(route.url, spec.first, spec.last, signal);
    if (maxBytes !== undefined)
        return readProperPrefix(route.url, maxBytes, signal);
    const response = await request(query.url, signal, {
        cache: "no-store",
        redirect: query.url === route.url ? "follow" : "error",
    });

    return jsonBytes(response, resourceLimit, signal);
}

function decodePayload(
    bytes: Uint8Array<ArrayBuffer>,
    resource: Resource,
    spec: ByteRequest,
    query: GeoMetQuery,
    maxRows: number | undefined,
    cached: boolean,
): AccessPayload {
    if (spec.kind === "range")
        return {
            kind: "range",
            bytes: cached ? bytes.slice() : bytes,
            first: spec.first,
            last: spec.last,
        };
    if (spec.kind === "table")
        return {
            kind: "table",
            value: parseTable(
                bytes,
                false,
                resource.formats.includes("tsv") ? "\t" : ",",
                maxRows ?? 250,
            ),
        };
    const value = decodeResourceJson(bytes);
    if (spec.kind === "features")
        return {
            kind: "features",
            value: limitedFeatures(value, query.featureLimit),
        };
    if (spec.kind === "coverage")
        return {
            kind: "coverage",
            value: parseCoverage(value, query.fixedTimeLabel),
        };

    return { kind: "json", value };
}

function decodeResourceJson(bytes: Uint8Array): unknown {
    try {
        return decodeJson(bytes);
    } catch {
        throw new DataError(
            "unsupported-response",
            "Provider returned malformed JSON.",
        );
    }
}

function limitedFeatures(value: unknown, limit: number | undefined): Features {
    const features = parseFeatures(value);

    if (limit !== undefined && features.features.length > limit) {
        throw new DataError(
            "unsupported-response",
            "The feature response exceeded the requested result limit.",
        );
    }

    return features;
}

async function loadPayload(
    resource: Resource,
    route: Route,
    spec: ReadRequest,
    query: GeoMetQuery,
    table: ReturnType<typeof tableLimits> | undefined,
    cached: CachedContent | undefined,
    signal: AbortSignal,
) {
    if (spec.kind === "grid" || spec.kind === "grid-metadata") {
        const data =
            cached && !(cached instanceof Uint8Array)
                ? structuredClone(cached)
                : await readGrid(resource, route, spec, signal);

        return { data, content: data };
    }

    const content =
        cached instanceof Uint8Array
            ? cached
            : await fetchBytes(route, spec, query, table?.maxBytes, signal);

    return {
        data: decodePayload(
            content,
            resource,
            spec,
            query,
            table?.maxRows,
            cached !== undefined,
        ),
        content,
    };
}

export class ResourceAccess {
    readonly #cache = new LRUCache<string, CacheEntry>({
        max: cacheEntries,
        maxSize: cacheBudget,
        sizeCalculation: ({ content }) => retainedSize(content),
    });
    #generation = 0;
    #nextRequest = 0;

    clear(): void {
        this.#cache.clear();
        this.#generation++;
    }

    #lookup(
        key: string,
        policy: NonNullable<ReadOptions["cache"]>,
    ): CacheEntry | undefined {
        if (policy !== "default") return undefined;
        const entry = this.#cache.peek(key);
        if (!entry || entry.expires > Date.now()) return entry;
        this.#cache.delete(key);

        return undefined;
    }

    #retain(
        key: string,
        current: CacheEntry | undefined,
        policy: NonNullable<ReadOptions["cache"]>,
        generation: number,
        requestId: number,
        data: AccessPayload,
        contents: CachedContent,
    ): void {
        if (current) {
            if (this.#cache.peek(key) === current) this.#cache.get(key);

            return;
        }

        if (
            policy === "none" ||
            generation !== this.#generation ||
            (this.#cache.peek(key)?.requestId ?? -1) >= requestId
        )
            return;
        const content = retainableContent(data, contents);
        this.#cache.set(key, {
            content,
            expires: Date.now() + cacheLifetime,
            requestId,
        });
    }

    async read(
        catalog: Catalog,
        selection: ResourceSelection,
        spec: ReadRequest,
        policy: NonNullable<ReadOptions["cache"]>,
        signal: AbortSignal,
    ): Promise<AccessResult> {
        signal.throwIfAborted();
        const { resource, route } = resolveRoute(catalog, selection);

        if (!routeCapabilities(resource, route).includes(spec.kind)) {
            throw new DataError(
                "invalid-selection",
                "The selected route does not support this representation.",
            );
        }

        if (policy !== "default" && policy !== "reload" && policy !== "none")
            throw new DataError("invalid-selection", "Unknown cache policy.");
        const { query, table, key } = planRead(resource, route, spec);
        const requestId = this.#nextRequest++;
        const generation = this.#generation;
        const current = this.#lookup(key, policy);

        const { data, content } = await loadPayload(
            resource,
            route,
            spec,
            query,
            table,
            current?.content,
            signal,
        );

        signal.throwIfAborted();
        this.#retain(
            key,
            current,
            policy,
            generation,
            requestId,
            data,
            content,
        );
        const { url: target } = query;
        const cached = current !== undefined;

        return {
            data,
            cached,
            provenance: {
                datasetId: selection.datasetId,
                sourceSha256: catalog.summary.sourceSha256,
                provider: resource.provider,
                url: target,
                declaredUrl: route.url,
                scope:
                    selection.probeIndex === undefined
                        ? "resource"
                        : "declared-route",
                verificationGroup: resource.verificationGroup,
            },
        };
    }
}

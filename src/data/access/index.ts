import { LRUCache } from "lru-cache";
import type { Catalog, Resource } from "../catalog/index.ts";
import { parseCoverage } from "../decoders/coveragejson.ts";
import { parseTable } from "../decoders/delimited.ts";
import { parseFeatures, type Features } from "../decoders/geojson.ts";
import { decodeJson } from "../decoders/json.ts";
import { zarrRoot } from "../../common/download-format.ts";
import { geoMetSelection, type GeoMetQuery } from "./geomet.ts";
import {
    DataError,
    isIndex,
    resourceLimit,
    type AccessPayload,
    type AccessResult,
    type CachePolicy,
    type ReadRequest,
    type ResourceRead,
    type ResourceResult,
    type ResourceSelection,
} from "../protocol.ts";
import {
    jsonBytes,
    readProperPrefix,
    readRange,
    request,
} from "./transport.ts";
import {
    isByteRoute,
    resolveRoute,
    routeCapabilities,
    type Route,
} from "./routes.ts";

type ScientificPayload = Extract<
    AccessPayload,
    { kind: "grid" | "grid-metadata" }
>;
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
        resource,
        route,
        spec,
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

type GridRequest = Extract<ReadRequest, { kind: "grid" | "grid-metadata" }>;
type ByteRequest = Exclude<ReadRequest, GridRequest>;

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
    const { readZarr } = await import("../decoders/zarr.ts");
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
    { resource, route, spec, query, table }: ReturnType<typeof planRead>,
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

export interface ResourceReader {
    read(
        catalog: Catalog,
        selection: ResourceSelection,
        request: ReadRequest,
        cache: CachePolicy,
        signal: AbortSignal,
    ): Promise<AccessResult>;
    readUncached(
        catalog: Catalog,
        selection: ResourceRead,
        signal: AbortSignal,
    ): Promise<ResourceResult>;
    clear(): void;
}

export class ResourceAccess implements ResourceReader {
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

    #lookup(key: string, policy: CachePolicy): CacheEntry | undefined {
        if (policy !== "default") return undefined;
        const entry = this.#cache.peek(key);
        if (!entry || entry.expires > Date.now()) return entry;
        this.#cache.delete(key);

        return undefined;
    }

    #retain(
        key: string,
        current: CacheEntry | undefined,
        policy: CachePolicy,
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
        policy: CachePolicy,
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
        const plan = planRead(resource, route, spec);
        const requestId = this.#nextRequest++;
        const generation = this.#generation;
        const current = this.#lookup(plan.key, policy);

        const { data, content } = await loadPayload(
            plan,
            current?.content,
            signal,
        );

        signal.throwIfAborted();
        this.#retain(
            plan.key,
            current,
            policy,
            generation,
            requestId,
            data,
            content,
        );
        const cached = current !== undefined;

        return {
            data,
            cached,
            provenance: {
                datasetId: selection.datasetId,
                sourceSha256: catalog.summary.sourceSha256,
                provider: resource.provider,
                url: plan.query.url,
                declaredUrl: route.url,
                scope:
                    selection.probeIndex === undefined
                        ? "resource"
                        : "declared-route",
                verificationGroup: resource.verificationGroup,
            },
        };
    }

    async readUncached(
        catalog: Catalog,
        selection: ResourceRead,
        signal: AbortSignal,
    ): Promise<ResourceResult> {
        signal.throwIfAborted();
        const { resource, route } = resolveRoute(catalog, selection);

        if (selection.kind === "range") {
            if (!isByteRoute(route.kind)) {
                throw new DataError(
                    "invalid-selection",
                    "Select a file or range route for a byte read.",
                );
            }
        } else if (selection.kind !== "json" || route.kind !== "json") {
            throw new DataError(
                "invalid-selection",
                "Select a declared JSON route for a JSON read.",
            );
        }

        const plan = planRead(resource, route, selection);
        const { data } = await loadPayload(plan, undefined, signal);
        if (data.kind !== "range" && data.kind !== "json")
            throw new Error(
                "An uncached resource read returned an unexpected kind.",
            );
        const { datasetId, resourceIndex, probeIndex } = selection;

        return {
            ...data,
            datasetId,
            resourceIndex,
            probeIndex,
            sourceSha256: catalog.summary.sourceSha256,
            provider: resource.provider,
            url: route.url,
            verificationGroup: resource.verificationGroup,
        };
    }
}

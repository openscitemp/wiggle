import { createDataLayer } from "./client.ts";
import { downloadExtension } from "../common/download-format.ts";
import { loadDownload } from "./access/download.ts";
import { catalogPath } from "./catalog/cache.ts";
import type {
    Dataset,
    EntrySummary,
    Model,
    Resource,
} from "./catalog/index.ts";
import type { Table } from "./decoders/delimited.ts";
import {
    normalizedRouteUrl,
    resourceRoutes,
    type Route,
} from "./access/routes.ts";
import {
    DataError,
    type AccessPayload,
    type AccessResult,
    type DatasourceFilters,
    type ReadOptions,
    type ReadRequest,
    type ResourceSelection,
} from "./protocol.ts";

export { createDataLayer, type DataLayer } from "./client.ts";
export type { Decoder } from "./decoders/decoder.ts";
export { downloadDecoders } from "./decoders/registry.ts";
export { loadDownload };
export { downloadDecompressors } from "./compression/index.ts";
export type {
    CatalogEntry,
    CatalogSummary,
    Dataset,
    Model,
    Resource,
} from "./catalog/index.ts";
export { DataError, type ReadRequest } from "./protocol.ts";
export type {
    Bounds,
    Feature,
    Features,
    Geometry,
} from "./decoders/geojson.ts";
export type { Table } from "./decoders/delimited.ts";
export {
    coverageValue,
    type Coverage,
    type CoverageAxis,
    type CoverageRange,
} from "./decoders/coveragejson.ts";
export type {
    AccessPayload,
    AccessResult,
    DatasourceFilters,
    EntryPage,
    ReadOptions,
    ReadProvenance,
    ResourceRead,
    ResourceResult,
} from "./protocol.ts";
export type {
    GridMetadata,
    GridSelection,
    GridVariable,
    NumericGrid,
} from "./decoders/zarr.ts";

type Read<T extends ReadRequest> = AccessResult<
    Extract<AccessPayload, { kind: T["kind"] }>
>;

function matchesRead<T extends ReadRequest>(
    result: AccessResult,
    request: T,
): result is Read<T> {
    return result.data.kind === request.kind;
}

type ReadMethod = <T extends ReadRequest>(
    request: T,
    options?: ReadOptions,
) => Promise<Read<T>>;
type DownloadMethod = (
    options?: Pick<ReadOptions, "signal">,
) => Promise<object>;
type AccessRoute = Readonly<{
    kind: Resource["kind"] | NonNullable<Resource["probes"]>[number]["kind"];
    scope: "resource" | "declared-route";
    url: string;
    supports: readonly ReadRequest["kind"][];
    read: ReadMethod;
    download?: DownloadMethod;
}>;

function downloadFor(
    resource: Resource,
    route: Route,
): DownloadMethod | undefined {
    const url = normalizedRouteUrl(route.url);
    const extension =
        downloadExtension(resource, route) ??
        resource.probes
            ?.filter((probe) => normalizedRouteUrl(probe.url) === url)
            .map((probe) => downloadExtension(resource, probe))
            .find((format) => format !== undefined);

    if (!extension || extension === ".zarr") return undefined;

    return (options) => loadDownload(route.url, { ...options, extension });
}

export type ResourceHandle = Readonly<{
    info: Resource;
    routes: readonly AccessRoute[];
    read: ReadMethod;
}>;
export type DatasetHandle = Readonly<{
    kind: "dataset";
    info: Omit<Dataset, "resources">;
    resources: readonly ResourceHandle[];
}>;
export type ModelHandle = Readonly<{
    kind: "model";
    info: Model;
    resolve(
        profile: string,
        input: string,
        signal?: AbortSignal,
    ): Promise<DatasetHandle | undefined>;
}>;
export type DatasetPage = Readonly<{
    entries: readonly EntrySummary[];
    total: number;
    next?: ((signal?: AbortSignal) => Promise<DatasetPage>) | undefined;
}>;
export type CatalogSearch = DatasourceFilters &
    Readonly<{ text?: string; pageSize?: number }>;

/** Opens one verified snapshot. Close the returned reader to release its worker and transient cache. */
export async function openDataCatalog(catalogUrl?: URL, signal?: AbortSignal) {
    const relativeCatalog = import.meta.env.PROD
        ? catalogPath
        : `../../${catalogPath}`;

    const client = createDataLayer(
        catalogUrl ?? new URL(relativeCatalog, import.meta.url),
    );

    let summary;

    try {
        summary = await client.load(signal);
    } catch (error) {
        client.close();
        throw error;
    }

    function resourceHandle(
        info: Resource,
        datasetId: string,
        resourceIndex: number,
    ): ResourceHandle {
        const routes: AccessRoute[] = resourceRoutes(info).map(
            ({ kind, url, supports, probeIndex }) => {
                const selection: ResourceSelection = {
                    datasetId,
                    resourceIndex,
                    probeIndex,
                };

                const download = downloadFor(info, { kind, url });

                return {
                    kind,
                    url,
                    scope:
                        probeIndex === undefined
                            ? "resource"
                            : "declared-route",
                    supports,
                    ...(download ? { download } : {}),
                    read: async <T extends ReadRequest>(
                        request: T,
                        options?: ReadOptions,
                    ) => {
                        const result = await client.access(
                            selection,
                            request,
                            options,
                        );

                        if (!matchesRead(result, request))
                            throw new DataError(
                                "worker",
                                "Datasource worker returned a different representation.",
                            );

                        return result;
                    },
                };
            },
        );

        return {
            info,
            routes,
            async read(request, options) {
                const matches = routes.filter((route) =>
                    route.supports.includes(request.kind),
                );

                const [match] = matches;

                if (!match || matches.length !== 1) {
                    throw new DataError(
                        "invalid-selection",
                        matches.length
                            ? "Select one of this resource's compatible routes."
                            : "This resource has no supported route for the requested representation.",
                    );
                }

                return match.read(request, options);
            },
        };
    }

    async function get(
        id: string,
        signal?: AbortSignal,
    ): Promise<DatasetHandle | ModelHandle | undefined> {
        const record = await client.getEntry(id, signal);
        if (!record) return;

        if (record.kind === "dataset") {
            const { resources, ...info } = record;

            return {
                kind: "dataset",
                info,
                resources: resources.map((resource, index) =>
                    resourceHandle(resource, id, index),
                ),
            };
        }

        return {
            kind: "model",
            info: record,
            async resolve(profile, input, signal) {
                const bindings = record.profiles.find(
                    (item) => item.id === profile,
                )?.bindings;

                const binding =
                    bindings && Object.hasOwn(bindings, input)
                        ? bindings[input]
                        : undefined;

                if (!binding) return;
                const dataset = await get(binding.dataset, signal);

                return dataset?.kind === "dataset" ? dataset : undefined;
            },
        };
    }

    function search(
        { text = "", pageSize = 50, ...filters }: CatalogSearch = {},
        signal?: AbortSignal,
    ): Promise<DatasetPage> {
        async function loadPage(
            offset: number,
            signal?: AbortSignal,
        ): Promise<DatasetPage> {
            const page = await client.searchDatasources(
                text,
                offset,
                pageSize,
                signal,
                filters,
            );

            return {
                ...page,
                next:
                    offset + page.entries.length < page.total
                        ? (signal) =>
                              loadPage(offset + page.entries.length, signal)
                        : undefined,
            };
        }

        return loadPage(0, signal);
    }

    return {
        summary,
        search,
        get,
        facets: client.listDatasourceFacets.bind(client),
        clearCache: client.clearResourceCache.bind(client),
        close: client.close.bind(client),
    };
}

/** Project a table explicitly onto numeric or ISO-date x values and numeric y values. */
export function tableSeries(
    table: Table,
    {
        x,
        y,
        xType = "number",
    }: { x: string; y: string; xType?: "number" | "date" },
) {
    const columnIndex = (name: string) => {
        const index = table.columns.indexOf(name);
        if (index < 0)
            throw new DataError(
                "invalid-selection",
                "Select columns that exist in the table.",
            );

        return index;
    };

    const xIndex = columnIndex(x);
    const yIndex = columnIndex(y);
    const number = (raw: string) =>
        /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(raw.trim())
            ? Number(raw)
            : NaN;

    const parseX = xType === "date" ? date : number;

    function date(raw: string) {
        if (
            !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/u.test(
                raw,
            )
        )
            return NaN;
        const time = Date.parse(raw);

        return Number.isFinite(time) &&
            new Date(time).toISOString().slice(0, 10) === raw.slice(0, 10)
            ? time
            : NaN;
    }

    const points: { x: number; y: number }[] = [];

    for (const row of table.rows) {
        const x = parseX(row[xIndex] ?? "");
        const y = number(row[yIndex] ?? "");
        if (Number.isFinite(x) && Number.isFinite(y)) points.push({ x, y });
    }

    return {
        points,
        omittedRows: table.rows.length - points.length,
        truncated: table.truncated,
    };
}

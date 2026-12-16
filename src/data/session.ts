import {
    cachedCatalog,
    cacheVerifiedCatalog,
    catalogPath,
} from "./catalog/cache.ts";
import {
    catalogLimit,
    parseVerifiedCatalog,
    type Catalog,
} from "./catalog/index.ts";
import { indexDatasources } from "./catalog/search.ts";
import {
    DataError,
    datasourceQueryLimit,
    entryPageLimit,
    type Operation,
    type OperationExecutor,
    type OperationKind,
    type Result,
} from "./protocol.ts";
import { decodeJson } from "./decoders/json.ts";
import { jsonBytes, request } from "./access/transport.ts";
import { ResourceAccess, type ResourceReader } from "./access/index.ts";

function verifiedCatalogUrl(url: string, origin: string): URL {
    const address = URL.parse(url);

    if (
        !address ||
        address.origin !== origin ||
        !address.pathname.endsWith(`/${catalogPath}`) ||
        address.search ||
        address.hash ||
        address.username ||
        address.password
    ) {
        throw new DataError(
            "invalid-selection",
            "Load the verified catalog.json from the application origin.",
        );
    }

    return address;
}

function decodeCatalog(bytes: Uint8Array): Catalog {
    try {
        return parseVerifiedCatalog(decodeJson(bytes));
    } catch (error) {
        throw new DataError(
            "invalid-catalog",
            error instanceof Error
                ? error.message
                : "Invalid verified catalog.",
        );
    }
}

function validYear(year: unknown): boolean {
    return (
        year === undefined ||
        year === "undated" ||
        (typeof year === "number" &&
            Number.isInteger(year) &&
            year >= 1 &&
            year <= 9999)
    );
}

function validatePage(offset: number, limit: number): void {
    if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > entryPageLimit
    ) {
        throw new DataError(
            "invalid-selection",
            `Select a metadata page of 1 to ${entryPageLimit} entries.`,
        );
    }
}

function pageEntries(
    matches: Catalog["entries"],
    offset: number,
    limit: number,
) {
    const entries = matches
        .slice(offset, offset + limit)
        .map(({ id, name, kind, categories }) => ({
            id,
            name,
            kind,
            categories,
        }));

    return { entries, total: matches.length };
}

type OperationHandlers = {
    [K in OperationKind]: (
        operation: Operation<K>,
        signal: AbortSignal,
    ) => Result<K> | Promise<Result<K>>;
};

export class DataSession implements OperationExecutor {
    readonly #origin: string;
    readonly #cacheMetadata: boolean;
    readonly #resources: ResourceReader = new ResourceAccess();
    #catalog?: Catalog;
    #search?: ReturnType<typeof indexDatasources>;
    #url?: string;
    #loading = false;

    constructor(origin: string, cacheMetadata: boolean) {
        this.#origin = origin;
        this.#cacheMetadata = cacheMetadata;
    }

    async #load(url: string, signal: AbortSignal): Promise<Result<"load">> {
        const address = verifiedCatalogUrl(url, this.#origin);
        if (this.#loading)
            throw new DataError(
                "capacity",
                "The verified catalog is already loading.",
            );

        if (this.#catalog) {
            if (this.#url !== address.href)
                throw new DataError(
                    "invalid-selection",
                    "Open another data session to change catalogs.",
                );

            return this.#catalog.summary;
        }

        this.#loading = true;

        try {
            let cached = false;
            const response = await request(address.href, signal, {
                mode: "same-origin",
                redirect: "error",
                cache: "no-cache",
            }).catch(async (error: unknown) => {
                if (
                    !this.#cacheMetadata ||
                    !(error instanceof DataError) ||
                    error.code !== "network"
                )
                    throw error;
                const fallback = await cachedCatalog(address.href)?.catch(
                    () => undefined,
                );

                if (!fallback) throw error;
                cached = true;

                return fallback;
            });

            const bytes = await jsonBytes(response, catalogLimit, signal);
            const catalog = decodeCatalog(bytes);
            signal.throwIfAborted();
            this.#url = address.href;
            this.#catalog = catalog;

            if (this.#cacheMetadata && !cached) {
                await cacheVerifiedCatalog(address.href, bytes).catch(
                    (error: unknown) =>
                        console.warn("Datasource metadata cache failed", error),
                );
            }

            return catalog.summary;
        } finally {
            this.#loading = false;
        }
    }

    #metadata(catalog: Catalog, operation: Operation<"page" | "datasources">) {
        const { offset, limit } = operation;
        validatePage(offset, limit);
        if (operation.kind === "page")
            return pageEntries(catalog.entries, offset, limit);

        if (operation.query.length > datasourceQueryLimit) {
            throw new DataError(
                "invalid-selection",
                `Use at most ${datasourceQueryLimit} characters to search.`,
            );
        }

        if (!validYear(operation.filters?.year))
            throw new DataError("invalid-selection", "Select a catalog year.");
        const matches = this.#datasources(catalog).search(
            operation.query,
            operation.filters,
        );

        return pageEntries(matches, offset, limit);
    }

    #datasources(catalog: Catalog) {
        return (this.#search ??= indexDatasources(catalog.entries));
    }

    #loadedCatalog(): Catalog {
        if (!this.#catalog)
            throw new DataError(
                "invalid-selection",
                "Load the verified catalog first.",
            );

        return this.#catalog;
    }

    readonly #handlers: OperationHandlers = {
        load: ({ url }, signal) => this.#load(url, signal),
        entry: ({ entryId }) => this.#loadedCatalog().byId.get(entryId),
        datasourceFacets: () => this.#datasources(this.#loadedCatalog()).facets,
        page: (operation) => this.#metadata(this.#loadedCatalog(), operation),
        datasources: (operation) =>
            this.#metadata(this.#loadedCatalog(), operation),
        read: ({ selection }, signal) =>
            this.#resources.readUncached(
                this.#loadedCatalog(),
                selection,
                signal,
            ),
        access: ({ selection, request, cache }, signal) =>
            this.#resources.read(
                this.#loadedCatalog(),
                selection,
                request,
                cache,
                signal,
            ),
        clearResourceCache: () => {
            this.#loadedCatalog();
            this.#resources.clear();

            return undefined;
        },
    };

    async execute<K extends OperationKind>(
        operation: Operation<K>,
        signal: AbortSignal,
    ): Promise<Result<K>> {
        signal.throwIfAborted();
        const kind: K = operation.kind;

        return this.#handlers[kind](operation, signal);
    }
}

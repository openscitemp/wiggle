import type { CatalogEntry, CatalogSummary } from "./catalog.ts";
import {
    DataError,
    requestLimit,
    requestTimeoutMs,
    type Command,
    type DatasourceFacets,
    type DatasourceFilters,
    type EntryPage,
    type Operation,
    type Reply,
    type ResourceRead,
    type ResourceResult,
    type ResourceSelection,
    type Result,
} from "./protocol.ts";
import type {
    AccessResult,
    ReadOptions,
    ReadRequest,
} from "./resource-access.ts";

export type {
    CatalogEntry,
    CatalogSummary,
    Dataset,
    Resource,
} from "./catalog.ts";
export type {
    DatasourceFilters,
    EntryPage,
    ResourceRead,
    ResourceResult,
} from "./protocol.ts";

type Job = Readonly<{
    success(value: Result): void;
    fail(reason: unknown): void;
}>;

export function createDataLayer(catalogUrl: URL) {
    const url = catalogUrl.href;
    const pending = new Map<number, Job>();
    let worker: Worker | undefined;
    let closed: DataError | undefined;
    let nextId = 0;

    function close(
        error = new DataError("aborted", "Datasource session closed."),
    ): void {
        closed ??= error;
        worker?.terminate();
        worker = undefined;
        for (const job of pending.values()) job.fail(closed);
    }

    function openWorker(): Worker {
        const thread = new Worker(new URL("./worker.ts", import.meta.url), {
            type: "module",
        });

        thread.addEventListener("message", ({ data }: MessageEvent<Reply>) => {
            const job = pending.get(data.id);
            if (data.ok) job?.success(data.value);
            else job?.fail(new DataError(data.code, data.message));
        });
        thread.addEventListener("error", (event) =>
            close(
                new DataError(
                    "worker",
                    event.message || "Datasource worker failed.",
                ),
            ),
        );
        thread.addEventListener("messageerror", () =>
            close(
                new DataError(
                    "worker",
                    "Datasource worker sent an invalid response.",
                ),
            ),
        );

        return thread;
    }

    async function call<T extends Result>(
        operation: Operation,
        signal?: AbortSignal,
    ): Promise<T> {
        signal?.throwIfAborted();
        if (closed) throw closed;
        if (pending.size >= requestLimit)
            throw new DataError(
                "capacity",
                "Datasource worker is at capacity.",
            );
        const thread = (worker ??= openWorker());
        const id = nextId++;

        return new Promise((resolve, reject) => {
            function cleanup() {
                pending.delete(id);
                clearTimeout(timer);
                signal?.removeEventListener("abort", cancelled);
            }

            function fail(error: unknown) {
                cleanup();
                // Callers can abort with any reason, which the client forwards unchanged.
                // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
                reject(error);
            }

            function cancel(error: unknown) {
                fail(error);
                thread.postMessage({ id, kind: "cancel" } satisfies Command);
            }

            function cancelled() {
                cancel(signal?.reason);
            }

            const timer = setTimeout(
                () =>
                    cancel(
                        new DataError(
                            "timeout",
                            "Datasource request timed out.",
                        ),
                    ),
                requestTimeoutMs,
            );

            pending.set(id, {
                success: (value) => {
                    cleanup();
                    resolve(value as T);
                },
                fail,
            });
            signal?.addEventListener("abort", cancelled, { once: true });

            try {
                thread.postMessage({ id, ...operation } satisfies Command);
            } catch (error) {
                fail(error);
            }
        });
    }

    return {
        load: (signal?: AbortSignal) =>
            call<CatalogSummary>({ kind: "load", url }, signal),
        getEntry: (entryId: string, signal?: AbortSignal) =>
            call<CatalogEntry | undefined>({ kind: "entry", entryId }, signal),
        listEntries: (offset = 0, limit = 50, signal?: AbortSignal) =>
            call<EntryPage>({ kind: "page", offset, limit }, signal),
        listDatasourceFacets: (signal?: AbortSignal) =>
            call<DatasourceFacets>({ kind: "datasourceFacets" }, signal),
        searchDatasources: (
            query: string,
            offset = 0,
            limit = 50,
            signal?: AbortSignal,
            filters?: DatasourceFilters,
        ) =>
            call<EntryPage>(
                { kind: "datasources", query, offset, limit, filters },
                signal,
            ),
        read: (selection: ResourceRead, signal?: AbortSignal) =>
            call<ResourceResult>({ kind: "read", selection }, signal),
        access: (
            selection: ResourceSelection,
            request: ReadRequest,
            { cache = "default", signal }: ReadOptions = {},
        ) =>
            call<AccessResult>(
                { kind: "access", selection, request, cache },
                signal,
            ),
        clearResourceCache: (signal?: AbortSignal) =>
            call<undefined>({ kind: "clearResourceCache" }, signal),
        close: () => close(),
    };
}

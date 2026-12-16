import {
    DataError,
    replyMatches,
    requestLimit,
    requestTimeoutMs,
    type Command,
    type DatasourceFilters,
    type EntryPage,
    type Operation,
    type OperationKind,
    type ReadOptions,
    type ReadRequest,
    type Reply,
    type ResourceRead,
    type ResourceSelection,
    type Result,
} from "./protocol.ts";

export interface DataLayer {
    load(signal?: AbortSignal): Promise<Result<"load">>;
    getEntry(entryId: string, signal?: AbortSignal): Promise<Result<"entry">>;
    listEntries(
        offset?: number,
        limit?: number,
        signal?: AbortSignal,
    ): Promise<EntryPage>;
    listDatasourceFacets(
        signal?: AbortSignal,
    ): Promise<Result<"datasourceFacets">>;
    searchDatasources(
        query: string,
        offset?: number,
        limit?: number,
        signal?: AbortSignal,
        filters?: DatasourceFilters,
    ): Promise<EntryPage>;
    read(
        selection: ResourceRead,
        signal?: AbortSignal,
    ): Promise<Result<"read">>;
    access(
        selection: ResourceSelection,
        request: ReadRequest,
        options?: ReadOptions,
    ): Promise<Result<"access">>;
    clearResourceCache(
        signal?: AbortSignal,
    ): Promise<Result<"clearResourceCache">>;
    close(): void;
}

type Job = Readonly<{
    reply(value: Reply): void;
    fail(reason: unknown): void;
}>;

class BrowserDataLayer implements DataLayer {
    readonly #url: string;
    readonly #pending = new Map<number, Job>();
    #worker: Worker | undefined;
    #closed: DataError | undefined;
    #nextId = 0;

    constructor(catalogUrl: URL) {
        this.#url = catalogUrl.href;
    }

    #close(
        error = new DataError("aborted", "Datasource session closed."),
    ): void {
        this.#closed ??= error;
        this.#worker?.terminate();
        this.#worker = undefined;
        for (const job of this.#pending.values()) job.fail(this.#closed);
    }

    #openWorker(): Worker {
        const thread = new Worker(
            new URL("../workers/data-worker.ts", import.meta.url),
            { type: "module" },
        );

        thread.addEventListener("message", ({ data }: MessageEvent<Reply>) =>
            this.#pending.get(data.id)?.reply(data),
        );
        thread.addEventListener("error", (event) =>
            this.#close(
                new DataError(
                    "worker",
                    event.message || "Datasource worker failed.",
                ),
            ),
        );
        thread.addEventListener("messageerror", () =>
            this.#close(
                new DataError(
                    "worker",
                    "Datasource worker sent an invalid response.",
                ),
            ),
        );

        return thread;
    }

    async #call<K extends OperationKind>(
        operation: Operation & { kind: K },
        signal?: AbortSignal,
    ): Promise<Result<K>> {
        signal?.throwIfAborted();
        if (this.#closed) throw this.#closed;
        if (this.#pending.size >= requestLimit)
            throw new DataError(
                "capacity",
                "Datasource worker is at capacity.",
            );
        const thread = (this.#worker ??= this.#openWorker());
        const id = this.#nextId++;
        const pending = this.#pending;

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
                reply: (reply) => {
                    if (!replyMatches(reply, operation.kind))
                        return fail(
                            new DataError(
                                "worker",
                                "Datasource worker replied to a different operation.",
                            ),
                        );
                    if (!reply.ok)
                        return fail(new DataError(reply.code, reply.message));
                    cleanup();
                    resolve(reply.value);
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

    readonly load = (signal?: AbortSignal) =>
        this.#call({ kind: "load", url: this.#url }, signal);

    readonly getEntry = (entryId: string, signal?: AbortSignal) =>
        this.#call({ kind: "entry", entryId }, signal);

    readonly listEntries = (offset = 0, limit = 50, signal?: AbortSignal) =>
        this.#call({ kind: "page", offset, limit }, signal);

    readonly listDatasourceFacets = (signal?: AbortSignal) =>
        this.#call({ kind: "datasourceFacets" }, signal);

    readonly searchDatasources = (
        query: string,
        offset = 0,
        limit = 50,
        signal?: AbortSignal,
        filters?: DatasourceFilters,
    ) =>
        this.#call(
            { kind: "datasources", query, offset, limit, filters },
            signal,
        );

    readonly read = (selection: ResourceRead, signal?: AbortSignal) =>
        this.#call({ kind: "read", selection }, signal);

    readonly access = (
        selection: ResourceSelection,
        request: ReadRequest,
        { cache = "default", signal }: ReadOptions = {},
    ) => this.#call({ kind: "access", selection, request, cache }, signal);

    readonly clearResourceCache = (signal?: AbortSignal) =>
        this.#call({ kind: "clearResourceCache" }, signal);

    readonly close = () => this.#close();
}

export function createDataLayer(catalogUrl: URL): DataLayer {
    return new BrowserDataLayer(catalogUrl);
}

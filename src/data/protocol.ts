import type {
    CatalogEntry,
    CatalogSummary,
    EntrySummary,
} from "./catalog/index.ts";
import type { Coverage } from "./decoders/coveragejson.ts";
import type { Table } from "./decoders/delimited.ts";
import type { Bounds, Features } from "./decoders/geojson.ts";
import type {
    GridMetadata,
    GridSelection,
    NumericGrid,
} from "./decoders/zarr.ts";

export const resourceLimit = 1024 * 1024;
export const requestLimit = 4;
export const requestTimeoutMs = 15_000;
export const entryPageLimit = 100;
export const datasourceQueryLimit = 120;

export function isIndex(value: unknown): value is number {
    return (
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    );
}

export type ReadRequest =
    | Readonly<{ kind: "range"; first: number; last: number }>
    | Readonly<{ kind: "json" }>
    | Readonly<{ kind: "features"; bounds?: Bounds; limit?: number }>
    | Readonly<{ kind: "coverage"; bounds?: Bounds }>
    | Readonly<{ kind: "grid-metadata" }>
    | (Readonly<{ kind: "grid" }> & GridSelection)
    | Readonly<{ kind: "table"; maxBytes?: number; maxRows?: number }>;

export type ResourceSelection = Readonly<{
    datasetId: string;
    resourceIndex: number;
    probeIndex?: number | undefined;
}>;
export type CachePolicy = "default" | "reload" | "none";
export type ReadOptions = Readonly<{
    cache?: CachePolicy;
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
export type AccessResult<Payload extends AccessPayload = AccessPayload> =
    Readonly<{
        data: Payload;
        provenance: ReadProvenance;
        cached: boolean;
    }>;
export type ResourceRead = ResourceSelection &
    Extract<ReadRequest, { kind: "range" | "json" }>;
export type ResourceResult = ResourceSelection &
    Pick<
        ReadProvenance,
        "sourceSha256" | "provider" | "url" | "verificationGroup"
    > &
    Extract<AccessPayload, { kind: "range" | "json" }>;
export type EntryPage = Readonly<{
    entries: readonly EntrySummary[];
    total: number;
}>;
export type DatasourceFilters = Readonly<{
    subject?: string;
    institution?: string;
    year?: number | "undated" | undefined;
    format?: string;
    representation?: ReadRequest["kind"];
}>;
export type DatasourceFacets = Readonly<{
    subjects: readonly string[];
    institutions: readonly string[];
    years: readonly number[];
    hasUndated: boolean;
    formats: readonly string[];
    representations: readonly Readonly<{
        kind: ReadRequest["kind"];
        datasets: number;
    }>[];
}>;
type Operations = {
    load: [input: { url: string }, output: CatalogSummary];
    entry: [input: { entryId: string }, output: CatalogEntry | undefined];
    page: [input: { offset: number; limit: number }, output: EntryPage];
    datasourceFacets: [input: Record<never, never>, output: DatasourceFacets];
    datasources: [
        input: {
            query: string;
            offset: number;
            limit: number;
            filters?: DatasourceFilters | undefined;
        },
        output: EntryPage,
    ];
    access: [
        input: {
            selection: ResourceSelection;
            request: ReadRequest;
            cache: CachePolicy;
        },
        output: AccessResult,
    ];
    read: [input: { selection: ResourceRead }, output: ResourceResult];
    clearResourceCache: [input: Record<never, never>, output: undefined];
};
export type OperationKind = keyof Operations;
type OperationByKind = {
    [K in OperationKind]: Readonly<{ kind: K } & Operations[K][0]>;
};
export type Operation<K extends OperationKind = OperationKind> =
    OperationByKind[K];
export type Result<K extends OperationKind = OperationKind> = Operations[K][1];

export interface OperationExecutor {
    execute<K extends OperationKind>(
        operation: Operation<K>,
        signal: AbortSignal,
    ): Promise<Result<K>>;
}

export type Command = Readonly<{ id: number }> &
    (Operation | Readonly<{ kind: "cancel" }>);
export type ErrorCode =
    | "aborted"
    | "timeout"
    | "network"
    | "http"
    | "invalid-catalog"
    | "invalid-selection"
    | "unsupported-response"
    | "byte-limit"
    | "capacity"
    | "worker";
export type ReplyFor<K extends OperationKind> = Readonly<{
    id: number;
    kind: K;
}> &
    (
        | Readonly<{ ok: true; value: Result<K> }>
        | Readonly<{ ok: false; code: ErrorCode; message: string }>
    );
export type Reply = { [K in OperationKind]: ReplyFor<K> }[OperationKind];

export function replyMatches<K extends OperationKind>(
    reply: Reply,
    kind: K,
): reply is Reply & ReplyFor<K> {
    return reply.kind === kind;
}

export class DataError extends Error {
    readonly code: ErrorCode;

    constructor(code: ErrorCode, message: string) {
        super(message);
        this.name = "DataError";
        this.code = code;
    }
}

export function operationError(error: unknown): DataError {
    if (error instanceof DataError) return error;
    if (error instanceof DOMException && error.name === "TimeoutError")
        return new DataError("timeout", "Datasource request timed out.");
    if (error instanceof DOMException && error.name === "AbortError")
        return new DataError("aborted", "Datasource request was cancelled.");

    return new DataError(
        "worker",
        error instanceof Error ? error.message : "Datasource request failed.",
    );
}

import type { CatalogEntry, CatalogSummary, EntrySummary } from "./catalog.ts";
import type {
    AccessResult,
    ReadOptions,
    ReadRequest,
} from "./resource-access.ts";

export const catalogLimit = 32 * 1024 * 1024;
export const resourceLimit = 1024 * 1024;
export const requestLimit = 4;
export const requestTimeoutMs = 15_000;
export const entryPageLimit = 100;
export const datasourceQueryLimit = 120;

export type ResourceSelection = Readonly<{
    datasetId: string;
    resourceIndex: number;
    probeIndex?: number | undefined;
}>;
export type ResourceRead = ResourceSelection &
    (
        | Readonly<{ kind: "range"; first: number; last: number }>
        | Readonly<{ kind: "json" }>
    );
type ReadProvenance = ResourceSelection &
    Readonly<{
        sourceSha256: string;
        provider: string;
        url: string;
        verificationGroup?: string | undefined;
    }>;
export type ResourceResult = ReadProvenance &
    (
        | Readonly<{
              kind: "range";
              bytes: Uint8Array<ArrayBuffer>;
              first: number;
              last: number;
          }>
        | Readonly<{ kind: "json"; value: unknown }>
    );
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
export type Operation =
    | Readonly<{ kind: "load"; url: string }>
    | Readonly<{ kind: "entry"; entryId: string }>
    | Readonly<{ kind: "page"; offset: number; limit: number }>
    | Readonly<{ kind: "datasourceFacets" }>
    | Readonly<{
          kind: "datasources";
          query: string;
          offset: number;
          limit: number;
          filters?: DatasourceFilters | undefined;
      }>
    | Readonly<{
          kind: "access";
          selection: ResourceSelection;
          request: ReadRequest;
          cache: NonNullable<ReadOptions["cache"]>;
      }>
    | Readonly<{ kind: "clearResourceCache" }>
    | Readonly<{ kind: "read"; selection: ResourceRead }>;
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
export type Result =
    | CatalogSummary
    | CatalogEntry
    | EntryPage
    | DatasourceFacets
    | ResourceResult
    | AccessResult
    | undefined;
export type Reply = Readonly<{ id: number }> &
    (
        | Readonly<{ ok: true; value: Result }>
        | Readonly<{ ok: false; code: ErrorCode; message: string }>
    );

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

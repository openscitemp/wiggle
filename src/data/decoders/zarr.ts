import {
    openStore,
    type ChunkRef,
    type Georef,
    type Handle,
    type VariableInfo,
    type WindowPlan,
    type WindowRequest,
} from "@fieldglass/wasm/full";
import type { Bounds } from "./geojson.ts";
import { DataError } from "../protocol.ts";
import { readBody, request } from "../access/transport.ts";
import type { Decoder } from "./decoder.ts";
import { initializeFieldglass } from "./fieldglass.ts";
import { decodeJson } from "./json.ts";

export type GridSelection = Readonly<{
    variable: string;
    bounds: Bounds;
    indices: Readonly<Record<string, number>>;
}>;
/** @public */
export type GridVariable = Readonly<{
    name: string;
    units: string | null;
    latitudeAxis: string;
    longitudeAxis: string;
    dimensions: readonly Readonly<{ name: string; length: number }>[];
}>;
export type GridMetadata = Readonly<{ variables: readonly GridVariable[] }>;
/** Native row-major grid. Bounds describe cell centres and mask entries are 1 for present cells. */
export type NumericGrid = Readonly<{
    variable: string;
    indices: Readonly<Record<string, number>>;
    units: string | null;
    rows: number;
    columns: number;
    bounds: Bounds;
    georef: Georef;
    values: Float64Array<ArrayBuffer>;
    mask: Uint8Array<ArrayBuffer>;
}>;
type Bytes = Uint8Array<ArrayBuffer>;
type ChunkLayout = Readonly<{
    shape: readonly number[];
    chunk: readonly number[];
    width: number;
    bytes: number;
    codec: "raw" | "lz4";
    separator: "." | "/";
    integer64: boolean;
}>;

const metadataLimit = 512 * 1024;
const decodedLimit = 8 * 1024 * 1024;
const encodedLimit = 4 * 1024 * 1024;
const chunkLimit = 2 * 1024 * 1024;
const objectLimit = 32;
const cellLimit = 65_536;
const planningLimit = 16_384;

function unsupported(message: string): never {
    throw new DataError("unsupported-response", message);
}

function record(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function safeKey(key: string): boolean {
    return (
        key.length <= 512 &&
        key
            .split("/")
            .every(
                (part) =>
                    /^[\w.-]+$/u.test(part) && part !== "." && part !== "..",
            )
    );
}

function dimensions(value: unknown): value is number[] {
    return (
        Array.isArray(value) &&
        value.length > 0 &&
        value.length <= 8 &&
        value.every((size) => Number.isSafeInteger(size) && size > 0)
    );
}

function consolidatedEntries(bytes: Bytes): Record<string, unknown> {
    let document: Record<string, unknown> | undefined;

    try {
        document = record(decodeJson(bytes));
    } catch {
        unsupported("The Zarr metadata is not valid UTF-8 JSON.");
    }

    const entries = record(document?.metadata);
    if (document?.zarr_consolidated_format !== 1 || !v2Entries(entries))
        unsupported("Expected a bounded consolidated Zarr v2 group.");

    return entries;
}

function v2Entries(
    entries: Record<string, unknown> | undefined,
): entries is Record<string, unknown> {
    return (
        !!entries &&
        Object.keys(entries).length <= 1_024 &&
        record(entries[".zgroup"])?.zarr_format === 2
    );
}

function chunkLayouts(bytes: Bytes): ReadonlyMap<string, ChunkLayout> {
    const layouts = new Map<string, ChunkLayout>();

    for (const [key, description] of Object.entries(
        consolidatedEntries(bytes),
    )) {
        if (!safeKey(key))
            unsupported("The Zarr metadata contains an invalid object key.");
        if (!key.endsWith("/.zarray")) continue;
        const layout = chunkLayout(description);
        if (layout) layouts.set(key.slice(0, -"/.zarray".length), layout);
    }

    return layouts;
}

function arrayDimensions(array: Record<string, unknown>) {
    const { zarr_format, order, filters, shape, chunks } = array;
    if (zarr_format !== 2 || order !== "C" || filters != null) return undefined;
    if (
        !dimensions(shape) ||
        !dimensions(chunks) ||
        shape.length !== chunks.length
    )
        return undefined;

    return { shape, chunk: chunks };
}

function chunkCodec(value: unknown): ChunkLayout["codec"] | undefined {
    if (value === null) return "raw";
    const compressor = record(value);
    if (
        compressor?.id === "blosc" &&
        compressor.cname === "lz4" &&
        (compressor.shuffle === 0 || compressor.shuffle === 1)
    )
        return "lz4";

    return undefined;
}

function chunkLayout(description: unknown): ChunkLayout | undefined {
    const array = record(description);
    if (!array) return;
    const axes = arrayDimensions(array);
    const dtype = chunkDataType(array.dtype);
    const separator = array.dimension_separator ?? ".";
    const codec = chunkCodec(array.compressor);
    if (!axes || !dtype || !codec || (separator !== "." && separator !== "/"))
        return;

    return sizedLayout(axes, dtype, codec, separator);
}

function chunkDataType(raw: unknown): string | undefined {
    return typeof raw === "string" &&
        /^(?:[<>](?:[iu][248]|f[48])|\|[iu]1)$/u.test(raw)
        ? raw
        : undefined;
}

function sizedLayout(
    axes: { shape: number[]; chunk: number[] },
    dtype: string,
    codec: ChunkLayout["codec"],
    separator: ChunkLayout["separator"],
): ChunkLayout | undefined {
    const width = Number(dtype.at(-1));
    const bytes = axes.chunk.reduce((size, axis) => size * axis, width);
    if (!Number.isSafeInteger(bytes) || bytes > chunkLimit) return;

    return {
        ...axes,
        width,
        bytes,
        codec,
        separator,
        integer64: /[iu]8$/u.test(dtype),
    };
}

function bloscFormat(header: DataView, layout: ChunkLayout): boolean {
    const flags = header.getUint8(2);

    return (
        header.getUint8(0) === 2 &&
        header.getUint8(1) === 1 &&
        flags >> 5 === 1 &&
        (flags & 0x1c) === 0 &&
        header.getUint8(3) === layout.width &&
        header.getUint32(4, true) === layout.bytes
    );
}

function bloscBlock(header: DataView, layout: ChunkLayout): boolean {
    const size = header.getUint32(8, true);

    return (
        size >= layout.width &&
        size <= layout.bytes &&
        size % layout.width === 0
    );
}

function validateChunk(bytes: Bytes, layout: ChunkLayout): void {
    if (layout.codec === "raw") {
        if (bytes.byteLength !== layout.bytes)
            unsupported(
                "The uncompressed Zarr chunk length does not match its layout.",
            );

        return;
    }

    if (bytes.byteLength < 16)
        unsupported("The Blosc chunk has no complete header.");
    const header = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
    );

    if (
        !bloscFormat(header, layout) ||
        !bloscBlock(header, layout) ||
        header.getUint32(12, true) !== bytes.byteLength
    ) {
        unsupported(
            "The Blosc/LZ4 chunk header does not match its bounded layout.",
        );
    }
}

function checkedChunk(
    reference: ChunkRef,
    layouts: ReadonlyMap<string, ChunkLayout>,
) {
    const layout = layouts.get(reference.array);
    if (!layout) return;
    const validIndex =
        reference.index.length === layout.chunk.length &&
        reference.index.every(
            (index, axis) =>
                Number.isSafeInteger(index) &&
                index >= 0 &&
                index < chunksAlong(layout, axis),
        );

    if (
        !validIndex ||
        !safeKey(reference.key) ||
        reference.key !==
            `${reference.array}/${reference.index.join(layout.separator)}`
    )
        return;

    return { key: reference.key, layout };
}

function chunksAlong(layout: ChunkLayout, axis: number): number {
    return Math.ceil(
        (layout.shape[axis] ?? 0) / (layout.chunk[axis] ?? Infinity),
    );
}

function objectUrl(root: URL, key: string): URL {
    const url = new URL(key, root);

    if (
        !safeKey(key) ||
        url.origin !== root.origin ||
        !url.pathname.startsWith(root.pathname)
    ) {
        unsupported("The Zarr object key escapes its declared store.");
    }

    return url;
}

function validateObjectResponse(response: Response): void {
    if (
        response.status === 200 &&
        !/^(?:text\/html|application\/problem\+json)/iu.test(
            response.headers.get("content-type") ?? "",
        )
    )
        return;
    void response.body?.cancel().catch(() => {});
    unsupported("The Zarr endpoint did not return an object.");
}

class WindowObjects {
    readonly entries = new Map<string, Bytes | null>();
    #encoded = 0;
    #decoded = 0;
    #root: URL;
    #signal: AbortSignal;

    constructor(root: URL, signal: AbortSignal) {
        this.#root = root;
        this.#signal = signal;
    }

    async #fetch(
        key: string,
        limit: number,
        missing = false,
    ): Promise<Bytes | null> {
        const url = objectUrl(this.#root, key);
        const budget = Math.min(limit, encodedLimit - this.#encoded);
        if (budget < 1)
            throw new DataError(
                "byte-limit",
                "The selected Zarr window exceeds its transfer budget.",
            );
        const response = await request(
            url.href,
            this.#signal,
            { cache: "no-store", redirect: "error" },
            missing,
        );

        if (missing && response.status === 404) {
            void response.body?.cancel().catch(() => {});

            return null;
        }

        validateObjectResponse(response);
        const bytes = await readBody(response, budget, this.#signal);
        this.#encoded += bytes.byteLength;

        return bytes;
    }

    async metadata(): Promise<ReadonlyMap<string, ChunkLayout>> {
        const bytes = await this.#fetch(".zmetadata", metadataLimit);
        if (!bytes) unsupported("The Zarr store has no metadata.");
        const layouts = chunkLayouts(bytes);
        this.entries.set(".zmetadata", bytes);

        return layouts;
    }

    async load(
        references: readonly ChunkRef[],
        layouts: ReadonlyMap<string, ChunkLayout>,
        missing: boolean,
    ): Promise<void> {
        const pending = new Map<string, ChunkLayout>();

        for (const reference of references) {
            const chunk = checkedChunk(reference, layouts);
            if (!chunk)
                unsupported(
                    "The selected Zarr variable requires an unsupported chunk layout or codec.",
                );
            if (!this.entries.has(chunk.key))
                pending.set(chunk.key, chunk.layout);
        }

        this.#reserve(pending);

        for (const [key, layout] of pending) {
            const bytes = await this.#fetch(
                key,
                layout.bytes + (layout.codec === "raw" ? 0 : 16),
                missing,
            );

            if (bytes) validateChunk(bytes, layout);
            this.entries.set(key, bytes);
        }
    }

    #reserve(pending: ReadonlyMap<string, ChunkLayout>): void {
        const required = [...pending.values()].reduce(
            (sum, layout) => sum + layout.bytes,
            this.#decoded,
        );

        if (
            this.entries.size + pending.size > objectLimit ||
            required > decodedLimit
        ) {
            throw new DataError(
                "byte-limit",
                "The selected Zarr window exceeds its object or decoded byte budget.",
            );
        }

        this.#decoded = required;
    }
}

function geographicAxes(variable: VariableInfo, layout: ChunkLayout) {
    const { detectedYDim: yDim, detectedXDim: xDim, dims } = variable;
    if (
        xDim === null ||
        yDim === null ||
        xDim === yDim ||
        dims.length !== layout.shape.length
    )
        return;
    const latitude = dims[yDim];
    const longitude = dims[xDim];
    if (
        !latitude ||
        !longitude ||
        !dims.every(({ length }, index) => length === layout.shape[index])
    )
        return;

    return { latitude, longitude, xDim, yDim };
}

function coordinateBudget(
    variable: VariableInfo,
    axes: NonNullable<ReturnType<typeof geographicAxes>>,
    layouts: ReadonlyMap<string, ChunkLayout>,
): boolean {
    const parent = variable.name.slice(0, variable.name.lastIndexOf("/") + 1);
    let coordinates = 0;
    let bytes = 0;

    for (const axis of variable.dims) {
        const layout =
            layouts.get(parent + axis.name) ?? layouts.get(axis.name);

        if (
            !axisLayout(
                layout,
                axis.length,
                axis === axes.latitude || axis === axes.longitude,
            )
        )
            return false;
        const count = chunksAlong(layout, 0);
        coordinates += count;
        bytes += count * layout.bytes;
    }

    return coordinates < objectLimit && bytes < decodedLimit;
}

function axisLayout(
    layout: ChunkLayout | undefined,
    length: number,
    geographic: boolean,
): layout is ChunkLayout {
    return (
        !!layout &&
        layout.shape.length === 1 &&
        layout.shape[0] === length &&
        (!geographic || !layout.integer64)
    );
}

function geographicVariable(
    variable: VariableInfo,
    layouts: ReadonlyMap<string, ChunkLayout>,
): GridVariable | undefined {
    const layout = layouts.get(variable.name);
    if (!layout || layout.integer64) return;
    const axes = geographicAxes(variable, layout);
    if (!axes) return;
    // Bound the native plan before Fieldglass enumerates the requested chunks.
    if (
        chunksAlong(layout, axes.yDim) * chunksAlong(layout, axes.xDim) >
        planningLimit
    )
        return;
    if (!coordinateBudget(variable, axes, layouts)) return;

    return {
        name: variable.name,
        units: variable.units,
        latitudeAxis: axes.latitude.name,
        longitudeAxis: axes.longitude.name,
        dimensions: variable.dims.map(({ name, length }) => ({ name, length })),
    };
}

function windowBounds(bounds: Bounds): WindowRequest["bounds"] {
    if (
        !Array.isArray(bounds) ||
        bounds.length !== 4 ||
        !bounds.every(Number.isFinite)
    ) {
        throw new DataError(
            "invalid-selection",
            "Select a finite geographic grid box.",
        );
    }

    const [west, south, east, north] = bounds;

    if (!validSpan(west, east, 180) || !validSpan(south, north, 90)) {
        throw new DataError(
            "invalid-selection",
            "Select a geographic rectangle within ±180° longitude and ±90° latitude.",
        );
    }

    return [south, north, west, east];
}

function validSpan(start: number, end: number, max: number): boolean {
    return start >= -max && end <= max && start < end;
}

function selectedIndex(
    axis: VariableInfo["dims"][number],
    indices: GridSelection["indices"],
): number {
    const selected = Object.hasOwn(indices, axis.name)
        ? indices[axis.name]
        : axis.length === 1
          ? 0
          : NaN;

    if (
        selected === undefined ||
        !Number.isSafeInteger(selected) ||
        selected < 0 ||
        selected >= axis.length
    ) {
        throw new DataError(
            "invalid-selection",
            `Choose an index from 0 to ${axis.length - 1} for ${axis.name}.`,
        );
    }

    return selected;
}

function selectionFor(
    variable: VariableInfo,
    selection: GridSelection,
): WindowRequest {
    const { bounds, indices } = selection;
    const box = windowBounds(bounds);
    const { detectedXDim: xDim, detectedYDim: yDim } = variable;
    if (xDim === null || yDim === null)
        unsupported("The Zarr variable has no geographic dimensions.");
    const axes = new Set(
        variable.dims
            .filter((_, index) => index !== xDim && index !== yDim)
            .map((axis) => axis.name),
    );

    if (
        !record(indices) ||
        Object.keys(indices).some((name) => !axes.has(name))
    ) {
        throw new DataError(
            "invalid-selection",
            "Use named indices for the variable's non-geographic dimensions.",
        );
    }

    const sliceIndices = variable.dims.map((axis, index) =>
        index === xDim || index === yDim ? 0 : selectedIndex(axis, indices),
    );

    return { variable: variable.index, xDim, yDim, bounds: box, sliceIndices };
}

function withStore<T>(objects: WindowObjects, read: (handle: Handle) => T): T {
    const handle = openStore(objects.entries);

    try {
        return read(handle);
    } finally {
        handle.close();
    }
}

function availableVariables(
    handle: Handle,
    layouts: ReadonlyMap<string, ChunkLayout>,
): GridMetadata {
    return {
        variables: handle.variables().flatMap((variable) => {
            const info = geographicVariable(variable, layouts);
            if (!info) return [];
            const coordinates = handle.coordinateChunks(variable.index);

            return coordinates?.length &&
                coordinates.every((chunk) => checkedChunk(chunk, layouts))
                ? [info]
                : [];
        }),
    };
}

function validatePlan(plan: WindowPlan, variable: string): readonly ChunkRef[] {
    if (!plan.chunks?.length || !unshardedWindow(plan)) {
        unsupported(
            "Choose a window containing at least two latitude and longitude cells in an unsharded array.",
        );
    }

    if (plan.ni * plan.nj > cellLimit)
        throw new DataError(
            "byte-limit",
            "The selected Zarr window exceeds 65,536 cells.",
        );
    if (plan.chunks.some((chunk) => chunk.array !== variable))
        unsupported(
            "The Zarr window plan did not match the selected variable.",
        );

    return plan.chunks;
}

function unshardedWindow(plan: WindowPlan): boolean {
    return (
        plan.shardIndexes === null &&
        plan.innerChunks === null &&
        plan.ni >= 2 &&
        plan.nj >= 2
    );
}

function decodedIndices(
    variable: VariableInfo,
    window: WindowRequest,
): Record<string, number> {
    const indices: [string, number][] = [];

    for (const [index, axis] of variable.dims.entries()) {
        if (index === window.xDim || index === window.yDim) continue;
        const value = window.sliceIndices[index];
        if (value === undefined)
            unsupported("The decoded grid is missing a dimension index.");
        indices.push([axis.name, value]);
    }

    return Object.fromEntries(indices);
}

function decodedGrid(
    handle: Handle,
    variable: VariableInfo,
    window: WindowRequest,
    plan: WindowPlan,
    signal: AbortSignal,
): NumericGrid {
    const field = handle.decodeWindow(window, { dtype: "f64" });

    try {
        const georef = field.georef();
        const value = georef.boundsLonlat;

        if (
            georef.kind !== "latlon" ||
            !value ||
            !value.every(Number.isFinite) ||
            field.ni() !== plan.ni ||
            field.nj() !== plan.nj
        ) {
            unsupported("The decoded field has no matching geographic grid.");
        }

        const [south, north, west, east] = value;
        const mask = Uint8Array.from(field.mask());
        const values = Float64Array.from(field.values());
        if (
            values.length !== plan.ni * plan.nj ||
            mask.length !== values.length
        )
            unsupported("The decoded grid has an inconsistent shape.");
        signal.throwIfAborted();
        const indices = decodedIndices(variable, window);

        return {
            variable: variable.name,
            indices,
            units: field.units(),
            rows: plan.nj,
            columns: plan.ni,
            bounds: [west, south, east, north],
            georef,
            values,
            mask,
        };
    } finally {
        field.close();
    }
}

async function readWindow(
    objects: WindowObjects,
    layouts: ReadonlyMap<string, ChunkLayout>,
    selection: GridSelection,
    signal: AbortSignal,
) {
    const { variable, window, coordinates } = withStore(objects, (handle) => {
        const variable = handle
            .variables()
            .find((item) => item.name === selection.variable);

        if (!variable || !geographicVariable(variable, layouts)) {
            throw new DataError(
                "invalid-selection",
                "Select a supported numeric variable with latitude and longitude axes.",
            );
        }

        const window = selectionFor(variable, selection);
        const coordinates = handle.coordinateChunks(variable.index);
        if (!coordinates?.length)
            unsupported(
                "The Zarr variable has no declared coordinate objects.",
            );

        return { variable, window, coordinates };
    });

    await objects.load(coordinates, layouts, false);
    const plan = withStore(objects, (handle) => handle.planWindow(window));
    await objects.load(validatePlan(plan, variable.name), layouts, true);
    signal.throwIfAborted();

    return withStore(objects, (handle) =>
        decodedGrid(handle, variable, window, plan, signal),
    );
}

export async function readZarr(
    root: URL,
    signal: AbortSignal,
    selection?: GridSelection,
): Promise<GridMetadata | NumericGrid> {
    const objects = new WindowObjects(root, signal);
    const layouts = await objects.metadata();
    await initializeFieldglass();
    signal.throwIfAborted();

    try {
        if (!selection)
            return withStore(objects, (handle) =>
                availableVariables(handle, layouts),
            );

        return await readWindow(objects, layouts, selection, signal);
    } catch (error) {
        signal.throwIfAborted();
        if (error instanceof DataError) throw error;

        return unsupported(
            `The Zarr window could not be decoded${error instanceof Error ? `: ${error.message}` : "."}`,
        );
    }
}

export const decode: Decoder<Handle, Parameters<typeof openStore>[0]> = async (
    objects,
    signal,
) => {
    await initializeFieldglass();
    signal?.throwIfAborted();

    return openStore(objects);
};

import initFieldglass, { openStore, type ChunkRef, type Georef, type Handle, type VariableInfo, type WindowRequest } from "@fieldglass/wasm/full";
import type { Bounds } from "./formats.ts";
import { DataError } from "./protocol.ts";
import { decodeJson, readBody, request } from "./transport.ts";

export type GridSelection = Readonly<{ variable: string; bounds: Bounds; indices: Readonly<Record<string, number>> }>;
export type GridVariable = Readonly<{
  name: string; units: string | null; latitudeAxis: string; longitudeAxis: string;
  dimensions: readonly Readonly<{ name: string; length: number }>[];
}>;
export type GridMetadata = Readonly<{ variables: readonly GridVariable[] }>;
/** Native row-major grid. Bounds describe cell centres and mask entries are 1 for present cells. */
export type NumericGrid = Readonly<{
  variable: string; indices: Readonly<Record<string, number>>; units: string | null;
  rows: number; columns: number; bounds: Bounds; georef: Georef;
  values: Float64Array<ArrayBuffer>; mask: Uint8Array<ArrayBuffer>;
}>;
type Bytes = Uint8Array<ArrayBuffer>;
type ChunkLayout = Readonly<{
  shape: readonly number[]; chunk: readonly number[]; width: number; bytes: number;
  codec: "raw" | "lz4"; separator: "." | "/"; integer64: boolean;
}>;

const metadataLimit = 512 * 1024;
const decodedLimit = 8 * 1024 * 1024;
const encodedLimit = 4 * 1024 * 1024;
const chunkLimit = 2 * 1024 * 1024;
const objectLimit = 32;
const cellLimit = 65_536;
const planningLimit = 16_384;
let wasm: ReturnType<typeof initFieldglass> | undefined;

function unsupported(message: string): never {
  throw new DataError("unsupported-response", message);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function safeKey(key: string): boolean {
  return key.length <= 512 && key.split("/").every(part => /^[\w.-]+$/u.test(part) && part !== "." && part !== "..");
}

function dimensions(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 8 && value.every(size => Number.isSafeInteger(size) && size > 0);
}

function chunkLayouts(bytes: Bytes): ReadonlyMap<string, ChunkLayout> {
  let document: Record<string, unknown> | undefined;
  try { document = record(decodeJson(bytes)); }
  catch { unsupported("The Zarr metadata is not valid UTF-8 JSON."); }
  const entries = record(document?.metadata);
  if (document?.zarr_consolidated_format !== 1 || !entries || Object.keys(entries).length > 1_024
    || record(entries[".zgroup"])?.zarr_format !== 2) unsupported("Expected a bounded consolidated Zarr v2 group.");

  const layouts = new Map<string, ChunkLayout>();
  for (const [key, description] of Object.entries(entries)) {
    if (!safeKey(key)) unsupported("The Zarr metadata contains an invalid object key.");
    if (!key.endsWith("/.zarray")) continue;
    const array = record(description);
    if (!array || array.zarr_format !== 2 || array.order !== "C" || array.filters !== null && array.filters !== undefined
      || !dimensions(array.shape) || !dimensions(array.chunks) || array.shape.length !== array.chunks.length) continue;
    const dtype = typeof array.dtype === "string" ? /^(?:[<>](?:[iu][248]|f[48])|\|[iu]1)$/u.exec(array.dtype) : null;
    if (!dtype) continue;
    const width = Number(dtype[0].at(-1));
    const size = array.chunks.reduce((size, axis) => size * axis, width);
    if (!Number.isSafeInteger(size) || size > chunkLimit) continue;
    const separator = array.dimension_separator ?? ".";
    if (separator !== "." && separator !== "/") continue;
    const compressor = record(array.compressor);
    const codec = array.compressor === null ? "raw"
      : compressor?.id === "blosc" && compressor.cname === "lz4"
        && (compressor.shuffle === 0 || compressor.shuffle === 1) ? "lz4" : undefined;
    if (codec) layouts.set(key.slice(0, -"/.zarray".length), { shape: array.shape, chunk: array.chunks, width, bytes: size, codec, separator,
      integer64: /[iu]8$/u.test(dtype[0]) });
  }
  return layouts;
}

function validateChunk(bytes: Bytes, layout: ChunkLayout): void {
  if (layout.codec === "raw") {
    if (bytes.byteLength !== layout.bytes) unsupported("The uncompressed Zarr chunk length does not match its layout.");
    return;
  }
  if (bytes.byteLength < 16) unsupported("The Blosc chunk has no complete header.");
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = header.getUint8(2);
  const blockSize = header.getUint32(8, true);
  if (header.getUint8(0) !== 2 || header.getUint8(1) !== 1 || (flags >> 5) !== 1 || (flags & 0x1c) !== 0
    || header.getUint8(3) !== layout.width || header.getUint32(4, true) !== layout.bytes
    || blockSize < layout.width || blockSize > layout.bytes || blockSize % layout.width !== 0
    || header.getUint32(12, true) !== bytes.byteLength) unsupported("The Blosc/LZ4 chunk header does not match its bounded layout.");
}

function checkedChunk(reference: ChunkRef, layouts: ReadonlyMap<string, ChunkLayout>) {
  const layout = layouts.get(reference.array);
  if (!layout) return;
  const validIndex = reference.index.length === layout.chunk.length && reference.index.every((index, axis) =>
    Number.isSafeInteger(index) && index >= 0 && index < Math.ceil(layout.shape[axis] / layout.chunk[axis]));
  if (!validIndex || !safeKey(reference.key) || reference.key !== `${reference.array}/${reference.index.join(layout.separator)}`) return;
  return { key: reference.key, layout };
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

  async #fetch(key: string, limit: number, missing = false): Promise<Bytes | null> {
    const url = new URL(key, this.#root);
    if (!safeKey(key) || url.origin !== this.#root.origin || !url.pathname.startsWith(this.#root.pathname)) {
      unsupported("The Zarr object key escapes its declared store.");
    }
    const budget = Math.min(limit, encodedLimit - this.#encoded);
    if (budget < 1) throw new DataError("byte-limit", "The selected Zarr window exceeds its transfer budget.");
    const response = await request(url.href, this.#signal, { cache: "no-store", redirect: "error" }, missing);
    if (missing && response.status === 404) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    if (response.status !== 200 || /^(?:text\/html|application\/problem\+json)/iu.test(response.headers.get("content-type") ?? "")) {
      void response.body?.cancel().catch(() => {});
      unsupported("The Zarr endpoint did not return an object.");
    }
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

  async load(references: readonly ChunkRef[], layouts: ReadonlyMap<string, ChunkLayout>, missing: boolean): Promise<void> {
    const pending = new Map<string, ChunkLayout>();
    for (const reference of references) {
      const chunk = checkedChunk(reference, layouts);
      if (!chunk) unsupported("The selected Zarr variable requires an unsupported chunk layout or codec.");
      if (!this.entries.has(chunk.key)) pending.set(chunk.key, chunk.layout);
    }
    const required = [...pending.values()].reduce((sum, layout) => sum + layout.bytes, this.#decoded);
    if (this.entries.size + pending.size > objectLimit || required > decodedLimit) {
      throw new DataError("byte-limit", "The selected Zarr window exceeds its object or decoded byte budget.");
    }
    this.#decoded = required;
    for (const [key, layout] of pending) {
      const bytes = await this.#fetch(key, layout.bytes + (layout.codec === "raw" ? 0 : 16), missing);
      if (bytes) validateChunk(bytes, layout);
      this.entries.set(key, bytes);
    }
  }
}

function geographicVariable(variable: VariableInfo, layouts: ReadonlyMap<string, ChunkLayout>): GridVariable | undefined {
  const latitude = variable.detectedYDim === null ? undefined : variable.dims[variable.detectedYDim];
  const longitude = variable.detectedXDim === null ? undefined : variable.dims[variable.detectedXDim];
  const layout = layouts.get(variable.name);
  if (!layout || layout.integer64 || !latitude || !longitude || latitude === longitude || layout.shape.length !== variable.dims.length
    || !variable.dims.every(({ length }, index) => length === layout.shape[index])) return;
  // Bound the native plan before Fieldglass enumerates the requested chunks.
  const rowChunks = Math.ceil(latitude.length / layout.chunk[variable.detectedYDim!]);
  const columnChunks = Math.ceil(longitude.length / layout.chunk[variable.detectedXDim!]);
  if (rowChunks * columnChunks > planningLimit) return;
  const parent = variable.name.slice(0, variable.name.lastIndexOf("/") + 1);
  let coordinates = 0;
  let bytes = 0;
  for (const axis of variable.dims) {
    const layout = layouts.get(parent + axis.name) ?? layouts.get(axis.name);
    if (!layout || ((axis === latitude || axis === longitude) && layout.integer64) || layout.shape.length !== 1 || layout.shape[0] !== axis.length) return;
    const count = Math.ceil(axis.length / layout.chunk[0]);
    coordinates += count;
    bytes += count * layout.bytes;
  }
  if (coordinates >= objectLimit || bytes >= decodedLimit) return;
  return { name: variable.name, units: variable.units, latitudeAxis: latitude.name, longitudeAxis: longitude.name,
    dimensions: variable.dims.map(({ name, length }) => ({ name, length })) };
}

function selectionFor(variable: VariableInfo, selection: GridSelection): WindowRequest {
  const { bounds, indices } = selection;
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)) {
    throw new DataError("invalid-selection", "Select a finite geographic grid box.");
  }
  const [west, south, east, north] = bounds;
  if (west < -180 || east > 180 || south < -90 || north > 90 || west >= east || south >= north) {
    throw new DataError("invalid-selection", "Select a geographic rectangle within ±180° longitude and ±90° latitude.");
  }
  const xDim = variable.detectedXDim!;
  const yDim = variable.detectedYDim!;
  const axes = new Set(variable.dims.filter((_, index) => index !== xDim && index !== yDim).map(axis => axis.name));
  if (!record(indices) || Object.keys(indices).some(name => !axes.has(name))) {
    throw new DataError("invalid-selection", "Use named indices for the variable's non-geographic dimensions.");
  }
  const sliceIndices = variable.dims.map((axis, index) => {
    if (index === xDim || index === yDim) return 0;
    const selected = Object.hasOwn(indices, axis.name) ? indices[axis.name] : axis.length === 1 ? 0 : NaN;
    if (!Number.isSafeInteger(selected) || selected < 0 || selected >= axis.length) {
      throw new DataError("invalid-selection", `Choose an index from 0 to ${axis.length - 1} for ${axis.name}.`);
    }
    return selected;
  });
  return { variable: variable.index, xDim, yDim, bounds: [south, north, west, east], sliceIndices };
}

export async function readZarr(root: URL, signal: AbortSignal, selection?: GridSelection): Promise<GridMetadata | NumericGrid> {
  const objects = new WindowObjects(root, signal);
  const layouts = await objects.metadata();
  await (wasm ??= initFieldglass().catch(error => { wasm = undefined; throw error; }));
  signal.throwIfAborted();
  let handle: Handle | undefined;
  try {
    handle = openStore(objects.entries);
    const variables = handle.variables();
    if (!selection) return { variables: variables.flatMap(variable => {
      const info = geographicVariable(variable, layouts);
      const coordinates = info ? handle!.coordinateChunks(variable.index) : undefined;
      return info && coordinates?.length && coordinates.every(chunk => checkedChunk(chunk, layouts)) ? [info] : [];
    }) };
    const variable = variables.find(item => item.name === selection.variable);
    if (!variable || !geographicVariable(variable, layouts)) {
      throw new DataError("invalid-selection", "Select a supported numeric variable with latitude and longitude axes.");
    }
    const window = selectionFor(variable, selection);
    const coordinates = handle.coordinateChunks(variable.index);
    if (!coordinates?.length) unsupported("The Zarr variable has no declared coordinate objects.");
    handle.close();
    await objects.load(coordinates, layouts, false);
    handle = openStore(objects.entries);
    const plan = handle.planWindow(window);
    if (!plan.chunks?.length || plan.shardIndexes !== null || plan.innerChunks !== null || plan.ni < 2 || plan.nj < 2) {
      unsupported("Choose a window containing at least two latitude and longitude cells in an unsharded array.");
    }
    if (plan.ni * plan.nj > cellLimit) throw new DataError("byte-limit", "The selected Zarr window exceeds 65,536 cells.");
    if (plan.chunks.some(chunk => chunk.array !== variable.name)) unsupported("The Zarr window plan did not match the selected variable.");
    handle.close();
    await objects.load(plan.chunks, layouts, true);
    signal.throwIfAborted();
    handle = openStore(objects.entries);
    const field = handle.decodeWindow(window, { dtype: "f64" });
    try {
      const georef = field.georef();
      const value = georef.boundsLonlat;
      if (georef.kind !== "latlon" || !value || !value.every(Number.isFinite) || field.ni() !== plan.ni || field.nj() !== plan.nj) {
        unsupported("The decoded field has no matching geographic grid.");
      }
      const [south, north, west, east] = value;
      const mask = Uint8Array.from(field.mask());
      const values = Float64Array.from(field.values());
      if (values.length !== plan.ni * plan.nj || mask.length !== values.length) unsupported("The decoded grid has an inconsistent shape.");
      signal.throwIfAborted();
      const indices = Object.fromEntries(variable.dims.flatMap((axis, index) => index === window.xDim || index === window.yDim
        ? [] : [[axis.name, window.sliceIndices[index]] as const]));
      return { variable: variable.name, indices, units: field.units(), rows: plan.nj, columns: plan.ni,
        bounds: [west, south, east, north], georef, values, mask };
    } finally { field.close(); }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DataError) throw error;
    return unsupported(`The Zarr window could not be decoded${error instanceof Error ? `: ${error.message}` : "."}`);
  } finally { handle?.close(); }
}

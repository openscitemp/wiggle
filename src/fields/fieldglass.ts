import initFieldglass, { open, openStore, type FieldHandle, type Handle, type VariableInfo } from "@fieldglass/wasm/full";
import { WORLD } from "../domain/geo.ts";
import { contoursFromRaster } from "./contours.ts";
import { rasterTopology } from "./coordinates.ts";
import {
  FieldError, type FieldAxis, type FieldBatch, type FieldDataset, type FieldMetadata, type FieldReadRequest,
  type FieldProbe, type FieldProbeRequest,
  type FieldVariable, type ScalarTile,
} from "./protocols.ts";
import { readBoundedResponse, type ByteSource } from "./sources.ts";
import { ByteLruCache } from "./memory.ts";

let initialization: Promise<unknown> | undefined;

function ready(): Promise<unknown> {
  return initialization ??= initFieldglass();
}

function fail(error: unknown): never {
  if (error instanceof FieldError) throw error;
  const source = error as { code?: unknown; message?: unknown };
  const code = source.code === "unsupported" ? "unsupported"
    : source.code === "invalid_option" ? "invalid-request" : "decode";
  throw new FieldError(code, typeof source.message === "string" ? source.message : String(error));
}

function checkDimensions(width: number, height: number): void {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1
    || width * height > 16_777_216) {
    throw new FieldError("invalid-request", "A field request must contain 1 to 16,777,216 cells.");
  }
}

function sliceIndices(variable: VariableInfo, request: FieldReadRequest): Uint32Array {
  const indices = new Uint32Array(variable.dims.length);
  for (let index = 0; index < variable.dims.length; index++) {
    const dimension = variable.dims[index];
    if (!dimension) continue;
    const selected = request.indices?.[dimension.name] ?? 0;
    if (!Number.isSafeInteger(selected) || selected < 0 || selected >= dimension.length) {
      throw new FieldError("invalid-request", `Index ${selected} is outside dimension ${dimension.name}.`);
    }
    indices[index] = selected;
  }
  return indices;
}

function axesFor(variable: VariableInfo, handle?: Handle): FieldAxis[] {
  const indices = new Uint32Array(variable.dims.length);
  return variable.dims.map((dimension, index) => {
    let role: FieldAxis["role"] = index === variable.detectedTimeDim ? "time"
      : index === variable.defaultYDim ? "y" : index === variable.defaultXDim ? "x" : "other";
    let coordinates: number[] | undefined;
    let units: string | undefined;
    let calendar: string | undefined;
    let positive: "up" | "down" | undefined;
    if (handle && role !== "x" && role !== "y") {
      try {
        const line = handle.decodeLine({ variable: variable.index, alongDim: index, sliceIndices: indices }, { dtype: "f32" });
        coordinates = line.coordinates ?? undefined;
        units = line.coordinateUnits ?? undefined;
        calendar = line.coordinateCalendar ?? undefined;
        if (line.coordinateVertical) {
          role = "vertical";
          positive = line.coordinateVertical.positive ?? undefined;
        }
      } catch {
        // A damaged optional coordinate must not hide an otherwise drawable variable.
      }
    }
    return { calendar, coordinates, length: dimension.length, name: dimension.name, positive, role, units };
  });
}

function asFloat32(values: Float32Array | Float64Array): Float32Array {
  return values instanceof Float32Array ? values : Float32Array.from(values);
}

function range(values: Float32Array, mask: Uint8Array): [number, number] {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < values.length; index++) {
    if (mask[index] !== 1) {
      values[index] = Number.NaN;
      continue;
    }
    const value = values[index];
    if (value === undefined) continue;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return min === Number.POSITIVE_INFINITY ? [0, 0] : [min, max];
}

function probe(handle: Handle, field: FieldHandle, request: FieldProbeRequest): FieldProbe {
  const result = handle.probe(field, request.latitude, request.longitude);
  return {
    column: result?.i, row: result?.j, units: field.units() ?? undefined,
    value: result?.value !== null && Number.isFinite(result?.value) ? result!.value : null,
  };
}

function validateCoordinates(handle: Handle, field: FieldHandle, variable: VariableInfo, request: FieldReadRequest, checked: Set<number>): void {
  if (checked.has(variable.index) || field.georef().kind !== "latlon") return;
  for (const alongDim of [variable.defaultXDim, variable.defaultYDim]) {
    const { coordinates } = handle.decodeLine({ variable: variable.index, alongDim,
      sliceIndices: sliceIndices(variable, request) }, { dtype: "f32" });
    if (!coordinates || coordinates.length < 3) continue;
    const first = coordinates[0];
    const last = coordinates[coordinates.length - 1];
    const tolerance = 2e-7 * Math.max(1, Math.abs(first), Math.abs(last));
    if (coordinates.some((value, index) => !Number.isFinite(value)
      || Math.abs(value - (first + (last - first) * index / (coordinates.length - 1))) > tolerance)) {
      throw new FieldError("unsupported", "Unevenly spaced geographic axes require Fieldglass coordinate-aware geometry; sampling them as a regular grid would shift the data.");
    }
  }
  checked.add(variable.index);
}

function warp(handle: Handle, field: FieldHandle, request: FieldReadRequest, generation: number): ScalarTile {
  const width = request.width ?? 512;
  const height = request.height ?? 256;
  const bounds = request.bounds ?? WORLD;
  checkDimensions(width, height);
  if (width < 2 || height < 2) {
    throw new FieldError("unsupported", "Fieldglass pixel-center rasters need at least two rows and columns; native cell inspection uses probe.");
  }
  const topology = rasterTopology(bounds, width, height);
  const [x, y, dx, dy] = topology.affine;
  const warped = handle.warp(field, {
    bilinear: request.resampling !== "nearest", bounds: [y + dy * (height - 1), y, x, x + dx * (width - 1)], height, width,
  });
  const [min, max] = range(warped.values, warped.mask);
  return { bounds, generation, height, kind: "scalar", mask: warped.mask, max, min, topology,
    units: field.units() ?? undefined, values: warped.values, width };
}

export class FieldglassDataset implements FieldDataset {
  readonly metadata: FieldMetadata;
  private readonly variables: VariableInfo[];
  private readonly coordinatesChecked = new Set<number>();

  private constructor(private readonly handle: Handle, name: string) {
    if (handle.addressing() !== "variables") throw new FieldError("unsupported", "Expected a NetCDF or Zarr variable dataset.");
    this.variables = handle.variables();
    if (this.variables.length === 0) throw new FieldError("decode", "The dataset contains no drawable two-dimensional variables.");
    const variables: FieldVariable[] = this.variables.map(variable => ({
      axes: axesFor(variable, handle), id: String(variable.index), kind: "scalar", name: variable.name,
      units: variable.units ?? undefined,
    }));
    this.metadata = {
      defaultKind: "scalar",
      format: handle.format() === "zarr" ? "zarr" : "netcdf",
      id: name,
      name,
      provenance: [{ id: name, label: name }],
      topology: { crs: "resolved during field sampling", kind: "mesh" },
      variables,
    };
  }

  static async open(source: ByteSource, signal?: AbortSignal): Promise<FieldglassDataset> {
    const bytes = await source.readAll(signal);
    signal?.throwIfAborted();
    await ready();
    signal?.throwIfAborted();
    let handle: Handle | undefined;
    try {
      handle = open(bytes);
      return new FieldglassDataset(handle, source.name);
    } catch (error) {
      handle?.close();
      fail(error);
    }
  }

  close(): void {
    this.handle.close();
  }

  async probe(request: FieldProbeRequest, signal?: AbortSignal): Promise<FieldProbe> {
    await Promise.resolve();
    signal?.throwIfAborted();
    try {
      const variable = this.variable(request.variableId);
      const field = this.decode(variable, request);
      try {
        validateCoordinates(this.handle, field, variable, request, this.coordinatesChecked);
        return probe(this.handle, field, request);
      }
      finally { field.close(); }
    } catch (error) { fail(error); }
  }

  async read(request: FieldReadRequest, generation: number, signal?: AbortSignal): Promise<FieldBatch> {
    await Promise.resolve();
    signal?.throwIfAborted();
    if (request.kind === "vector") {
      throw new FieldError("unsupported", "NetCDF vector fields are deferred until Fieldglass exposes their component frame.");
    }
    try {
      const variable = this.variable(request.variableId);
      if (request.kind === "section") return this.section(variable, request, generation);
      const first = this.decode(variable, request);
      try {
        validateCoordinates(this.handle, first, variable, request, this.coordinatesChecked);
        if (request.kind === "contours" && request.contourLevels?.length) {
          const levels = Float64Array.from(request.contourLevels ?? []);
          const positions: number[] = [];
          const values: number[] = [];
          for (const isoline of this.handle.contoursLonLat(first, levels)) {
            for (const segment of isoline.segments) {
              positions.push(segment[0], segment[1], segment[2], segment[3]);
              values.push(isoline.value);
            }
          }
          return { generation, kind: "lines", positions: Float32Array.from(positions), values: Float32Array.from(values) };
        }
        const scalar = warp(this.handle, first, request, generation);
        return request.kind === "contours" || request.contourLevels
          ? contoursFromRaster(scalar, request.contourLevels ?? [], generation) : scalar;
      } finally {
        first.close();
      }
    } catch (error) {
      fail(error);
    }
  }

  private variable(id: string | undefined): VariableInfo {
    const variable = id === undefined ? this.variables[0] : this.variables.find(candidate => String(candidate.index) === id);
    if (!variable) throw new FieldError("invalid-request", `Unknown field variable: ${id ?? "(none)"}.`);
    return variable;
  }

  private decode(variable: VariableInfo, request: FieldReadRequest): FieldHandle {
    return this.handle.decodeSlice({
      variable: variable.index,
      yDim: variable.defaultYDim,
      xDim: variable.defaultXDim,
      sliceIndices: sliceIndices(variable, request),
    }, { dtype: "f32" });
  }

  private section(variable: VariableInfo, request: FieldReadRequest, generation: number): FieldBatch {
    const metadata = this.metadata.variables.find(candidate => candidate.id === String(variable.index));
    const vertical = metadata?.axes.findIndex(axis => axis.role === "vertical") ?? -1;
    if (vertical < 0) throw new FieldError("invalid-request", `${variable.name} has no CF vertical axis.`);
    const xDim = variable.defaultXDim;
    const indices = sliceIndices(variable, request);
    const yDim = variable.defaultYDim;
    const yName = variable.dims[yDim]?.name;
    if (request.bounds && yName && request.indices?.[yName] === undefined) {
      const coordinates = this.handle.decodeLine({
        variable: variable.index, alongDim: yDim, sliceIndices: indices,
      }, { dtype: "f32" }).coordinates;
      if (coordinates?.length !== variable.dims[yDim]?.length) {
        throw new FieldError("invalid-metadata", `${variable.name} needs a latitude coordinate for a geographic section.`);
      }
      const target = (request.bounds[1] + request.bounds[3]) / 2;
      let nearest = 0;
      for (let index = 1; index < coordinates.length; index++) {
        if (Math.abs((coordinates[index] ?? target) - target) < Math.abs((coordinates[nearest] ?? target) - target)) nearest = index;
      }
      indices[yDim] = nearest;
    }
    const field = this.handle.decodeSlice({ variable: variable.index, yDim: vertical, xDim, sliceIndices: indices }, { dtype: "f32" });
    try {
      const values = asFloat32(field.values());
      const mask = field.mask();
      for (let index = 0; index < values.length; index++) if (mask[index] !== 1) values[index] = Number.NaN;
      const xLine = this.handle.decodeLine({ variable: variable.index, alongDim: xDim, sliceIndices: indices }, { dtype: "f32" });
      const yLine = this.handle.decodeLine({ variable: variable.index, alongDim: vertical, sliceIndices: indices }, { dtype: "f32" });
      return {
        generation, kind: "section", units: field.units() ?? undefined, values,
        x: Float64Array.from(xLine.coordinates ?? Array.from({ length: field.ni() }, (_, index) => index)),
        y: Float64Array.from(yLine.coordinates ?? Array.from({ length: field.nj() }, (_, index) => index)),
      };
    } finally {
      field.close();
    }
  }
}

async function fetchObject(root: URL, key: string, signal?: AbortSignal): Promise<Uint8Array | null> {
  if (key.startsWith("/") || key.split("/").includes("..")) {
    throw new FieldError("invalid-metadata", `Zarr object key is unsafe: ${key}.`);
  }
  let response: Response;
  try {
    response = await fetch(new URL(key, root), { cache: "no-store", credentials: "omit", signal });
  } catch (error) {
    throw new FieldError("transport", `Zarr object ${key} could not be fetched: ${String(error)}`);
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new FieldError("transport", `Zarr object ${key} returned HTTP ${response.status}.`);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > 100 * 1_024 * 1_024) {
    throw new FieldError("size-limit", `Zarr object ${key} exceeds 100 MB.`);
  }
  return readBoundedResponse(response, 100 * 1_024 * 1_024, `Zarr object ${key}`);
}

export class ZarrDataset implements FieldDataset {
  readonly metadata: FieldMetadata;
  private readonly handle: Handle;
  private readonly variables: VariableInfo[];
  private readonly coordinatesChecked = new Set<number>();
  private readonly chunks = new ByteLruCache<string, Uint8Array | null>(32 * 1_024 * 1_024, undefined, 8192);
  private readonly lifetime = new AbortController();

  private constructor(private readonly root: URL, private readonly objects: Map<string, Uint8Array | null>) {
    this.handle = openStore(this.objects);
    this.variables = this.handle.variables();
    if (this.variables.length === 0) {
      this.handle.close();
      throw new FieldError("invalid-metadata", "The Zarr store has no consolidated drawable variables.");
    }
    this.metadata = {
      defaultKind: "scalar",
      format: "zarr", id: root.href, name: root.href,
      provenance: [{ id: root.href, label: root.href, url: root.href }],
      topology: { crs: "EPSG:4326", kind: "mesh" },
      variables: this.variables.map(variable => ({
        axes: axesFor(variable),
        id: String(variable.index), kind: "scalar", name: variable.name, units: variable.units ?? undefined,
      })),
    };
  }

  static async open(url: string, signal?: AbortSignal): Promise<ZarrDataset> {
    await ready();
    const root = new URL(url.endsWith("/") ? url : `${url}/`);
    let key = "zarr.json";
    let bytes = await fetchObject(root, key, signal);
    if (bytes === null) {
      key = ".zmetadata";
      bytes = await fetchObject(root, key, signal);
    }
    if (bytes === null) throw new FieldError("invalid-metadata", "Expected Zarr v3 zarr.json or consolidated v2 .zmetadata.");
    const objects = new Map<string, Uint8Array | null>([[key, bytes]]);
    return new ZarrDataset(root, objects);
  }

  close(): void {
    this.lifetime.abort();
    this.handle.close();
    this.objects.clear();
    this.chunks.clear();
  }

  async read(request: FieldReadRequest, generation: number, signal?: AbortSignal): Promise<FieldBatch> {
    signal?.throwIfAborted();
    if (request.kind === "vector") {
      throw new FieldError("unsupported", "Zarr vector fields are deferred until Fieldglass exposes their component frame.");
    }
    if (request.kind === "section") {
      throw new FieldError("unsupported", "Zarr physical-coordinate sections are deferred until Fieldglass exposes axis-only decode.");
    }
    try {
      const variable = this.variable(request.variableId);
      const first = await this.window(variable, request, signal);
      try {
        validateCoordinates(first.handle, first.field, variable, request, this.coordinatesChecked);
        if (request.kind === "contours" && request.contourLevels?.length) {
          const positions: number[] = [];
          const values: number[] = [];
          for (const isoline of first.handle.contoursLonLat(first.field, Float64Array.from(request.contourLevels ?? []))) {
            for (const segment of isoline.segments) {
              positions.push(segment[0], segment[1], segment[2], segment[3]);
              values.push(isoline.value);
            }
          }
          return { generation, kind: "lines", positions: Float32Array.from(positions), values: Float32Array.from(values) };
        }
        const scalar = warp(first.handle, first.field, request, generation);
        return request.kind === "contours" || request.contourLevels
          ? contoursFromRaster(scalar, request.contourLevels ?? [], generation) : scalar;
      } finally {
        first.field.close();
        first.handle.close();
      }
    } catch (error) {
      fail(error);
    }
  }

  private variable(id: string | undefined): VariableInfo {
    const variable = id === undefined ? this.variables[0] : this.variables.find(candidate => String(candidate.index) === id);
    if (!variable) throw new FieldError("invalid-request", `Unknown Zarr variable: ${id ?? "(none)"}.`);
    return variable;
  }

  private async window(variable: VariableInfo, request: FieldReadRequest, signal?: AbortSignal): Promise<{ field: FieldHandle; handle: Handle }> {
    signal = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    signal.throwIfAborted();
    let bytes = Array.from(this.objects.values()).reduce((sum, value) => sum + (value?.byteLength ?? 0), 0);
    for (const coordinate of this.handle.coordinateChunks(variable.index) ?? []) {
      if (this.objects.has(coordinate.key)) continue;
      const value = await fetchObject(this.root, coordinate.key, signal);
      signal.throwIfAborted();
      bytes += value?.byteLength ?? 0;
      if (bytes > 100 * 1_024 * 1_024) throw new FieldError("size-limit", "A Zarr read may not retain more than 100 MB.");
      this.objects.set(coordinate.key, value);
    }
    const objects = new Map(this.objects);
    const [west, south, east, north] = request.bounds ?? WORLD;
    const window = {
      bounds: [south, north, west, east] as [number, number, number, number],
      sliceIndices: Array.from(sliceIndices(variable, request)), variable: variable.index,
      xDim: variable.defaultXDim, yDim: variable.defaultYDim,
    };
    const planner = openStore(objects);
    let plan;
    try {
      plan = planner.planWindow(window);
      const full = planner.planWindow({ ...window, bounds: [-90, 90, -180, 180] });
      if (plan.ni === 0 || plan.nj === 0 || plan.ni !== full.ni || plan.nj !== full.nj) {
        throw new FieldError("unsupported", "Zarr native viewport sampling requires Fieldglass point location and interpolation-aware window planning.");
      }
    }
    finally { planner.close(); }
    const chunks = plan.chunks ?? [];
    for (const chunk of chunks) {
      if (objects.has(chunk.key)) continue;
      const cached = this.chunks.get(chunk.key);
      const value = cached === undefined ? await fetchObject(this.root, chunk.key, signal) : cached;
      signal.throwIfAborted();
      bytes += value?.byteLength ?? 0;
      if (bytes > 100 * 1_024 * 1_024) throw new FieldError("size-limit", "A Zarr read may not retain more than 100 MB.");
      objects.set(chunk.key, value);
      this.chunks.set(chunk.key, value, value?.byteLength ?? 0);
    }
    const decodeHandle = openStore(objects);
    try {
      return { field: decodeHandle.decodeWindow(window, { dtype: "f32" }), handle: decodeHandle };
    } catch (error) {
      decodeHandle.close();
      return fail(error);
    }
  }

}

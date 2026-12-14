import initFieldglass, { open, openStore, type FieldHandle, type Handle, type VariableInfo } from "@fieldglass/wasm/full";
import { WORLD, type Bounds } from "../domain/geo.ts";
import { contoursFromRaster } from "./contours.ts";
import {
  FieldError, type FieldAxis, type FieldBatch, type FieldDataset, type FieldMetadata, type FieldReadRequest,
  type FieldTopology, type FieldVariable, type ScalarTile,
} from "./protocols.ts";
import type { ByteSource } from "./sources.ts";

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

function axesFor(handle: Handle, variable: VariableInfo): FieldAxis[] {
  const indices = new Uint32Array(variable.dims.length);
  return variable.dims.map((dimension, index) => {
    let role: FieldAxis["role"] = index === variable.detectedTimeDim ? "time"
      : index === variable.defaultYDim ? "y" : index === variable.defaultXDim ? "x" : "other";
    let coordinates: number[] | undefined;
    let units: string | undefined;
    let calendar: string | undefined;
    let positive: "up" | "down" | undefined;
    if (role !== "x" && role !== "y") {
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

function outputTopology(bounds: Bounds, width: number, height: number): Extract<FieldTopology, { kind: "regular" }> {
  const [west, south, east, north] = bounds;
  return {
    affine: [west, north, width > 1 ? (east - west) / (width - 1) : 0,
      height > 1 ? (south - north) / (height - 1) : 0],
    crs: "EPSG:4326", height, kind: "regular", width,
  };
}

function range(values: Float32Array, mask: Uint8Array): [number, number] {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < values.length; index++) {
    if (mask[index] !== 1) continue;
    const value = values[index];
    if (value === undefined) continue;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return min === Number.POSITIVE_INFINITY ? [0, 0] : [min, max];
}

function validateVector(handle: Handle, east: VariableInfo, north: VariableInfo): void {
  const pairing = handle.vectorPairing(east.index, north.index);
  if (pairing === "swapped") {
    throw new FieldError("invalid-request", `${east.name} is the northward component; select the eastward component first.`);
  }
  if (pairing === "not_a_pair") throw new FieldError("invalid-request", `${east.name} and ${north.name} are not one CF vector pair.`);
  if (pairing === "unknown") {
    throw new FieldError("invalid-metadata", `${east.name} and ${north.name} need CF standard_name attributes before they can be animated.`);
  }
  const mismatch = handle.vectorMismatch(east.index, north.index);
  const conflict = ([
    ["level", mismatch.level], ["time", mismatch.time], ["run", mismatch.run],
    ["ensemble", mismatch.ensemble], ["derived forecast", mismatch.derivedForecast],
  ] as const).find(([, value]) => value !== null);
  if (conflict?.[1]) throw new FieldError("invalid-request", `Vector components differ in ${conflict[0]}: ${conflict[1].join(" / ")}.`);
}

export class FieldglassDataset implements FieldDataset {
  readonly metadata: FieldMetadata;
  private readonly variables: VariableInfo[];

  private constructor(private readonly handle: Handle, name: string) {
    if (handle.addressing() !== "variables") throw new FieldError("unsupported", "Expected a NetCDF or Zarr variable dataset.");
    this.variables = handle.variables();
    if (this.variables.length === 0) throw new FieldError("decode", "The dataset contains no drawable two-dimensional variables.");
    const variables: FieldVariable[] = this.variables.map(variable => ({
      axes: axesFor(handle, variable), id: String(variable.index), kind: "scalar", name: variable.name,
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
    try {
      return new FieldglassDataset(open(bytes), source.name);
    } catch (error) {
      fail(error);
    }
  }

  close(): void {
    this.handle.close();
  }

  async read(request: FieldReadRequest, generation: number, signal?: AbortSignal): Promise<FieldBatch> {
    await Promise.resolve();
    signal?.throwIfAborted();
    try {
      const variable = this.variable(request.variableId);
      if (request.kind === "section") return this.section(variable, request, generation);
      const first = this.decode(variable, request);
      try {
        if (request.kind === "contours") {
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
        const scalar = this.warp(first, request, generation);
        if (request.kind !== "vector") return request.contourLevels
          ? contoursFromRaster(scalar, request.contourLevels, generation) : scalar;
        const secondVariable = this.variable(request.vectorVariableId);
        validateVector(this.handle, variable, secondVariable);
        const second = this.decode(secondVariable, request);
        try {
          const north = this.warp(second, request, generation);
          for (let index = 0; index < scalar.mask.length; index++) scalar.mask[index] &= north.mask[index] ?? 0;
          return {
            bounds: scalar.bounds, east: scalar.values, generation, height: scalar.height, kind: "vector",
            mask: scalar.mask, north: north.values, topology: scalar.topology,
            units: variable.units ?? secondVariable.units ?? undefined, width: scalar.width,
          };
        } finally {
          second.close();
        }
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

  private warp(field: FieldHandle, request: FieldReadRequest, generation: number): ScalarTile {
    const width = request.width ?? 512;
    const height = request.height ?? 256;
    const bounds = request.bounds ?? WORLD;
    checkDimensions(width, height);
    const [west, south, east, north] = bounds;
    const warped = this.handle.warp(field, { bilinear: true, bounds: [south, north, west, east], height, width });
    const actual: Bounds = [warped.bounds[2], warped.bounds[0], warped.bounds[3], warped.bounds[1]];
    const values = warped.values;
    const [min, max] = range(values, warped.mask);
    return {
      bounds: actual, generation, height: warped.height, kind: "scalar", mask: warped.mask, max, min,
      topology: outputTopology(actual, warped.width, warped.height), units: field.units() ?? undefined,
      values, width: warped.width,
    };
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
    response = await fetch(new URL(key, root), { credentials: "omit", signal });
  } catch (error) {
    throw new FieldError("transport", `Zarr object ${key} could not be fetched: ${String(error)}`);
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new FieldError("transport", `Zarr object ${key} returned HTTP ${response.status}.`);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > 100 * 1_024 * 1_024) {
    throw new FieldError("size-limit", `Zarr object ${key} exceeds 100 MB.`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > 100 * 1_024 * 1_024) throw new FieldError("size-limit", `Zarr object ${key} exceeds 100 MB.`);
  return bytes;
}

export class ZarrDataset implements FieldDataset {
  readonly metadata: FieldMetadata;
  private handle: Handle;
  private readonly objects = new Map<string, Uint8Array | null>();
  private readonly variables: VariableInfo[];

  private constructor(private readonly root: URL, metadataKey: string, metadataBytes: Uint8Array) {
    this.objects.set(metadataKey, metadataBytes);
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
        axes: variable.dims.map((dimension, index) => ({
          length: dimension.length, name: dimension.name,
          role: index === variable.detectedTimeDim ? "time"
            : index === variable.defaultYDim ? "y" : index === variable.defaultXDim ? "x"
              : /^(lev|level|depth|height|alt|pressure|plev|z)$/i.test(dimension.name) ? "vertical" : "other",
        })),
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
    return new ZarrDataset(root, key, bytes);
  }

  close(): void {
    this.handle.close();
    this.objects.clear();
  }

  async read(request: FieldReadRequest, generation: number, signal?: AbortSignal): Promise<FieldBatch> {
    signal?.throwIfAborted();
    try {
      const variable = this.variable(request.variableId);
      if (request.kind === "section") return await this.section(variable, request, generation, signal);
      const first = await this.window(variable, request, signal);
      try {
        if (request.kind === "contours") {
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
        const scalar = this.warp(first.handle, first.field, request, generation);
        if (request.kind !== "vector") return request.contourLevels
          ? contoursFromRaster(scalar, request.contourLevels, generation) : scalar;
        const secondVariable = this.variable(request.vectorVariableId);
        validateVector(this.handle, variable, secondVariable);
        const second = await this.window(secondVariable, request, signal);
        try {
          const north = this.warp(second.handle, second.field, request, generation);
          for (let index = 0; index < scalar.mask.length; index++) scalar.mask[index] &= north.mask[index] ?? 0;
          return {
            bounds: scalar.bounds, east: scalar.values, generation, height: scalar.height, kind: "vector",
            mask: scalar.mask, north: north.values, topology: scalar.topology, units: first.field.units() ?? undefined,
            width: scalar.width,
          };
        } finally {
          second.field.close();
          second.handle.close();
        }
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

  private reopen(): void {
    this.handle.close();
    this.handle = openStore(this.objects);
  }

  private async window(variable: VariableInfo, request: FieldReadRequest, signal?: AbortSignal): Promise<{ field: FieldHandle; handle: Handle }> {
    for (const coordinate of this.handle.coordinateChunks(variable.index) ?? []) {
      if (!this.objects.has(coordinate.key)) this.objects.set(coordinate.key, await fetchObject(this.root, coordinate.key, signal));
    }
    this.reopen();
    const [west, south, east, north] = request.bounds ?? WORLD;
    const window = {
      bounds: [south, north, west, east] as [number, number, number, number],
      sliceIndices: Array.from(sliceIndices(variable, request)), variable: variable.index,
      xDim: variable.defaultXDim, yDim: variable.defaultYDim,
    };
    const chunks = this.handle.planWindow(window).chunks ?? [];
    const transient: string[] = [];
    let bytes = Array.from(this.objects.values()).reduce((sum, value) => sum + (value?.byteLength ?? 0), 0);
    for (const chunk of chunks) {
      if (this.objects.has(chunk.key)) continue;
      const value = await fetchObject(this.root, chunk.key, signal);
      bytes += value?.byteLength ?? 0;
      if (bytes > 100 * 1_024 * 1_024) throw new FieldError("size-limit", "A Zarr read may not retain more than 100 MB.");
      this.objects.set(chunk.key, value);
      transient.push(chunk.key);
    }
    const decodeHandle = openStore(this.objects);
    let field: FieldHandle;
    try {
      field = decodeHandle.decodeWindow(window, { dtype: "f32" });
    } catch (error) {
      decodeHandle.close();
      fail(error);
    } finally {
      for (const key of transient) this.objects.delete(key);
    }
    return { field, handle: decodeHandle };
  }

  private warp(handle: Handle, field: FieldHandle, request: FieldReadRequest, generation: number): ScalarTile {
    const width = request.width ?? 512;
    const height = request.height ?? 256;
    const bounds = request.bounds ?? WORLD;
    checkDimensions(width, height);
    const [west, south, east, north] = bounds;
    const warped = handle.warp(field, { bilinear: true, bounds: [south, north, west, east], height, width });
    const actual: Bounds = [warped.bounds[2], warped.bounds[0], warped.bounds[3], warped.bounds[1]];
    const [min, max] = range(warped.values, warped.mask);
    return {
      bounds: actual, generation, height: warped.height, kind: "scalar", mask: warped.mask, max, min,
      topology: outputTopology(actual, warped.width, warped.height), units: field.units() ?? undefined,
      values: warped.values, width: warped.width,
    };
  }

  private async section(
    variable: VariableInfo, request: FieldReadRequest, generation: number, signal?: AbortSignal,
  ): Promise<FieldBatch> {
    const described = this.metadata.variables.find(candidate => candidate.id === String(variable.index));
    const vertical = described?.axes.findIndex(axis => axis.role === "vertical") ?? -1;
    if (vertical < 0) throw new FieldError("invalid-request", `${variable.name} has no recognizable vertical axis.`);
    const levels = variable.dims[vertical]?.length ?? 0;
    if (levels < 1 || levels > 256) throw new FieldError("invalid-request", "Zarr sections support 1 to 256 vertical levels per read.");
    const width = request.width ?? 720;
    const sectionBounds: Bounds = request.bounds ?? [-180, -1, 180, 1];
    const values = new Float32Array(width * levels).fill(Number.NaN);
    for (let level = 0; level < levels; level++) {
      signal?.throwIfAborted();
      const indices = { ...request.indices, [variable.dims[vertical]?.name ?? "vertical"]: level };
      const selected = await this.window(variable, { ...request, bounds: sectionBounds, indices }, signal);
      try {
        const tile = this.warp(selected.handle, selected.field,
          { ...request, bounds: sectionBounds, height: 2, indices, width }, generation);
        const row = tile.height - 1;
        for (let column = 0; column < width; column++) {
          const source = row * width + column;
          if (tile.mask[source] === 1) values[level * width + column] = tile.values[source] ?? Number.NaN;
        }
      } finally {
        selected.field.close();
        selected.handle.close();
      }
    }
    const axis = described?.axes[vertical];
    return {
      generation, kind: "section", units: variable.units ?? undefined, values,
      x: Float64Array.from({ length: width }, (_, index) => sectionBounds[0]
        + (sectionBounds[2] - sectionBounds[0]) * index / Math.max(1, width - 1)),
      y: Float64Array.from(axis?.coordinates ?? Array.from({ length: levels }, (_, index) => index)),
    };
  }
}

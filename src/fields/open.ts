import { FieldglassDataset, ZarrDataset } from "./fieldglass.ts";
import { openGeoJson, openShapefile } from "./features.ts";
import { GeoTiffFieldDataset } from "./geotiff.ts";
import { ImageServiceDataset } from "./image-service.ts";
import { ByteLruCache } from "./memory.ts";
import { CopcDataset, LasDataset } from "./points.ts";
import {
  FieldError, MAX_LOCAL_FILE_BYTES, fieldBatchBytes, type FieldBatch, type FieldDataset, type FieldReadRequest,
  type ExternalFieldSource, type FieldSource, type FieldVariable, type OpenFieldResult, type ScientificFieldService,
  type FieldProbe, type FieldProbeRequest, type FieldSelection,
} from "./protocols.ts";
import { openByteSource } from "./sources.ts";

function path(source: ExternalFieldSource): string {
  const value = source.kind === "file" ? source.name : new URL(source.url).pathname;
  return value.toLowerCase();
}

function cloneBatch(batch: FieldBatch): FieldBatch {
  if (batch.kind === "scalar") return { ...batch, mask: batch.mask.slice(), values: batch.values.slice() };
  if (batch.kind === "vector") return {
    ...batch, east: batch.east.slice(), mask: batch.mask.slice(), north: batch.north.slice(),
  };
  if (batch.kind === "lines") return { ...batch, positions: batch.positions.slice(), values: batch.values?.slice() };
  if (batch.kind === "points") return { ...batch, positions: batch.positions.slice(), values: batch.values?.slice() };
  return { ...batch, values: batch.values.slice(), x: batch.x.slice(), y: batch.y.slice() };
}

function requestKey(fieldId: number, request: FieldReadRequest): string {
  const indices = Object.entries(request.indices ?? {}).sort(([first], [second]) => first.localeCompare(second));
  return JSON.stringify([fieldId, request.kind, request.variableId, request.vectorVariableId, request.bounds,
    request.width, request.height, request.contourLevels, indices, request.resampling]);
}

function atIndex(request: FieldReadRequest, axis: string, index: number): FieldReadRequest {
  return { ...request, indices: { ...request.indices, [axis]: index } };
}

function timeAxis(dataset: FieldDataset, request: FieldSelection): FieldVariable["axes"][number] | undefined {
  const variable = request.variableId === undefined ? dataset.metadata.variables[0]
    : dataset.metadata.variables.find(candidate => candidate.id === request.variableId);
  return variable?.axes.find(axis => axis.role === "time");
}

function interpolate(first: FieldBatch, second: FieldBatch, fraction: number, generation: number): FieldBatch {
  if (first.kind !== second.kind) throw new FieldError("invalid-metadata", "Time slices returned different batch kinds.");
  if (first.kind === "scalar" && second.kind === "scalar") {
    if (first.values.length !== second.values.length) throw new FieldError("invalid-metadata", "Time slices have different raster shapes.");
    const values = new Float32Array(first.values.length);
    const mask = new Uint8Array(first.mask.length);
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < values.length; index++) {
      mask[index] = (first.mask[index] ?? 0) & (second.mask[index] ?? 0);
      if (mask[index] !== 1) {
        values[index] = Number.NaN;
        continue;
      }
      const value = (first.values[index] ?? 0) * (1 - fraction) + (second.values[index] ?? 0) * fraction;
      values[index] = value;
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
    return { ...first, generation, mask, max: Number.isFinite(max) ? max : 0, min: Number.isFinite(min) ? min : 0, values };
  }
  if (first.kind === "vector" && second.kind === "vector") {
    if (first.east.length !== second.east.length) throw new FieldError("invalid-metadata", "Time slices have different vector shapes.");
    const east = new Float32Array(first.east.length);
    const north = new Float32Array(first.north.length);
    const mask = new Uint8Array(first.mask.length);
    for (let index = 0; index < east.length; index++) {
      mask[index] = (first.mask[index] ?? 0) & (second.mask[index] ?? 0);
      if (mask[index] !== 1) continue;
      east[index] = (first.east[index] ?? 0) * (1 - fraction) + (second.east[index] ?? 0) * fraction;
      north[index] = (first.north[index] ?? 0) * (1 - fraction) + (second.north[index] ?? 0) * fraction;
    }
    return { ...first, east, generation, mask, north };
  }
  if (first.kind === "section" && second.kind === "section") {
    if (first.values.length !== second.values.length) throw new FieldError("invalid-metadata", "Time slices have different section shapes.");
    return { ...first, generation, values: Float32Array.from(first.values,
      (value, index) => value * (1 - fraction) + (second.values[index] ?? value) * fraction) };
  }
  throw new FieldError("invalid-request", "Fractional time selection is available for scalar, vector, and section fields.");
}

function magic(bytes: Uint8Array): "geotiff" | "netcdf" | "las" | "zip" | "json" | undefined {
  if ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0)
    || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 0x2a)) return "geotiff";
  if (bytes[0] === 0x43 && bytes[1] === 0x44 && bytes[2] === 0x46
    || bytes[0] === 0x89 && bytes[1] === 0x48 && bytes[2] === 0x44 && bytes[3] === 0x46) return "netcdf";
  if (new TextDecoder().decode(bytes.subarray(0, 4)) === "LASF") return "las";
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return "zip";
  const first = bytes.find(value => value > 0x20);
  if (first === 0x7b || first === 0x5b) return "json";
  return undefined;
}

export async function openField(source: ExternalFieldSource, signal?: AbortSignal): Promise<FieldDataset> {
  signal?.throwIfAborted();
  if (source.kind === "file" && source.bytes.byteLength > MAX_LOCAL_FILE_BYTES) {
    throw new FieldError("size-limit", "Local scientific files may not exceed 100 MB.");
  }
  const name = path(source);
  if (source.kind === "url" && /\/imageserver\/?$/u.test(name)) return ImageServiceDataset.open(source.url, signal);
  if (source.kind === "url" && (name.endsWith(".zarr") || name.endsWith(".zarr/"))) {
    return ZarrDataset.open(source.url, signal);
  }
  if (name.endsWith(".tif") || name.endsWith(".tiff")) return GeoTiffFieldDataset.open(source, signal);
  const bytes = await openByteSource(source, signal);
  if (name.endsWith(".geojson")) return openGeoJson(bytes, signal);
  if (name.endsWith(".zip")) return openShapefile(bytes, signal);
  if (name.endsWith(".copc.laz")) return CopcDataset.open(bytes);
  if (name.endsWith(".las")) return LasDataset.open(bytes, "las", signal);
  if (name.endsWith(".laz")) return LasDataset.open(bytes, "laz", signal);
  if (name.endsWith(".nc") || name.endsWith(".nc4") || name.endsWith(".cdf")) {
    return FieldglassDataset.open(bytes, signal);
  }
  const signature = magic(await bytes.read(0, Math.min(16, bytes.size), signal));
  if (signature === "geotiff") return GeoTiffFieldDataset.open(source, signal);
  if (signature === "netcdf") return FieldglassDataset.open(bytes, signal);
  if (signature === "las") return LasDataset.open(bytes, "las", signal);
  if (signature === "zip") return openShapefile(bytes, signal);
  if (signature === "json") return openGeoJson(bytes, signal);
  throw new FieldError("unsupported", "Supported scientific sources are GeoTIFF/COG, NetCDF, Zarr, ArcGIS image services, GeoJSON, zipped Shapefile, LAS/LAZ, and COPC.");
}

export class ScientificFieldManager implements ScientificFieldService {
  private readonly cache = new ByteLruCache<string, FieldBatch>(192 * 1_024 * 1_024, () => undefined, 3);
  private readonly datasets = new Map<number, FieldDataset>();
  private readonly prefetches = new Map<number, { abort: AbortController; timer: ReturnType<typeof setTimeout> }>();
  private generation = 0;
  private nextId = 0;
  private opening = 0;

  constructor(private readonly providers: Readonly<Record<string, (signal?: AbortSignal) => Promise<FieldDataset>>> = {}) {}

  async open(source: FieldSource, signal?: AbortSignal): Promise<OpenFieldResult> {
    signal?.throwIfAborted();
    if (this.datasets.size + this.opening >= 3) throw new FieldError("size-limit", "Close an open scientific layer before opening another one.");
    this.opening++;
    try {
      const provider = source.kind === "provider" && Object.hasOwn(this.providers, source.id) ? this.providers[source.id] : undefined;
      if (source.kind === "provider" && !provider) throw new FieldError("unsupported", `Unknown scientific field provider: ${source.id}.`);
      const dataset = source.kind === "provider" ? await provider!(signal) : await openField(source, signal);
      let metadata;
      try {
        signal?.throwIfAborted();
        metadata = structuredClone(dataset.metadata);
        signal?.throwIfAborted();
      } catch (error) {
        dataset.close();
        throw error;
      }
      const fieldId = ++this.nextId;
      this.datasets.set(fieldId, dataset);
      return { fieldId, metadata };
    } finally {
      this.opening--;
    }
  }

  async read(fieldId: number, request: FieldReadRequest, signal?: AbortSignal): Promise<FieldBatch> {
    signal?.throwIfAborted();
    const dataset = this.datasets.get(fieldId);
    if (!dataset) throw new FieldError("invalid-request", `Unknown open field: ${fieldId}.`);
    const axis = timeAxis(dataset, request);
    const position = axis === undefined ? undefined : request.indices?.[axis.name] ?? 0;
    if (axis && position !== undefined && (!Number.isFinite(position) || position < 0 || position > axis.length - 1)) {
      throw new FieldError("invalid-request", `Time position ${position} is outside dimension ${axis.name}.`);
    }
    let result: FieldBatch;
    if (axis && position !== undefined && !Number.isInteger(position)) {
      const lower = Math.floor(position);
      const upper = Math.ceil(position);
      const first = await this.readExact(fieldId, dataset, atIndex(request, axis.name, lower), signal);
      const second = await this.readExact(fieldId, dataset, atIndex(request, axis.name, upper), signal);
      result = interpolate(first, second, position - lower, ++this.generation);
      this.prefetch(fieldId, dataset, atIndex(request, axis.name, (upper + 1) % axis.length));
    } else {
      result = await this.readExact(fieldId, dataset, request, signal);
      if (axis && position !== undefined && axis.length > 1) {
        this.prefetch(fieldId, dataset, atIndex(request, axis.name, (position + 1) % axis.length));
      }
    }
    return result;
  }

  async probe(fieldId: number, request: FieldProbeRequest, signal?: AbortSignal): Promise<FieldProbe> {
    signal?.throwIfAborted();
    if (!Number.isFinite(request.longitude) || !Number.isFinite(request.latitude)
      || Math.abs(request.longitude) > 180 || Math.abs(request.latitude) > 90) {
      throw new FieldError("invalid-request", "Inspection needs a finite geographic location.");
    }
    const dataset = this.datasets.get(fieldId);
    if (!dataset) throw new FieldError("invalid-request", `Unknown open field: ${fieldId}.`);
    if (!dataset.probe) throw new FieldError("unsupported", "This field does not expose native raster inspection.");
    const axis = timeAxis(dataset, request);
    const position = axis === undefined ? 0 : request.indices?.[axis.name] ?? 0;
    if (axis && (!Number.isFinite(position) || position < 0 || position > axis.length - 1)) {
      throw new FieldError("invalid-request", `Time position ${position} is outside dimension ${axis.name}.`);
    }
    if (!axis || Number.isInteger(position)) return dataset.probe(request, signal);
    const first = await dataset.probe({ ...request, indices: { ...request.indices, [axis.name]: Math.floor(position) } }, signal);
    const second = await dataset.probe({ ...request, indices: { ...request.indices, [axis.name]: Math.ceil(position) } }, signal);
    signal?.throwIfAborted();
    const fraction = position - Math.floor(position);
    return { ...first, value: first.value === null || second.value === null ? null
      : first.value * (1 - fraction) + second.value * fraction };
  }

  private async readExact(fieldId: number, dataset: FieldDataset, request: FieldReadRequest, signal?: AbortSignal): Promise<FieldBatch> {
    const key = requestKey(fieldId, request);
    const cached = this.cache.get(key);
    if (cached) return cloneBatch(cached);
    const result = await dataset.read(request, ++this.generation, signal);
    signal?.throwIfAborted();
    this.cache.set(key, result, fieldBatchBytes(result));
    return cloneBatch(result);
  }

  private prefetch(fieldId: number, dataset: FieldDataset, request: FieldReadRequest): void {
    const previous = this.prefetches.get(fieldId);
    if (previous) {
      clearTimeout(previous.timer);
      previous.abort.abort();
    }
    const abort = new AbortController();
    const timer = setTimeout(() => {
      void this.readExact(fieldId, dataset, request, abort.signal).catch(() => undefined).finally(() => {
        if (this.prefetches.get(fieldId)?.abort === abort) this.prefetches.delete(fieldId);
      });
    }, 0);
    this.prefetches.set(fieldId, { abort, timer });
  }

  close(fieldId: number): Promise<void> {
    const prefetch = this.prefetches.get(fieldId);
    if (prefetch) {
      clearTimeout(prefetch.timer);
      prefetch.abort.abort();
      this.prefetches.delete(fieldId);
    }
    const dataset = this.datasets.get(fieldId);
    if (dataset) dataset.close();
    this.datasets.delete(fieldId);
    this.cache.clear();
    return Promise.resolve();
  }

  closeAll(): void {
    for (const { abort, timer } of this.prefetches.values()) {
      clearTimeout(timer);
      abort.abort();
    }
    this.prefetches.clear();
    for (const dataset of this.datasets.values()) dataset.close();
    this.datasets.clear();
    this.cache.clear();
  }
}

import { FieldglassDataset, ZarrDataset } from "./fieldglass.ts";
import { openGeoJson, openShapefile } from "./features.ts";
import { GeoTiffFieldDataset } from "./geotiff.ts";
import { ByteLruCache } from "./memory.ts";
import { CopcDataset, LasDataset } from "./points.ts";
import {
  FieldError, MAX_LOCAL_FILE_BYTES, fieldBatchBytes, type FieldBatch, type FieldDataset, type FieldReadRequest,
  type FieldSource, type OpenFieldResult, type ScientificFieldService,
} from "./protocols.ts";
import { openByteSource } from "./sources.ts";

function path(source: FieldSource): string {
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
    request.width, request.height, request.contourLevels, indices]);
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

export async function openField(source: FieldSource, signal?: AbortSignal): Promise<FieldDataset> {
  signal?.throwIfAborted();
  if (source.kind === "file" && source.bytes.byteLength > MAX_LOCAL_FILE_BYTES) {
    throw new FieldError("size-limit", "Local scientific files may not exceed 100 MB.");
  }
  const name = path(source);
  if (source.kind === "url" && (name.endsWith(".zarr") || name.endsWith(".zarr/"))) {
    return ZarrDataset.open(source.url, signal);
  }
  if (name.endsWith(".tif") || name.endsWith(".tiff")) return GeoTiffFieldDataset.open(source);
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
  if (signature === "geotiff") return GeoTiffFieldDataset.open(source);
  if (signature === "netcdf") return FieldglassDataset.open(bytes, signal);
  if (signature === "las") return LasDataset.open(bytes, "las", signal);
  if (signature === "zip") return openShapefile(bytes, signal);
  if (signature === "json") return openGeoJson(bytes, signal);
  throw new FieldError("unsupported", "Supported scientific sources are GeoTIFF/COG, NetCDF, Zarr, GeoJSON, zipped Shapefile, LAS/LAZ, and COPC.");
}

export class ScientificFieldManager implements ScientificFieldService {
  private readonly cache = new ByteLruCache<string, FieldBatch>(192 * 1_024 * 1_024, () => undefined, 3);
  private readonly datasets = new Map<number, FieldDataset>();
  private generation = 0;
  private nextId = 0;

  async open(source: FieldSource, signal?: AbortSignal): Promise<OpenFieldResult> {
    if (this.datasets.size >= 3) throw new FieldError("size-limit", "Close an open scientific layer before opening another one.");
    const dataset = await openField(source, signal);
    if (signal?.aborted) {
      dataset.close();
      signal.throwIfAborted();
    }
    const fieldId = ++this.nextId;
    this.datasets.set(fieldId, dataset);
    return { fieldId, metadata: dataset.metadata };
  }

  async read(fieldId: number, request: FieldReadRequest, signal?: AbortSignal): Promise<FieldBatch> {
    signal?.throwIfAborted();
    const dataset = this.datasets.get(fieldId);
    if (!dataset) throw new FieldError("invalid-request", `Unknown open field: ${fieldId}.`);
    const key = requestKey(fieldId, request);
    const cached = this.cache.get(key);
    if (cached) return cloneBatch(cached);
    const result = await dataset.read(request, ++this.generation, signal);
    signal?.throwIfAborted();
    this.cache.set(key, result, fieldBatchBytes(result));
    return cloneBatch(result);
  }

  close(fieldId: number): Promise<void> {
    const dataset = this.datasets.get(fieldId);
    if (dataset) dataset.close();
    this.datasets.delete(fieldId);
    this.cache.clear();
    return Promise.resolve();
  }

  closeAll(): void {
    for (const dataset of this.datasets.values()) dataset.close();
    this.datasets.clear();
    this.cache.clear();
  }
}

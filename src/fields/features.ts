import shp from "shpjs";
import { FieldError, type FieldBatch, type FieldDataset, type FieldMetadata, type FieldReadRequest } from "./protocols.ts";
import type { ByteSource } from "./sources.ts";

interface Geometry {
  coordinates?: unknown;
  type?: unknown;
}

interface Feature {
  geometry?: Geometry | null;
  type?: unknown;
}

interface FeatureCollection {
  features?: Feature[];
  type?: unknown;
}

function zipEntries(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let offset = bytes.byteLength - 22; offset >= Math.max(0, bytes.byteLength - 65_557); offset--) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      end = offset;
      break;
    }
  }
  if (end < 0) throw new FieldError("decode", "Shapefile ZIP has no end-of-directory record.");
  const count = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true);
  const names: string[] = [];
  for (let entry = 0; entry < count; entry++) {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50) {
      throw new FieldError("decode", "Shapefile ZIP directory is invalid.");
    }
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const entryEnd = offset + 46 + nameLength + extraLength + commentLength;
    if (entryEnd > bytes.byteLength) throw new FieldError("decode", "Shapefile ZIP directory is truncated.");
    names.push(new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength)));
    offset = entryEnd;
  }
  return names;
}

function lineSegments(collections: readonly FeatureCollection[], generation: number): FieldBatch {
  const positions: number[] = [];
  const addLine = (coordinates: unknown): void => {
    if (!Array.isArray(coordinates)) throw new FieldError("decode", "Contour coordinates must be arrays.");
    for (let index = 1; index < coordinates.length; index++) {
      const first: unknown = coordinates[index - 1];
      const second: unknown = coordinates[index];
      if (!Array.isArray(first) || !Array.isArray(second)
        || !first.slice(0, 2).every(Number.isFinite) || !second.slice(0, 2).every(Number.isFinite)) {
        throw new FieldError("decode", "Contour coordinates must contain finite longitude and latitude pairs.");
      }
      positions.push(Number(first[0]), Number(first[1]), Number(second[0]), Number(second[1]));
    }
  };
  for (const collection of collections) {
    if (collection.type !== "FeatureCollection" || !Array.isArray(collection.features)) {
      throw new FieldError("decode", "Expected a GeoJSON FeatureCollection.");
    }
    for (const feature of collection.features) {
      const geometry = feature.geometry;
      if (!geometry) continue;
      if (geometry.type === "LineString") addLine(geometry.coordinates);
      else if (geometry.type === "MultiLineString") {
        if (!Array.isArray(geometry.coordinates)) throw new FieldError("decode", "MultiLineString coordinates are invalid.");
        for (const line of geometry.coordinates) addLine(line);
      }
    }
  }
  return { generation, kind: "lines", positions: Float32Array.from(positions) };
}

class FeatureDataset implements FieldDataset {
  readonly metadata: FieldMetadata;

  constructor(name: string, format: "geojson" | "shapefile", private readonly collections: readonly FeatureCollection[]) {
    this.metadata = {
      defaultKind: "features",
      id: name,
      name,
      format,
      provenance: [{ id: name, label: name }],
      topology: { crs: "EPSG:4326", kind: "mesh" },
      variables: [],
    };
  }

  close(): void { /* GeoJSON owns no external resources. */ }

  read(request: FieldReadRequest, generation: number, signal?: AbortSignal): Promise<FieldBatch> {
    signal?.throwIfAborted();
    if (request.kind !== undefined && request.kind !== "features" && request.kind !== "contours") {
      return Promise.reject(new FieldError("invalid-request", "A contour file can only produce line features."));
    }
    return Promise.resolve(lineSegments(this.collections, generation));
  }
}

export async function openGeoJson(source: ByteSource, signal?: AbortSignal): Promise<FieldDataset> {
  const bytes = await source.readAll(signal);
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new FieldError("decode", "GeoJSON is not valid JSON.");
  }
  return new FeatureDataset(source.name, "geojson", [payload as FeatureCollection]);
}

export async function openShapefile(source: ByteSource, signal?: AbortSignal): Promise<FieldDataset> {
  const bytes = await source.readAll(signal);
  signal?.throwIfAborted();
  const entries = zipEntries(bytes);
  const lower = new Set(entries.map(entry => entry.toLowerCase()));
  for (const shape of entries.filter(entry => entry.toLowerCase().endsWith(".shp"))) {
    if (!lower.has(`${shape.slice(0, -4)}.prj`.toLowerCase())) {
      throw new FieldError("invalid-metadata", `Shapefile layer ${shape} needs a matching .prj coordinate system.`);
    }
  }
  let payload: unknown;
  try {
    payload = await shp(bytes);
  } catch (error) {
    throw new FieldError("decode", `Shapefile could not be decoded: ${String(error)}`);
  }
  return new FeatureDataset(source.name, "shapefile", Array.isArray(payload) ? payload : [payload as FeatureCollection]);
}

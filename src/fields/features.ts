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
  let payload: unknown;
  try {
    payload = await shp(bytes);
  } catch (error) {
    throw new FieldError("decode", `Shapefile could not be decoded: ${String(error)}`);
  }
  return new FeatureDataset(source.name, "shapefile", Array.isArray(payload) ? payload : [payload as FeatureCollection]);
}

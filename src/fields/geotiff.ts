import { fromArrayBuffer, fromUrl, type GeoTIFF, type GeoTIFFImage } from "geotiff";
import type { Bounds } from "../domain/geo.ts";
import { contoursFromRaster } from "./contours.ts";
import {
  FieldError, type FieldBatch, type FieldDataset, type FieldMetadata, type FieldReadRequest, type FieldSource,
  type ScalarTile,
} from "./protocols.ts";

function band(id: string | undefined, count: number): number {
  const index = Number(id ?? 0);
  if (!Number.isSafeInteger(index) || index < 0 || index >= count) {
    throw new FieldError("invalid-request", `Unknown GeoTIFF band: ${id ?? "(none)"}.`);
  }
  return index;
}

function rasterRange(values: Float32Array, mask: Uint8Array): [number, number] {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < values.length; index++) {
    if (mask[index] !== 1) continue;
    const value = values[index];
    if (value !== undefined) {
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  }
  return min === Number.POSITIVE_INFINITY ? [0, 0] : [min, max];
}

export class GeoTiffFieldDataset implements FieldDataset {
  readonly metadata: FieldMetadata;

  private constructor(private readonly tiff: GeoTIFF, private readonly image: GeoTIFFImage, name: string) {
    const keys = image.getGeoKeys();
    if (keys?.GeographicTypeGeoKey !== 4326) {
      void tiff.close();
      throw new FieldError("invalid-metadata", "GeoTIFF overlays must declare EPSG:4326; projected rasters require explicit reprojection metadata support.");
    }
    const bounds = image.getBoundingBox() as Bounds;
    const [dx, dy] = image.getResolution();
    const width = image.getWidth();
    const height = image.getHeight();
    if (dx === undefined || dy === undefined) throw new FieldError("invalid-metadata", "GeoTIFF affine georeferencing is incomplete.");
    this.metadata = {
      defaultKind: "scalar",
      format: "geotiff", id: name, name, provenance: [{ id: name, label: name }],
      topology: { affine: [bounds[0], bounds[3], dx, dy], crs: "EPSG:4326", height, kind: "regular", width },
      variables: Array.from({ length: image.getSamplesPerPixel() }, (_, index) => ({
        axes: [
          { length: height, name: "latitude", role: "y", units: "degrees_north" },
          { length: width, name: "longitude", role: "x", units: "degrees_east" },
        ],
        id: String(index), kind: "scalar" as const, name: `Band ${index + 1}`,
      })),
    };
  }

  static async open(source: FieldSource): Promise<GeoTiffFieldDataset> {
    try {
      const tiff = source.kind === "file" ? await fromArrayBuffer(source.bytes) : await fromUrl(source.url, { cacheSize: 32 });
      const image = await tiff.getImage();
      return new GeoTiffFieldDataset(tiff, image, source.kind === "file" ? source.name : source.url);
    } catch (error) {
      if (error instanceof FieldError) throw error;
      throw new FieldError("decode", `GeoTIFF could not be opened: ${String(error)}`);
    }
  }

  close(): void {
    void this.tiff.close();
  }

  async read(request: FieldReadRequest, generation: number, signal?: AbortSignal): Promise<FieldBatch> {
    signal?.throwIfAborted();
    if (request.kind === "section" || request.kind === "points" || request.kind === "features") {
      throw new FieldError("invalid-request", "A GeoTIFF produces scalar, vector, or contour fields.");
    }
    const scalar = await this.scalar(band(request.variableId, this.image.getSamplesPerPixel()), request, generation, signal);
    if (request.kind === "contours" || request.contourLevels) {
      return contoursFromRaster(scalar, request.contourLevels ?? [], generation);
    }
    if (request.kind !== "vector") return scalar;
    const north = await this.scalar(band(request.vectorVariableId, this.image.getSamplesPerPixel()), request, generation, signal);
    for (let index = 0; index < scalar.mask.length; index++) scalar.mask[index] &= north.mask[index] ?? 0;
    return {
      bounds: scalar.bounds, east: scalar.values, generation, height: scalar.height, kind: "vector",
      mask: scalar.mask, north: north.values, topology: scalar.topology, width: scalar.width,
    };
  }

  private async scalar(sample: number, request: FieldReadRequest, generation: number, signal?: AbortSignal): Promise<ScalarTile> {
    const bounds = request.bounds ?? this.image.getBoundingBox() as Bounds;
    const width = request.width ?? Math.min(this.image.getWidth(), 1024);
    const height = request.height ?? Math.min(this.image.getHeight(), 512);
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1
      || width * height > 16_777_216) throw new FieldError("invalid-request", "Invalid GeoTIFF output dimensions.");
    const raster = await this.tiff.readRasters({
      bbox: bounds, height, interleave: true, resampleMethod: "bilinear", samples: [sample], signal, width,
    });
    if (Array.isArray(raster)) throw new FieldError("decode", "GeoTIFF interleaved raster decode failed.");
    const values = Float32Array.from(raster);
    const mask = new Uint8Array(values.length);
    const noData = this.image.getGDALNoData();
    for (let index = 0; index < values.length; index++) {
      const value = values[index];
      mask[index] = value !== undefined && Number.isFinite(value) && value !== noData ? 1 : 0;
      if (mask[index] === 0) values[index] = Number.NaN;
    }
    const [min, max] = rasterRange(values, mask);
    const [west, south, east, north] = bounds;
    return {
      bounds, generation, height, kind: "scalar", mask, max, min,
      topology: { affine: [west, north, (east - west) / Math.max(1, width - 1),
        (south - north) / Math.max(1, height - 1)], crs: "EPSG:4326", height, kind: "regular", width },
      values, width,
    };
  }
}

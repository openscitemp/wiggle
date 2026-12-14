import { fromArrayBuffer, fromUrl, type GeoTIFF, type GeoTIFFImage } from "geotiff";
import { contoursFromRaster } from "./contours.ts";
import {
  FieldError, type FieldBatch, type FieldDataset, type FieldMetadata, type FieldReadRequest, type FieldSource,
  type ScalarTile, type FieldProbe, type FieldProbeRequest,
} from "./protocols.ts";
import { GeoTiffSampler } from "./geotiff-grid.ts";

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
  private readonly sampler: GeoTiffSampler;
  private overviews: Promise<GeoTiffSampler[]> | undefined;

  private constructor(private readonly tiff: GeoTIFF, private readonly image: GeoTIFFImage, name: string) {
    this.sampler = new GeoTiffSampler(image);
    const width = image.getWidth();
    const height = image.getHeight();
    this.metadata = {
      defaultKind: "scalar",
      format: "geotiff", id: name, name, provenance: [{ id: name, label: name }],
      topology: this.sampler.mapper.topology,
      variables: Array.from({ length: image.getSamplesPerPixel() }, (_, index) => ({
        axes: [
          { length: height, name: "latitude", role: "y", units: "degrees_north" },
          { length: width, name: "longitude", role: "x", units: "degrees_east" },
        ],
        id: String(index), kind: "scalar" as const, name: `Band ${index + 1}`,
      })),
    };
  }

  static async open(source: FieldSource, signal?: AbortSignal): Promise<GeoTiffFieldDataset> {
    let tiff: GeoTIFF | undefined;
    try {
      tiff = source.kind === "file" ? await fromArrayBuffer(source.bytes, signal) : await fromUrl(source.url, { cacheSize: 32 }, signal);
      const image = await tiff.getImage();
      signal?.throwIfAborted();
      return new GeoTiffFieldDataset(tiff, image, source.kind === "file" ? source.name : source.url);
    } catch (error) {
      await tiff?.close();
      signal?.throwIfAborted();
      if (error instanceof FieldError) throw error;
      throw new FieldError("decode", `GeoTIFF could not be opened: ${String(error)}`);
    }
  }

  close(): void {
    void this.tiff.close();
  }

  async probe(request: FieldProbeRequest, signal?: AbortSignal): Promise<FieldProbe> {
    signal?.throwIfAborted();
    const [x, y] = this.sampler.mapper.pixelAt(request.longitude, request.latitude);
    const nativeColumn = this.image.pixelIsArea() ? Math.floor(x) : Math.round(x);
    const period = this.sampler.mapper.periodicColumns;
    const column = period ? nativeColumn % period : nativeColumn;
    const row = this.image.pixelIsArea() ? Math.floor(y) : Math.round(y);
    if (!Number.isFinite(column) || !Number.isFinite(row)
      || column < 0 || row < 0 || column >= this.image.getWidth() || row >= this.image.getHeight()) return { value: null };
    const values = await this.image.readRasters({
      interleave: true, samples: [band(request.variableId, this.image.getSamplesPerPixel())], signal,
      window: [column, row, column + 1, row + 1],
    });
    signal?.throwIfAborted();
    const value = Number(values[0]);
    return { column, row, value: Number.isFinite(value) && value !== this.image.getGDALNoData() ? value : null };
  }

  async read(request: FieldReadRequest, generation: number, signal?: AbortSignal): Promise<FieldBatch> {
    signal?.throwIfAborted();
    if (request.kind === "vector") {
      throw new FieldError("unsupported", "GeoTIFF bands have no declared vector component frame.");
    }
    if (request.kind === "section" || request.kind === "points" || request.kind === "features") {
      throw new FieldError("invalid-request", "A GeoTIFF produces scalar or contour fields.");
    }
    const scalar = await this.scalar(band(request.variableId, this.image.getSamplesPerPixel()), request, generation, signal);
    if (request.kind === "contours" || request.contourLevels) {
      return contoursFromRaster(scalar, request.contourLevels ?? [], generation);
    }
    return scalar;
  }

  private async scalar(sample: number, request: FieldReadRequest, generation: number, signal?: AbortSignal): Promise<ScalarTile> {
    const bounds = request.bounds ?? this.sampler.mapper.bounds;
    const width = request.width ?? Math.min(this.image.getWidth(), 1024);
    const height = request.height ?? Math.min(this.image.getHeight(), 512);
    const sampler = await this.displaySampler(bounds, width, height);
    signal?.throwIfAborted();
    const { values, mask } = await sampler.sampleBounds(bounds, width, height, sample, signal);
    const [min, max] = rasterRange(values, mask);
    const [west, south, east, north] = bounds;
    return {
      bounds, generation, height, kind: "scalar", mask, max, min,
      topology: { affine: [west, north, (east - west) / Math.max(1, width - 1),
        (south - north) / Math.max(1, height - 1)], crs: "EPSG:4326", height, kind: "regular", width },
      values, width,
    };
  }

  private async displaySampler(bounds: ScalarTile["bounds"], width: number, height: number): Promise<GeoTiffSampler> {
    const [west, south, east, north] = bounds;
    const center = this.sampler.mapper.pixelAt((west + east) / 2, (south + north) / 2);
    const next = this.sampler.mapper.pixelAt((west + east) / 2 + (east - west) / Math.max(1, width - 1),
      (south + north) / 2 + (north - south) / Math.max(1, height - 1));
    const topology = this.sampler.mapper.topology;
    const target = this.sampler.mapper.axisAlignedGeographic && topology.kind === "regular"
      ? Math.min(Math.abs((east - west) / Math.max(1, width - 1) / topology.affine[2]),
        Math.abs((north - south) / Math.max(1, height - 1) / topology.affine[3]))
      : Math.min(Math.abs(next[0] - center[0]), Math.abs(next[1] - center[1]));
    this.overviews ??= (async () => {
      const samplers = [this.sampler];
      for (let index = 1, count = await this.tiff.getImageCount(); index < count; index++) {
        const image = await this.tiff.getImage(index);
        if ((Number(image.getFileDirectory().getValue("NewSubfileType")) & 1) === 0) continue;
        samplers.push(new GeoTiffSampler(image, false, this.image));
      }
      return samplers.sort((a, b) => b.image.getWidth() - a.image.getWidth());
    })();
    let selected = this.sampler;
    for (const sampler of await this.overviews) {
      const reduction = Math.max(this.image.getWidth() / sampler.image.getWidth(), this.image.getHeight() / sampler.image.getHeight());
      if (reduction <= target) selected = sampler;
    }
    return selected;
  }
}

import type { GeoTIFF, GeoTIFFImage } from "geotiff";
import { GeoTiffSampler } from "./geotiff-grid.ts";

/** Data-resolution selection shared by terrain and scientific raster consumers. */
export class GeoTiffRaster {
  readonly native: GeoTiffSampler;
  private overviews?: Promise<GeoTiffSampler[]>;

  constructor(private readonly tiff: GeoTIFF, image: GeoTIFFImage, private readonly zeroIsNoData = false) {
    this.native = new GeoTiffSampler(image, zeroIsNoData);
  }

  close(): void { void this.tiff.close(); }

  async samplerFor(longitudes: Float64Array, latitudes: Float64Array, signal?: AbortSignal): Promise<GeoTiffSampler> {
    signal?.throwIfAborted();
    if (longitudes.length === 1 && latitudes.length === 1) return this.native;
    const longitude = longitudes[Math.floor(longitudes.length / 2)] ?? 0;
    const latitude = latitudes[Math.floor(latitudes.length / 2)] ?? 0;
    const center = this.native.mapper.pixelAt(longitude, latitude);
    const nextX = this.native.mapper.pixelAt(longitude + (longitudes[1] ?? longitude) - (longitudes[0] ?? longitude), latitude);
    const nextY = this.native.mapper.pixelAt(longitude, latitude + (latitudes[1] ?? latitude) - (latitudes[0] ?? latitude));
    const target = Math.min(longitudes.length > 1 ? Math.hypot(nextX[0] - center[0], nextX[1] - center[1]) : Infinity,
      latitudes.length > 1 ? Math.hypot(nextY[0] - center[0], nextY[1] - center[1]) : Infinity);
    if (!(target >= 2)) return this.native;
    this.overviews ??= this.loadOverviews().catch((error: unknown) => { this.overviews = undefined; throw error; });
    let selected = this.native;
    for (const sampler of await this.overviews) {
      const reduction = Math.max(this.native.image.getWidth() / sampler.image.getWidth(),
        this.native.image.getHeight() / sampler.image.getHeight());
      if (reduction <= target) selected = sampler;
    }
    signal?.throwIfAborted();
    return selected;
  }

  private async loadOverviews(): Promise<GeoTiffSampler[]> {
    const samplers: GeoTiffSampler[] = [];
    for (let index = 1, count = await this.tiff.getImageCount(); index < count; index++) {
      const image = await this.tiff.getImage(index);
      const flags = Number(image.getFileDirectory().getValue("NewSubfileType"));
      if ((flags & 1) === 0 || (flags & 4) !== 0) continue;
      samplers.push(new GeoTiffSampler(image, this.zeroIsNoData, this.native.image));
    }
    return samplers.sort((a, b) => b.image.getWidth() - a.image.getWidth());
  }
}

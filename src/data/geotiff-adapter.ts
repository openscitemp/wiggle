import { fromArrayBuffer } from "geotiff";
import { intersectsBounds, type Bounds } from "../domain/geo.ts";
import type { Fetcher } from "../common/fetch.ts";
import { GeoTiffRaster } from "../fields/geotiff-raster.ts";
import { openRemoteGeoTiff } from "../fields/geotiff-http.ts";
import { readBoundedResponse } from "../fields/sources.ts";
import type {
  DataAdapterDefinition, GeoTiffAdapterDefinition, GridExpectation, RasterAdapter, RasterAsset,
} from "./protocols.ts";
import { createDriverFactory, type DriverProvider } from "../common/drivers.ts";
import { optionalBoolean } from "../common/validation.ts";
import { abortable, TaskPool } from "../common/task-pool.ts";

async function openImage(url: string, wholeFile: boolean, fetcher: Fetcher, zeroIsNoData: boolean, signal: AbortSignal): Promise<GeoTiffRaster> {
  const tiff = wholeFile
    ? await fromArrayBuffer(await fetchFile(url, fetcher, signal), signal)
    : await openRemoteGeoTiff(url, fetcher, signal);
  try {
    const image = await tiff.getImage();
    const keys = image.getGeoKeys();
    const [dx, dy] = image.getResolution();
    if (keys?.GeographicTypeGeoKey !== 4326
      || (keys.VerticalCSTypeGeoKey && keys.VerticalCSTypeGeoKey !== 3855)
      || dx === undefined || dy === undefined || !(dx > 0 && dy < 0)) {
      throw new Error("Expected a north-up EPSG:4326 terrain grid using EGM2008 elevations.");
    }
    return new GeoTiffRaster(tiff, image, zeroIsNoData);
  } catch (error) { await tiff.close(); throw error; }
}

async function fetchFile(url: string, fetcher: Fetcher, signal: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetcher(url, { cache: "no-store", credentials: "omit", signal });
  if (!response.ok) throw new Error(`Terrain request failed with HTTP ${response.status}.`);
  return (await readBoundedResponse(response)).buffer;
}

function extentMatches(first: Bounds, second: Bounds): boolean {
  return first.every((value, index) => Math.abs(value - (second[index] ?? Number.NaN)) < 1e-6);
}

function geoTiffDefinition(definition: DataAdapterDefinition): GeoTiffAdapterDefinition {
  return {
    type: "geotiff",
    wholeFile: optionalBoolean(definition.wholeFile, "geotiff.wholeFile"),
    zeroIsNoData: optionalBoolean(definition.zeroIsNoData, "geotiff.zeroIsNoData"),
  };
}

export class GeoTiffElevationAdapter implements RasterAdapter {
  private readonly images = new Map<string, { pending: Promise<GeoTiffRaster>; controller: AbortController; users: number; ready: boolean }>();
  private readonly reads = new TaskPool(4);
  private readonly lifetime = new AbortController();

  constructor(private readonly definition: GeoTiffAdapterDefinition, private readonly fetcher: Fetcher) {}

  async covers(asset: RasterAsset, bounds: Bounds, signal?: AbortSignal): Promise<boolean> {
    return this.usingRaster(asset.href, signal, raster => Promise.resolve(intersectsBounds(raster.native.mapper.bounds, bounds)));
  }

  async loadGrid(asset: RasterAsset, expectation: GridExpectation, signal?: AbortSignal): Promise<Float32Array> {
    return this.usingRaster(asset.href, signal, async (raster, signal) => {
      const sampler = raster.native;
      const { image } = sampler;
      if (image.getWidth() !== expectation.width || image.getHeight() !== expectation.height
        || !extentMatches(sampler.mapper.bounds, expectation.bounds)) {
        throw new Error("The terrain overview does not match its declared grid.");
      }
      const data = await image.readRasters({ samples: [0], interleave: true, signal });
      const values = Float32Array.from(data);
      if (!values.some(value => value < 0) || !values.some(value => value > 0)) {
        throw new Error("The terrain overview is missing land or seafloor elevations.");
      }
      return values;
    });
  }

  async sampleGrid(
    asset: RasterAsset, longitudes: Float64Array, latitudes: Float64Array, signal?: AbortSignal,
  ): Promise<Float32Array> {
    return this.usingRaster(asset.href, signal, async (raster, signal) => {
      const sampler = await raster.samplerFor(longitudes, latitudes, signal);
      const { values, mask } = await sampler.sampleGrid(longitudes, latitudes, 0, signal);
      for (let index = 0; index < values.length; index++) if (mask[index] !== 1) values[index] = Number.NaN;
      return values;
    });
  }

  private usingRaster<Value>(href: string, signal: AbortSignal | undefined, read: (raster: GeoTiffRaster, signal: AbortSignal) => Promise<Value>): Promise<Value> {
    const combined = AbortSignal.any([this.lifetime.signal, ...(signal ? [signal] : [])]);
    return this.reads.run(async () => {
      let entry = this.images.get(href);
      this.images.delete(href);
      if (!entry) {
        const controller = new AbortController();
        const pending = openImage(href, this.definition.wholeFile === true, this.fetcher,
          this.definition.zeroIsNoData === true, controller.signal);
        entry = { pending, controller, users: 0, ready: false };
        const opened = entry;
        void pending.then(() => { opened.ready = true; }, () => {
          if (this.images.get(href) === opened) this.images.delete(href);
        });
      }
      this.images.set(href, entry);
      entry.users++;
      try {
        const result = await read(await abortable(entry.pending, combined), combined);
        combined.throwIfAborted();
        return result;
      } finally {
        entry.users--;
        if (entry.users === 0 && !entry.ready && this.images.get(href) === entry) this.evict(href);
        for (const [key, candidate] of this.images) {
          if (this.images.size <= 24) break;
          if (candidate.users === 0) this.evict(key);
        }
      }
    }, combined);
  }

  private evict(href: string): void {
    const entry = this.images.get(href);
    this.images.delete(href);
    entry?.controller.abort();
    void entry?.pending.then(raster => raster.close(), () => undefined);
  }

  close(): void {
    this.lifetime.abort();
    for (const key of this.images.keys()) this.evict(key);
  }
}

export type RasterAdapterProvider = DriverProvider<DataAdapterDefinition, [fetcher: Fetcher], RasterAdapter>;

export type RasterAdapterFactory = (definition: DataAdapterDefinition) => RasterAdapter;

const BUILT_IN_PROVIDERS: readonly RasterAdapterProvider[] = [{
  type: "geotiff",
  create: (definition, fetcher) => new GeoTiffElevationAdapter(geoTiffDefinition(definition), fetcher),
}];

export function createRasterAdapterFactory(
  fetcher: Fetcher = fetch,
  extensions: readonly RasterAdapterProvider[] = [],
): RasterAdapterFactory {
  const create = createDriverFactory([...BUILT_IN_PROVIDERS, ...extensions], "raster adapter");
  return definition => create(definition, fetcher);
}

export const createRasterAdapter = createRasterAdapterFactory();

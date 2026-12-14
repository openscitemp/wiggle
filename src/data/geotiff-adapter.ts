import { BaseClient, BaseResponse, fromArrayBuffer, fromCustomClient } from "geotiff";
import { intersectsBounds, type Bounds } from "../domain/geo.ts";
import { detachFetcher, type Fetcher } from "../common/fetch.ts";
import { GeoTiffSampler } from "../fields/geotiff-grid.ts";
import type {
  DataAdapterDefinition, GeoTiffAdapterDefinition, GridExpectation, RasterAdapter, RasterAsset,
} from "./protocols.ts";
import { createDriverFactory, type DriverProvider } from "../common/drivers.ts";
import { optionalBoolean } from "../common/validation.ts";

class AdapterResponse extends BaseResponse {
  constructor(private readonly response: Response) {
    super();
  }

  get status(): number {
    return this.response.status;
  }

  getHeader(name: string): string | undefined {
    return this.response.headers.get(name) ?? undefined;
  }

  getData(): Promise<ArrayBuffer> {
    return this.response.arrayBuffer();
  }
}

class AdapterClient extends BaseClient {
  private readonly fetcher: Fetcher;

  constructor(url: string, fetcher: Fetcher) {
    super(url);
    this.fetcher = detachFetcher(fetcher);
  }

  async request(options: RequestInit = {}): Promise<BaseResponse> {
    return new AdapterResponse(await this.fetcher(this.url, options));
  }
}

async function openImage(url: string, wholeFile: boolean, fetcher: Fetcher, zeroIsNoData: boolean): Promise<GeoTiffSampler> {
  const tiff = wholeFile
    ? await fromArrayBuffer(await fetchFile(url, fetcher))
    : await fromCustomClient(new AdapterClient(url, fetcher), { cacheSize: 32 });
  const image = await tiff.getImage();
  const keys = image.getGeoKeys();
  const [dx, dy] = image.getResolution();
  if (keys?.GeographicTypeGeoKey !== 4326
    || (keys.VerticalCSTypeGeoKey && keys.VerticalCSTypeGeoKey !== 3855)
    || dx === undefined || dy === undefined || !(dx > 0 && dy < 0)) {
    throw new Error("Expected a north-up EPSG:4326 terrain grid using EGM2008 elevations.");
  }
  return new GeoTiffSampler(image, zeroIsNoData);
}

async function fetchFile(url: string, fetcher: Fetcher): Promise<ArrayBuffer> {
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`Terrain request failed with HTTP ${response.status}.`);
  return response.arrayBuffer();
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
  private readonly images = new Map<string, Promise<GeoTiffSampler>>();

  constructor(private readonly definition: GeoTiffAdapterDefinition, private readonly fetcher: Fetcher) {}

  async covers(asset: RasterAsset, bounds: Bounds, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const extent = (await this.imageFor(asset.href)).mapper.bounds;
    signal?.throwIfAborted();
    return intersectsBounds(extent, bounds);
  }

  async loadGrid(asset: RasterAsset, expectation: GridExpectation): Promise<Float32Array> {
    const image = (await this.imageFor(asset.href)).image;
    if (image.getWidth() !== expectation.width || image.getHeight() !== expectation.height
      || !extentMatches(image.getBoundingBox() as Bounds, expectation.bounds)) {
      throw new Error("The terrain overview does not match its declared grid.");
    }
    const raster = await image.readRasters({ samples: [0], interleave: true });
    const values = Float32Array.from(raster);
    if (!values.some(value => value < 0) || !values.some(value => value > 0)) {
      throw new Error("The terrain overview is missing land or seafloor elevations.");
    }
    return values;
  }

  async sampleGrid(
    asset: RasterAsset, longitudes: Float64Array, latitudes: Float64Array, signal?: AbortSignal,
  ): Promise<Float32Array> {
    const { values, mask } = await (await this.imageFor(asset.href)).sampleGrid(longitudes, latitudes, 0, signal);
    for (let index = 0; index < values.length; index++) if (mask[index] !== 1) values[index] = Number.NaN;
    return values;
  }

  private imageFor(href: string): Promise<GeoTiffSampler> {
    let image = this.images.get(href);
    this.images.delete(href);
    image ??= openImage(href, this.definition.wholeFile === true, this.fetcher, this.definition.zeroIsNoData === true);
    this.images.set(href, image);
    void image.catch(() => {
      if (this.images.get(href) === image) this.images.delete(href);
    });
    if (this.images.size > 24) {
      const oldest = this.images.keys().next().value;
      if (oldest !== undefined) this.images.delete(oldest);
    }
    return image;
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

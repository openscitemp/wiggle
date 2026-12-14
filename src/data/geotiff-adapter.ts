import { BaseClient, BaseResponse, fromArrayBuffer, fromCustomClient, type GeoTIFFImage } from "geotiff";
import { bilinear, intersectsBounds, type Bounds } from "../domain/geo.ts";
import { detachFetcher, type Fetcher } from "../common/fetch.ts";
import type {
  DataAdapterDefinition, ElevationSampler, GeoTiffAdapterDefinition, GridExpectation, RasterAdapter, RasterAsset,
} from "./protocols.ts";
import { createDriverFactory, type DriverProvider } from "../common/drivers.ts";
import { optionalBoolean } from "../common/validation.ts";

const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value));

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

async function openImage(url: string, wholeFile: boolean, fetcher: Fetcher): Promise<GeoTIFFImage> {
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
  return image;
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
  private readonly images = new Map<string, Promise<GeoTIFFImage>>();

  constructor(private readonly definition: GeoTiffAdapterDefinition, private readonly fetcher: Fetcher) {}

  async covers(asset: RasterAsset, bounds: Bounds, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const extent = (await this.imageFor(asset.href)).getBoundingBox() as Bounds;
    signal?.throwIfAborted();
    return intersectsBounds(extent, bounds);
  }

  async loadGrid(asset: RasterAsset, expectation: GridExpectation): Promise<Float32Array> {
    const image = await this.imageFor(asset.href);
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

  async samplerFor(asset: RasterAsset, bounds: Bounds, signal?: AbortSignal): Promise<ElevationSampler | null> {
    return this.readWindow(await this.imageFor(asset.href), bounds, signal);
  }

  async sampleGrid(
    asset: RasterAsset, longitudes: Float64Array, latitudes: Float64Array, signal?: AbortSignal,
  ): Promise<Float32Array> {
    const image = await this.imageFor(asset.href);
    const [originX, originY] = image.getOrigin();
    const [dx, dy] = image.getResolution();
    if (originX === undefined || originY === undefined || dx === undefined || dy === undefined) {
      throw new Error("Terrain georeferencing is incomplete.");
    }
    const imageWidth = image.getWidth();
    const imageHeight = image.getHeight();
    const half = image.pixelIsArea() ? 0.5 : 0;
    const xAt = (longitude: number): number => clamp((longitude - originX) / dx - half, 0, imageWidth - 1);
    const yAt = (latitude: number): number => clamp((latitude - originY) / dy - half, 0, imageHeight - 1);
    const left = Math.floor(xAt(longitudes[0] ?? 0));
    const top = Math.floor(yAt(latitudes[0] ?? 0));
    const right = Math.min(imageWidth, Math.floor(xAt(longitudes.at(-1) ?? 0)) + 2);
    const bottom = Math.min(imageHeight, Math.floor(yAt(latitudes.at(-1) ?? 0)) + 2);
    const data = await image.readRasters({
      window: [left, top, right, bottom], samples: [0], interleave: true, signal,
    });
    const noData = image.getGDALNoData();
    const rowWidth = right - left;
    const columns = Float64Array.from(longitudes, xAt);
    const rows = Float64Array.from(latitudes, yAt);
    const values = new Float32Array(longitudes.length * latitudes.length);
    const read = (column: number, row: number): number => {
      const value = data[(row - top) * rowWidth + column - left];
      return value === undefined || value === noData || (this.definition.zeroIsNoData && value === 0)
        ? Number.NaN : value;
    };
    for (let row = 0; row < rows.length; row++) {
      const y = rows[row] ?? 0;
      const sourceRow = Math.floor(y);
      const south = Math.min(imageHeight - 1, sourceRow + 1);
      const ry = y - sourceRow;
      for (let column = 0; column < columns.length; column++) {
        const x = columns[column] ?? 0;
        const sourceColumn = Math.floor(x);
        const east = Math.min(imageWidth - 1, sourceColumn + 1);
        const rx = x - sourceColumn;
        const northwest = read(sourceColumn, sourceRow);
        const northeast = rx === 0 ? northwest : read(east, sourceRow);
        const north = rx === 0 ? northwest : northwest + (northeast - northwest) * rx;
        if (ry === 0) values[row * columns.length + column] = north;
        else {
          const southwest = read(sourceColumn, south);
          const southeast = rx === 0 ? southwest : read(east, south);
          const southValue = rx === 0 ? southwest : southwest + (southeast - southwest) * rx;
          values[row * columns.length + column] = north + (southValue - north) * ry;
        }
      }
    }
    return values;
  }

  private imageFor(href: string): Promise<GeoTIFFImage> {
    let image = this.images.get(href);
    this.images.delete(href);
    image ??= openImage(href, this.definition.wholeFile === true, this.fetcher);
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

  private async readWindow(image: GeoTIFFImage, bounds: Bounds, signal?: AbortSignal): Promise<ElevationSampler> {
    const [originX, originY] = image.getOrigin();
    const [dx, dy] = image.getResolution();
    if (originX === undefined || originY === undefined || dx === undefined || dy === undefined) {
      throw new Error("Terrain georeferencing is incomplete.");
    }
    const width = image.getWidth();
    const height = image.getHeight();
    const half = image.pixelIsArea() ? 0.5 : 0;
    const xAt = (longitude: number): number => clamp((longitude - originX) / dx - half, 0, width - 1);
    const yAt = (latitude: number): number => clamp((latitude - originY) / dy - half, 0, height - 1);
    const [west, south, east, north] = bounds;
    const left = Math.floor(xAt(west));
    const top = Math.floor(yAt(north));
    const right = Math.min(width, Math.floor(xAt(east)) + 2);
    const bottom = Math.min(height, Math.floor(yAt(south)) + 2);
    const data = await image.readRasters({
      window: [left, top, right, bottom], samples: [0], interleave: true, signal,
    });
    const noData = image.getGDALNoData();
    const read = (column: number, row: number): number => {
      const value = data[(row - top) * (right - left) + column - left];
      return value === undefined || value === noData || (this.definition.zeroIsNoData && value === 0)
        ? Number.NaN : value;
    };
    const extent = image.getBoundingBox() as Bounds;
    return (longitude, latitude) => {
      if (longitude < extent[0] - 1e-9 || longitude > extent[2] + 1e-9
        || latitude < extent[1] - 1e-9 || latitude > extent[3] + 1e-9) return Number.NaN;
      const x = xAt(longitude);
      const y = yAt(latitude);
      return bilinear(read, x, y, Math.min(width - 1, Math.floor(x) + 1), Math.min(height - 1, Math.floor(y) + 1));
    };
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

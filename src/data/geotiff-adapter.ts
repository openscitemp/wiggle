import { fromArrayBuffer, fromUrl, type GeoTIFFImage } from "geotiff";
import { bilinear, type Bounds } from "../domain/geo.ts";
import type {
  DataAdapterDefinition, ElevationSampler, GeoTiffAdapterDefinition, GridExpectation, RasterAdapter, RasterAsset,
} from "./protocols.ts";

const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value));

async function openImage(url: string, wholeFile: boolean): Promise<GeoTIFFImage> {
  const tiff = wholeFile
    ? await fromArrayBuffer(await fetchFile(url))
    : await fromUrl(url, { cacheSize: 32 });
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

async function fetchFile(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Terrain request failed with HTTP ${response.status}.`);
  return response.arrayBuffer();
}

function extentMatches(first: Bounds, second: Bounds): boolean {
  return first.every((value, index) => Math.abs(value - (second[index] ?? Number.NaN)) < 1e-6);
}

function optionalBoolean(definition: DataAdapterDefinition, property: string): boolean | undefined {
  const value = definition[property];
  if (value === undefined || typeof value === "boolean") return value;
  throw new Error(`${definition.type}.${property} must be a boolean.`);
}

function geoTiffDefinition(definition: DataAdapterDefinition): GeoTiffAdapterDefinition {
  return {
    type: "geotiff",
    wholeFile: optionalBoolean(definition, "wholeFile"),
    zeroIsNoData: optionalBoolean(definition, "zeroIsNoData"),
  };
}

export class GeoTiffElevationAdapter implements RasterAdapter {
  private readonly images = new Map<string, Promise<GeoTIFFImage>>();

  constructor(private readonly definition: GeoTiffAdapterDefinition) {}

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
    try {
      return await this.readWindow(await this.imageFor(asset.href), bounds, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      return null;
    }
  }

  private imageFor(href: string): Promise<GeoTIFFImage> {
    let image = this.images.get(href);
    this.images.delete(href);
    image ??= openImage(href, this.definition.wholeFile === true);
    this.images.set(href, image);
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

export interface RasterAdapterProvider {
  create(definition: DataAdapterDefinition): RasterAdapter;
  type: string;
}

export type RasterAdapterFactory = (definition: DataAdapterDefinition) => RasterAdapter;

const BUILT_IN_PROVIDERS: readonly RasterAdapterProvider[] = [{
  type: "geotiff",
  create: definition => new GeoTiffElevationAdapter(geoTiffDefinition(definition)),
}];

export function createRasterAdapterFactory(
  extensions: readonly RasterAdapterProvider[] = [],
): RasterAdapterFactory {
  const providers = new Map<string, RasterAdapterProvider>();
  for (const provider of [...BUILT_IN_PROVIDERS, ...extensions]) {
    if (providers.has(provider.type)) throw new Error(`Duplicate raster adapter ${provider.type}.`);
    providers.set(provider.type, provider);
  }
  return definition => {
    const provider = providers.get(definition.type);
    if (!provider) throw new Error(`Unsupported raster adapter ${definition.type}.`);
    return provider.create(definition);
  };
}

export const createRasterAdapter = createRasterAdapterFactory();

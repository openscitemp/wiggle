import type {
  DataSourceClient, DataSourceDefinition, RasterAsset, S3ClientDefinition, TemplateClientDefinition,
} from "./protocols.ts";
import type { Bounds } from "../domain/geo.ts";

interface TileAddress {
  bounds: Bounds;
  tile: string;
}

type Fetcher = typeof fetch;

function coordinateName(value: number, negative: string, positive: string, width: number): string {
  return `${value < 0 ? negative : positive}${String(Math.abs(value)).padStart(width, "0")}`;
}

function tileAddresses(
  definition: TemplateClientDefinition | S3ClientDefinition,
  longitudes: ArrayLike<number>,
  latitudes: ArrayLike<number>,
): TileAddress[] {
  const westmost = longitudes[0];
  const eastmost = longitudes[longitudes.length - 1];
  const northmost = latitudes[0];
  const southmost = latitudes[latitudes.length - 1];
  if (westmost === undefined || eastmost === undefined || northmost === undefined || southmost === undefined) return [];
  const step = definition.tileSizeDegrees;
  const west = (longitude: number): number => Math.max(-180, Math.min(180 - step, Math.floor(longitude / step) * step));
  const south = (latitude: number): number => Math.max(-90, Math.min(90 - step, Math.floor(latitude / step) * step));
  const result: TileAddress[] = [];
  for (let x = west(westmost); x <= west(eastmost); x += step) {
    for (let y = south(southmost); y <= south(northmost); y += step) {
      const north = y + step;
      const latitude = definition.tileLatitude === "south" ? y : north;
      const row = coordinateName(latitude, "S", "N", 2);
      const column = coordinateName(x, "W", "E", 3);
      result.push({ bounds: [x, y, x + step, north], tile: row + column });
    }
  }
  return result;
}

function fillTemplate(template: string, tile: string): string {
  return template.replace("{tile}", tile).replace("{lat}", tile.slice(0, 3)).replace("{lon}", tile.slice(3));
}

class UrlSourceClient implements DataSourceClient {
  constructor(private readonly asset: RasterAsset) {}

  assetsFor(): Promise<RasterAsset[]> {
    return Promise.resolve([this.asset]);
  }
}

class TemplateSourceClient implements DataSourceClient {
  constructor(
    private readonly definition: TemplateClientDefinition,
    private readonly baseUrl: URL,
  ) {}

  assetsFor(longitudes: ArrayLike<number>, latitudes: ArrayLike<number>): Promise<RasterAsset[]> {
    return Promise.resolve(tileAddresses(this.definition, longitudes, latitudes).map(({ bounds, tile }) => ({
      bounds,
      href: new URL(fillTemplate(this.definition.url, tile), this.baseUrl).href,
    })));
  }
}

class S3SourceClient implements DataSourceClient {
  private readonly assets = new Map<string, Promise<RasterAsset | null>>();
  private readonly endpoint: URL;

  constructor(
    private readonly definition: S3ClientDefinition,
    baseUrl: URL,
    private readonly fetcher: Fetcher,
  ) {
    this.endpoint = new URL(definition.endpoint, baseUrl);
    if (!this.endpoint.pathname.endsWith("/")) this.endpoint.pathname += "/";
  }

  async assetsFor(longitudes: ArrayLike<number>, latitudes: ArrayLike<number>): Promise<RasterAsset[]> {
    const assets = await Promise.all(tileAddresses(this.definition, longitudes, latitudes)
      .map(({ bounds, tile }) => this.assetFor(fillTemplate(this.definition.key, tile), bounds)));
    return assets.filter((asset): asset is RasterAsset => asset !== null);
  }

  private assetFor(key: string, bounds: Bounds): Promise<RasterAsset | null> {
    let pending = this.assets.get(key);
    if (!pending) {
      const listing = new URL(this.endpoint);
      listing.search = new URLSearchParams({ "list-type": "2", prefix: key }).toString();
      pending = this.fetcher(listing).then(async (response) => {
        if (!response.ok) return null;
        const xml = await response.text();
        return xml.includes(`<Key>${key}</Key>`) ? { bounds, href: new URL(key, this.endpoint).href } : null;
      }).catch(() => null);
      this.assets.set(key, pending);
    }
    return pending;
  }
}

export type SourceClientFactory = (definition: DataSourceDefinition, baseUrl: URL) => DataSourceClient;

export function createSourceClientFactory(fetcher: Fetcher = fetch): SourceClientFactory {
  return (definition, baseUrl) => {
    if (definition.type === "url") {
      return new UrlSourceClient({ bounds: definition.bounds, href: new URL(definition.url, baseUrl).href });
    }
    if (definition.type === "template") return new TemplateSourceClient(definition, baseUrl);
    return new S3SourceClient(definition, baseUrl, fetcher);
  };
}

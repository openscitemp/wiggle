import type {
  DataSourceDefinition, RasterAsset, RasterSourceClient, S3ClientDefinition, SpatialAssetQuery,
  TemplateClientDefinition, UrlClientDefinition,
} from "./protocols.ts";
import type { Bounds } from "../domain/geo.ts";

interface TileAddress {
  bounds: Bounds;
  tile: string;
}

type Fetcher = typeof fetch;

function text(definition: DataSourceDefinition, property: string): string {
  const value = definition[property];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${definition.type}.${property} must be a non-empty string.`);
  }
  return value;
}

function positiveInteger(definition: DataSourceDefinition, property: string): number {
  const value = definition[property];
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${definition.type}.${property} must be a positive integer.`);
  }
  return value;
}

function sourceBounds(definition: DataSourceDefinition): Bounds {
  const value = definition.bounds;
  if (!Array.isArray(value) || value.length !== 4 || !value.every(Number.isFinite)) {
    throw new Error(`${definition.type}.bounds must contain four finite coordinates.`);
  }
  const [west, south, east, north] = value as number[];
  if (west === undefined || south === undefined || east === undefined || north === undefined
    || west >= east || south >= north) throw new Error(`${definition.type}.bounds is not ordered.`);
  return [west, south, east, north];
}

function tileLatitude(definition: DataSourceDefinition): "north" | "south" | undefined {
  const value = definition.tileLatitude;
  if (value === undefined || value === "north" || value === "south") return value;
  throw new Error(`${definition.type}.tileLatitude must be north or south.`);
}

function urlDefinition(definition: DataSourceDefinition): UrlClientDefinition {
  return { type: "url", url: text(definition, "url"), bounds: sourceBounds(definition) };
}

function templateDefinition(definition: DataSourceDefinition): TemplateClientDefinition {
  return {
    type: "template",
    url: text(definition, "url"),
    tileSizeDegrees: positiveInteger(definition, "tileSizeDegrees"),
    tileLatitude: tileLatitude(definition),
  };
}

function s3Definition(definition: DataSourceDefinition): S3ClientDefinition {
  return {
    type: "s3",
    endpoint: text(definition, "endpoint"),
    key: text(definition, "key"),
    tileSizeDegrees: positiveInteger(definition, "tileSizeDegrees"),
    tileLatitude: tileLatitude(definition),
  };
}

function coordinateName(value: number, negative: string, positive: string, width: number): string {
  return `${value < 0 ? negative : positive}${String(Math.abs(value)).padStart(width, "0")}`;
}

function tileAddresses(
  definition: TemplateClientDefinition | S3ClientDefinition,
  query: SpatialAssetQuery,
): TileAddress[] {
  const [westmost, southmost, eastmost, northmost] = query.bounds;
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

class UrlSourceClient implements RasterSourceClient {
  constructor(private readonly asset: RasterAsset) {}

  assetsFor(): Promise<RasterAsset[]> {
    return Promise.resolve([this.asset]);
  }
}

class TemplateSourceClient implements RasterSourceClient {
  constructor(
    private readonly definition: TemplateClientDefinition,
    private readonly baseUrl: URL,
  ) {}

  assetsFor(query: SpatialAssetQuery): Promise<RasterAsset[]> {
    return Promise.resolve(tileAddresses(this.definition, query).map(({ bounds, tile }) => ({
      bounds,
      href: new URL(fillTemplate(this.definition.url, tile), this.baseUrl).href,
    })));
  }
}

class S3SourceClient implements RasterSourceClient {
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

  async assetsFor(query: SpatialAssetQuery): Promise<RasterAsset[]> {
    const assets = await Promise.all(tileAddresses(this.definition, query)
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

export interface SourceClientProvider {
  create(definition: DataSourceDefinition, baseUrl: URL, fetcher: Fetcher): RasterSourceClient;
  type: string;
}

export type SourceClientFactory = (definition: DataSourceDefinition, baseUrl: URL) => RasterSourceClient;

const BUILT_IN_PROVIDERS: readonly SourceClientProvider[] = [
  {
    type: "url",
    create: (definition, baseUrl) => {
      const parsed = urlDefinition(definition);
      return new UrlSourceClient({ bounds: parsed.bounds, href: new URL(parsed.url, baseUrl).href });
    },
  },
  {
    type: "template",
    create: (definition, baseUrl) => new TemplateSourceClient(templateDefinition(definition), baseUrl),
  },
  {
    type: "s3",
    create: (definition, baseUrl, fetcher) => new S3SourceClient(s3Definition(definition), baseUrl, fetcher),
  },
];

export function createSourceClientFactory(
  fetcher: Fetcher = fetch,
  extensions: readonly SourceClientProvider[] = [],
): SourceClientFactory {
  const providers = new Map<string, SourceClientProvider>();
  for (const provider of [...BUILT_IN_PROVIDERS, ...extensions]) {
    if (providers.has(provider.type)) throw new Error(`Duplicate data source client ${provider.type}.`);
    providers.set(provider.type, provider);
  }
  return (definition, baseUrl) => {
    const provider = providers.get(definition.type);
    if (!provider) throw new Error(`Unsupported data source client ${definition.type}.`);
    return provider.create(definition, baseUrl, fetcher);
  };
}

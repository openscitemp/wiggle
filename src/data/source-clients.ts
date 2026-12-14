import type {
  DataSourceDefinition, RasterAsset, RasterSourceClient, S3ClientDefinition, SpatialAssetQuery,
  StacClientDefinition, TemplateClientDefinition, UrlClientDefinition,
} from "./protocols.ts";
import type { Bounds } from "../domain/geo.ts";
import { createDriverFactory, type DriverProvider } from "../common/drivers.ts";
import { detachFetcher, type Fetcher } from "../common/fetch.ts";
import { orderedBounds, positiveInteger, record, text } from "../common/validation.ts";

interface TileAddress {
  bounds: Bounds;
  tile: string;
}

function tileLatitude(definition: DataSourceDefinition): "north" | "south" | undefined {
  const value = definition.tileLatitude;
  if (value === undefined || value === "north" || value === "south") return value;
  throw new Error(`${definition.type}.tileLatitude must be north or south.`);
}

function urlDefinition(definition: DataSourceDefinition): UrlClientDefinition {
  return { type: "url", url: text(definition.url, "url.url") };
}

function templateDefinition(definition: DataSourceDefinition): TemplateClientDefinition {
  return {
    type: "template",
    url: text(definition.url, "template.url"),
    tileSizeDegrees: positiveInteger(definition.tileSizeDegrees, "template.tileSizeDegrees"),
    tileLatitude: tileLatitude(definition),
  };
}

function s3Definition(definition: DataSourceDefinition): S3ClientDefinition {
  return {
    type: "s3",
    endpoint: text(definition.endpoint, "s3.endpoint"),
    key: text(definition.key, "s3.key"),
    tileSizeDegrees: positiveInteger(definition.tileSizeDegrees, "s3.tileSizeDegrees"),
    tileLatitude: tileLatitude(definition),
  };
}

function stacDefinition(definition: DataSourceDefinition): StacClientDefinition {
  const assetBaseUrl = definition.assetBaseUrl;
  const assetIdRemove = definition.assetIdRemove;
  const assetTemplate = definition.assetTemplate;
  if (assetBaseUrl !== undefined && (typeof assetBaseUrl !== "string" || assetBaseUrl.length === 0)) {
    throw new Error("stac.assetBaseUrl must be a non-empty string.");
  }
  if (assetTemplate !== undefined && (typeof assetTemplate !== "string" || !assetTemplate.includes("{id}"))) {
    throw new Error("stac.assetTemplate must contain {id}.");
  }
  if (assetIdRemove !== undefined && (typeof assetIdRemove !== "string" || assetIdRemove.length === 0)) {
    throw new Error("stac.assetIdRemove must be a non-empty string.");
  }
  return {
    type: "stac",
    endpoint: text(definition.endpoint, "stac.endpoint"),
    collection: text(definition.collection, "stac.collection"),
    asset: text(definition.asset, "stac.asset"),
    assetBaseUrl,
    assetIdRemove,
    assetTemplate,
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

  firstAssetFor(): Promise<RasterAsset> {
    return Promise.resolve(this.asset);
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

  firstAssetFor(query: SpatialAssetQuery): Promise<RasterAsset | undefined> {
    const address = tileAddresses(this.definition, query)[0];
    return Promise.resolve(address && {
      bounds: address.bounds,
      href: new URL(fillTemplate(this.definition.url, address.tile), this.baseUrl).href,
    });
  }
}

class S3SourceClient implements RasterSourceClient {
  private readonly assets = new Map<string, Promise<RasterAsset | null>>();
  private readonly endpoint: URL;
  private readonly fetcher: Fetcher;

  constructor(
    private readonly definition: S3ClientDefinition,
    baseUrl: URL,
    fetcher: Fetcher,
  ) {
    this.fetcher = detachFetcher(fetcher);
    this.endpoint = new URL(definition.endpoint, baseUrl);
    if (!this.endpoint.pathname.endsWith("/")) this.endpoint.pathname += "/";
  }

  async assetsFor(query: SpatialAssetQuery): Promise<RasterAsset[]> {
    const assets = await Promise.all(tileAddresses(this.definition, query)
      .map(({ bounds, tile }) => this.assetFor(fillTemplate(this.definition.key, tile), bounds)));
    return assets.filter((asset): asset is RasterAsset => asset !== null);
  }

  async firstAssetFor(query: SpatialAssetQuery): Promise<RasterAsset | undefined> {
    for (const { bounds, tile } of tileAddresses(this.definition, query)) {
      const asset = await this.assetFor(fillTemplate(this.definition.key, tile), bounds);
      if (asset) return asset;
    }
    return undefined;
  }

  private assetFor(key: string, bounds: Bounds): Promise<RasterAsset | null> {
    let pending = this.assets.get(key);
    if (!pending) {
      const listing = new URL(this.endpoint);
      listing.search = new URLSearchParams({ "list-type": "2", prefix: key }).toString();
      pending = this.fetcher(listing, { cache: "no-store", credentials: "omit" }).then(async (response) => {
        if (!response.ok) throw new Error(`S3 discovery failed with HTTP ${response.status}.`);
        const xml = await response.text();
        return xml.includes(`<Key>${key}</Key>`) ? { bounds, href: new URL(key, this.endpoint).href } : null;
      }).catch((error: unknown) => {
        this.assets.delete(key);
        throw error;
      });
      this.assets.set(key, pending);
    }
    return pending;
  }
}

class StacSourceClient implements RasterSourceClient {
  private readonly assetBaseUrl?: URL;
  private readonly endpoint: URL;
  private readonly fetcher: Fetcher;

  constructor(
    private readonly definition: StacClientDefinition,
    baseUrl: URL,
    fetcher: Fetcher,
  ) {
    this.fetcher = detachFetcher(fetcher);
    this.endpoint = new URL(definition.endpoint, baseUrl);
    if (!this.endpoint.pathname.endsWith("/")) this.endpoint.pathname += "/";
    if (definition.assetBaseUrl) {
      this.assetBaseUrl = new URL(definition.assetBaseUrl, baseUrl);
      if (!this.assetBaseUrl.pathname.endsWith("/")) this.assetBaseUrl.pathname += "/";
    }
  }

  assetsFor(query: SpatialAssetQuery, signal?: AbortSignal): Promise<RasterAsset[]> {
    return this.search(query, 1_000, signal);
  }

  async firstAssetFor(query: SpatialAssetQuery, signal?: AbortSignal): Promise<RasterAsset | undefined> {
    return (await this.search(query, 1, signal))[0];
  }

  private assetUrl(href: string, id: string): string {
    if (this.definition.assetTemplate) {
      const assetId = this.definition.assetIdRemove ? id.replaceAll(this.definition.assetIdRemove, "") : id;
      return new URL(this.definition.assetTemplate.replace("{id}", encodeURIComponent(assetId)), this.endpoint).href;
    }
    if (!href.startsWith("s3://")) return new URL(href, this.endpoint).href;
    if (!this.assetBaseUrl) throw new Error("A STAC S3 asset requires assetBaseUrl.");
    return new URL(href.replace(/^s3:\/\/[^/]+\//u, ""), this.assetBaseUrl).href;
  }

  private async search(query: SpatialAssetQuery, limit: number, signal?: AbortSignal): Promise<RasterAsset[]> {
    const [west, south, east, north] = query.bounds;
    const searchableBounds: Bounds = [
      west === east && east === 180 ? west - 1e-9 : west,
      south === north && north === 90 ? south - 1e-9 : south,
      west === east && east < 180 ? east + 1e-9 : east,
      south === north && north < 90 ? north + 1e-9 : north,
    ];
    const url = new URL("search", this.endpoint);
    url.search = new URLSearchParams({
      collections: this.definition.collection,
      bbox: searchableBounds.join(","),
      limit: String(limit),
    }).toString();
    const response = await this.fetcher(url, { cache: "no-store", credentials: "omit", signal });
    if (!response.ok) throw new Error(`STAC search failed with HTTP ${response.status}.`);
    const collection = record(await response.json(), "STAC feature collection");
    if (!Array.isArray(collection.features)) throw new Error("STAC features must be an array.");
    if (limit > 1 && typeof collection.numberMatched === "number" && collection.numberMatched > limit) {
      throw new Error(`STAC search returned more than ${limit} assets for one terrain request.`);
    }
    return collection.features.map((value, index) => {
      const feature = record(value, `STAC features[${index}]`);
      if (typeof feature.id !== "string" || feature.id.length === 0) {
        throw new Error(`STAC features[${index}].id must be a non-empty string.`);
      }
      const assets = record(feature.assets, `STAC features[${index}].assets`);
      const asset = record(assets[this.definition.asset], `STAC features[${index}].assets.${this.definition.asset}`);
      if (typeof asset.href !== "string" || asset.href.length === 0) {
        throw new Error(`STAC features[${index}] asset href must be a non-empty string.`);
      }
      return {
        bounds: orderedBounds(feature.bbox, `STAC features[${index}].bbox`),
        href: this.assetUrl(asset.href, feature.id),
      };
    });
  }
}

export type SourceClientProvider = DriverProvider<
  DataSourceDefinition,
  [baseUrl: URL, fetcher: Fetcher],
  RasterSourceClient
>;

export type SourceClientFactory = (definition: DataSourceDefinition, baseUrl: URL) => RasterSourceClient;

const BUILT_IN_PROVIDERS: readonly SourceClientProvider[] = [
  {
    type: "url",
    create: (definition, baseUrl) => {
      const parsed = urlDefinition(definition);
      return new UrlSourceClient({ href: new URL(parsed.url, baseUrl).href });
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
  {
    type: "stac",
    create: (definition, baseUrl, fetcher) => new StacSourceClient(stacDefinition(definition), baseUrl, fetcher),
  },
];

export function createSourceClientFactory(
  fetcher: Fetcher = fetch,
  extensions: readonly SourceClientProvider[] = [],
): SourceClientFactory {
  const create = createDriverFactory([...BUILT_IN_PROVIDERS, ...extensions], "data source client");
  return (definition, baseUrl) => create(definition, baseUrl, fetcher);
}

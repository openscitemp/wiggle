import { TerrainGrid, WORLD, type Bounds } from "../domain/geo.ts";
import { createRasterAdapter, type RasterAdapterFactory } from "./geotiff-adapter.ts";
import { parseManifest } from "./manifest.ts";
import type {
  ElevationFrame, ElevationQuery, RasterAdapter, RasterAsset, RasterSourceClient, RasterSourceDefinition,
  SourceMetadata, TerrainManifest, TerrainModel,
} from "./protocols.ts";
import { createSourceClientFactory, type SourceClientFactory } from "./source-clients.ts";

interface SourceLayer {
  adapter: RasterAdapter;
  client: RasterSourceClient;
  definition: RasterSourceDefinition;
  provenance: number;
}

export interface TerrainDependencies {
  adapterFactory: RasterAdapterFactory;
  fetcher: typeof fetch;
  sourceClientFactory: SourceClientFactory;
}

function sourceMetadata(source: RasterSourceDefinition): SourceMetadata {
  return {
    name: source.name,
    citationUrl: source.citationUrl,
    arcSeconds: source.arcSeconds,
    surface: source.surface,
    notice: source.notice,
  };
}

function validateQuery(query: ElevationQuery): void {
  const { longitudes, latitudes, spacingArcSeconds } = query;
  if (longitudes.length === 0 || latitudes.length === 0
    || longitudes.length * latitudes.length > 4_194_304
    || !Number.isFinite(spacingArcSeconds) || spacingArcSeconds < 0
    || !Array.from(longitudes).every(Number.isFinite)
    || !Array.from(latitudes).every(Number.isFinite)) {
    throw new Error("Invalid elevation query.");
  }
  for (let index = 1; index < longitudes.length; index++) {
    if ((longitudes[index] ?? 0) < (longitudes[index - 1] ?? 0)) throw new Error("Longitudes must increase.");
  }
  for (let index = 1; index < latitudes.length; index++) {
    if ((latitudes[index] ?? 0) > (latitudes[index - 1] ?? 0)) throw new Error("Latitudes must decrease.");
  }
}

function intersects(asset: RasterAsset, query: ElevationQuery): boolean {
  const west = query.longitudes[0];
  const east = query.longitudes[query.longitudes.length - 1];
  const north = query.latitudes[0];
  const south = query.latitudes[query.latitudes.length - 1];
  if (west === undefined || east === undefined || north === undefined || south === undefined) return false;
  return asset.bounds[0] <= east && asset.bounds[2] >= west && asset.bounds[1] <= north && asset.bounds[3] >= south;
}

export class TerrainDataset extends TerrainGrid implements TerrainModel {
  readonly maxWaterLevel: number;
  readonly minWaterLevel: number;
  readonly overview: SourceMetadata;
  readonly sources: SourceMetadata[];
  private readonly layers: SourceLayer[];

  private constructor(manifest: TerrainManifest, heights: Float32Array, dependencies: TerrainDependencies, baseUrl: URL) {
    super(manifest.overview, heights);
    if (manifest.sources.length >= 65_535) throw new Error("A terrain catalogue may contain at most 65,534 sources.");
    this.overview = sourceMetadata(manifest.overview);
    this.sources = [this.overview, ...manifest.sources.map(sourceMetadata)];
    this.layers = manifest.sources
      .map((definition, index) => ({
        definition,
        client: dependencies.sourceClientFactory(definition.client, baseUrl),
        adapter: dependencies.adapterFactory(definition.adapter),
        provenance: index + 1,
      }))
      .toSorted((first, second) => first.definition.arcSeconds - second.definition.arcSeconds);
    let minimum = this.layers.length > 0 ? -11_000 : 0;
    let maximum = this.layers.length > 0 ? 9_000 : 0;
    for (const elevation of heights) {
      if (!Number.isFinite(elevation)) throw new Error("The terrain overview contains invalid elevations.");
      minimum = Math.min(minimum, elevation);
      maximum = Math.max(maximum, elevation);
    }
    this.minWaterLevel = 1_000 * Math.floor(minimum / 1_000);
    this.maxWaterLevel = 1_000 * Math.ceil(maximum / 1_000);
  }

  static async load(url: URL, dependencies?: Partial<TerrainDependencies>): Promise<TerrainDataset> {
    const fetcher = dependencies?.fetcher ?? fetch;
    const resolved: TerrainDependencies = {
      fetcher,
      sourceClientFactory: dependencies?.sourceClientFactory ?? createSourceClientFactory(fetcher),
      adapterFactory: dependencies?.adapterFactory ?? createRasterAdapter,
    };
    const response = await fetcher(url);
    if (!response.ok) throw new Error("The terrain manifest could not be loaded.");
    const payload: unknown = await response.json();
    const manifest = parseManifest(payload);
    const client = resolved.sourceClientFactory(manifest.overview.client, url);
    const assets = await client.assetsFor({ bounds: WORLD });
    const asset = assets[0];
    if (!asset) throw new Error("The terrain overview source returned no asset.");
    const adapter = resolved.adapterFactory(manifest.overview.adapter);
    const heights = await adapter.loadGrid(asset, {
      bounds: WORLD,
      width: manifest.overview.width,
      height: manifest.overview.height,
    });
    return new TerrainDataset(manifest, heights, resolved, url);
  }

  async sample(query: ElevationQuery, signal?: AbortSignal): Promise<ElevationFrame> {
    validateQuery(query);
    const width = query.longitudes.length;
    const values = new Float32Array(width * query.latitudes.length).fill(Number.NaN);
    const provenance = new Uint16Array(values.length);
    let missing = values.length;
    for (const layer of this.layers) {
      if (query.spacingArcSeconds > 2 * layer.definition.arcSeconds) continue;
      let assets: readonly RasterAsset[];
      try {
        const west = query.longitudes[0] ?? 0;
        const east = query.longitudes[query.longitudes.length - 1] ?? 0;
        const north = query.latitudes[0] ?? 0;
        const south = query.latitudes[query.latitudes.length - 1] ?? 0;
        assets = await layer.client.assetsFor({ bounds: [west, south, east, north] });
      } catch (error) {
        if (signal?.aborted) throw error;
        continue;
      }
      for (const asset of assets.filter(asset => intersects(asset, query))) {
        const [west, south, east, north] = asset.bounds;
        const left = query.longitudes.findIndex(longitude => longitude >= west);
        const right = query.longitudes.findLastIndex(longitude => longitude <= east);
        const top = query.latitudes.findIndex(latitude => latitude <= north);
        const bottom = query.latitudes.findLastIndex(latitude => latitude >= south);
        if (left < 0 || top < 0 || left > right || top > bottom) continue;
        const bounds: Bounds = [
          query.longitudes[left] ?? west,
          query.latitudes[bottom] ?? south,
          query.longitudes[right] ?? east,
          query.latitudes[top] ?? north,
        ];
        const sampler = await layer.adapter.samplerFor(asset, bounds, signal);
        if (!sampler) continue;
        for (let row = top; row <= bottom; row++) {
          for (let column = left; column <= right; column++) {
            const index = row * width + column;
            if (Number.isFinite(values[index])) continue;
            const value = sampler(query.longitudes[column] ?? 0, query.latitudes[row] ?? 0);
            if (!Number.isFinite(value)) continue;
            values[index] = value;
            provenance[index] = layer.provenance;
            missing--;
          }
        }
        if (missing === 0) break;
      }
      if (missing === 0) break;
    }
    if (missing > 0) {
      for (let row = 0; row < query.latitudes.length; row++) {
        for (let column = 0; column < width; column++) {
          const index = row * width + column;
          if (Number.isFinite(values[index])) continue;
          values[index] = this.elevationAt(query.longitudes[column] ?? 0, query.latitudes[row] ?? 0);
        }
      }
    }
    return { values, provenance };
  }
}

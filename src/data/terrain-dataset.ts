import { intersectsBounds, TerrainGrid, WORLD, type Bounds } from "../domain/geo.ts";
import { createRasterAdapterFactory, type RasterAdapterFactory } from "./geotiff-adapter.ts";
import { parseManifest } from "./manifest.ts";
import { sampleCoverageGrid } from "./queries.ts";
import type {
  ElevationFrame, ElevationGridQuery, ElevationQuery, RasterAdapter, RasterAsset, RasterSourceClient, RasterSourceDefinition,
  ProgressReporter, SourceMetadata, SourceState, TerrainManifest, TerrainMatch, TerrainMatchRequest, TerrainModel, TerrainIssue,
} from "./protocols.ts";
import { createSourceClientFactory, type SourceClientFactory } from "./source-clients.ts";

interface SourceLayer {
  adapter: RasterAdapter;
  client: RasterSourceClient;
  definition: RasterSourceDefinition;
  enabled: boolean;
  failures: number;
  provenance: number;
  retryAt: number;
  lastError?: string;
}

export interface TerrainDependencies {
  adapterFactory: RasterAdapterFactory;
  clock: () => number;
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
    || !longitudes.every(Number.isFinite)
    || !latitudes.every(Number.isFinite)) {
    throw new Error("Invalid elevation query.");
  }
  for (let index = 1; index < longitudes.length; index++) {
    if ((longitudes[index] ?? 0) < (longitudes[index - 1] ?? 0)) throw new Error("Longitudes must increase.");
  }
  for (let index = 1; index < latitudes.length; index++) {
    if ((latitudes[index] ?? 0) > (latitudes[index - 1] ?? 0)) throw new Error("Latitudes must decrease.");
  }
}

function queryBounds(query: ElevationQuery): Bounds {
  const west = query.longitudes[0];
  const east = query.longitudes[query.longitudes.length - 1];
  const north = query.latitudes[0];
  const south = query.latitudes[query.latitudes.length - 1];
  if (west === undefined || east === undefined || north === undefined || south === undefined) {
    throw new Error("An elevation query must have spatial bounds.");
  }
  return [west, south, east, north];
}

function validateMatch({ bounds, spacingArcSeconds }: TerrainMatchRequest): void {
  const [west, south, east, north] = bounds;
  if (!bounds.every(Number.isFinite) || west > east || south > north
    || !Number.isFinite(spacingArcSeconds) || spacingArcSeconds < 0) {
    throw new Error("Invalid terrain match request.");
  }
}

function intersects(asset: RasterAsset, bounds: Bounds): boolean {
  return asset.bounds === undefined || intersectsBounds(asset.bounds, bounds);
}

function completedPercentage(index: number, total: number): number {
  return 100 * (index + 1) / total;
}

export class TerrainDataset extends TerrainGrid implements TerrainModel {
  readonly maxWaterLevel: number;
  readonly minWaterLevel: number;
  readonly overview: SourceMetadata;
  readonly sources: SourceMetadata[];
  private readonly layers: SourceLayer[];
  private readonly lifetime = new AbortController();

  private constructor(
    manifest: TerrainManifest,
    heights: Float32Array,
    private readonly dependencies: TerrainDependencies,
    baseUrl: URL,
    private readonly onClose?: (terrain: TerrainDataset) => void,
  ) {
    super(manifest.overview, heights);
    if (manifest.sources.length >= 65_535) throw new Error("A terrain catalogue may contain at most 65,534 sources.");
    this.overview = sourceMetadata(manifest.overview);
    this.sources = [this.overview, ...manifest.sources.map(sourceMetadata)];
    this.layers = manifest.sources.map((definition, index) => ({
      definition,
      client: dependencies.sourceClientFactory(definition.client, baseUrl),
      adapter: dependencies.adapterFactory(definition.adapter),
      enabled: true,
      failures: 0,
      provenance: index + 1,
      retryAt: 0,
    }));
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

  static async load(
    url: URL,
    dependencies?: Partial<TerrainDependencies>,
    progress?: ProgressReporter,
    signal?: AbortSignal,
    onClose?: (terrain: TerrainDataset) => void,
  ): Promise<TerrainDataset> {
    signal?.throwIfAborted();
    const fetcher = dependencies?.fetcher ?? fetch;
    const resolved: TerrainDependencies = {
      fetcher,
      clock: dependencies?.clock ?? Date.now,
      sourceClientFactory: dependencies?.sourceClientFactory ?? createSourceClientFactory(fetcher),
      adapterFactory: dependencies?.adapterFactory ?? createRasterAdapterFactory(fetcher),
    };
    const response = await fetcher(url, { signal });
    if (!response.ok) throw new Error("The terrain manifest could not be loaded.");
    const payload: unknown = await response.json();
    const manifest = parseManifest(payload);
    progress?.(33);
    const client = resolved.sourceClientFactory(manifest.overview.client, url);
    const assets = await client.assetsFor({ bounds: WORLD }, signal);
    const asset = assets[0];
    if (!asset) throw new Error("The terrain overview source returned no asset.");
    progress?.(67);
    const adapter = resolved.adapterFactory(manifest.overview.adapter);
    let heights;
    try {
      heights = await adapter.loadGrid(asset, {
        bounds: WORLD, width: manifest.overview.width, height: manifest.overview.height,
      }, signal);
      signal?.throwIfAborted();
    } finally { adapter.close?.(); }
    progress?.(100);
    return new TerrainDataset(manifest, heights, resolved, url, onClose);
  }

  async match(
    request: TerrainMatchRequest,
    signal?: AbortSignal,
    progress?: ProgressReporter,
  ): Promise<TerrainMatch | null> {
    signal = AbortSignal.any([this.lifetime.signal, ...(signal ? [signal] : [])]);
    signal.throwIfAborted();
    validateMatch(request);
    if (request.spacingArcSeconds >= this.overview.arcSeconds && request.spacingArcSeconds > 0) {
      progress?.(100);
      return { resolutionArcSeconds: this.overview.arcSeconds, sourceIndex: 0 };
    }
    const candidates = this.candidates(request.spacingArcSeconds);
    const issues = this.unavailable();
    for (const [index, layer] of candidates.entries()) {
      try {
        const asset = await layer.client.firstAssetFor({ bounds: request.bounds }, signal);
        if (!asset || !intersects(asset, request.bounds)) {
          this.succeeded(layer);
          progress?.(completedPercentage(index, candidates.length));
          continue;
        }
        if (asset.bounds === undefined && !await layer.adapter.covers(asset, request.bounds, signal)) {
          this.succeeded(layer);
          progress?.(completedPercentage(index, candidates.length));
          continue;
        }
        this.succeeded(layer);
        progress?.(100);
        return { resolutionArcSeconds: layer.definition.arcSeconds, sourceIndex: layer.provenance,
          ...(issues.length ? { issues } : {}) };
      } catch (error) {
        if (signal?.aborted) throw error;
        this.failed(layer, error);
        issues.push({ sourceIndex: layer.provenance, message: layer.lastError! });
        progress?.(completedPercentage(index, candidates.length));
      }
    }
    progress?.(100);
    if (request.spacingArcSeconds > 0 && issues.length) throw new Error(issues.map(issue => issue.message).join(" "));
    return request.spacingArcSeconds === 0
      ? { resolutionArcSeconds: this.overview.arcSeconds, sourceIndex: 0, ...(issues.length ? { issues } : {}) }
      : null;
  }

  sampleGrid(grid: ElevationGridQuery, signal?: AbortSignal, progress?: ProgressReporter): Promise<ElevationFrame> {
    return sampleCoverageGrid(this, grid, AbortSignal.any([this.lifetime.signal, ...(signal ? [signal] : [])]), progress);
  }

  async sample(query: ElevationQuery, signal?: AbortSignal, progress?: ProgressReporter): Promise<ElevationFrame> {
    signal = AbortSignal.any([this.lifetime.signal, ...(signal ? [signal] : [])]);
    signal.throwIfAborted();
    validateQuery(query);
    const requestedBounds = queryBounds(query);
    const width = query.longitudes.length;
    const values = new Float32Array(width * query.latitudes.length).fill(Number.NaN);
    const provenance = new Uint16Array(values.length);
    let missing = values.length;
    let matched = query.spacingArcSeconds >= this.overview.arcSeconds && query.spacingArcSeconds > 0;
    const candidates = matched ? [] : this.candidates(query.spacingArcSeconds, query.allowCoarser);
    const issues = matched ? [] : this.unavailable();
    for (const [layerIndex, layer] of candidates.entries()) {
      let assets: readonly RasterAsset[];
      try {
        assets = await layer.client.assetsFor({ bounds: requestedBounds }, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        this.failed(layer, error);
        issues.push({ sourceIndex: layer.provenance, message: layer.lastError! });
        progress?.(completedPercentage(layerIndex, candidates.length));
        continue;
      }
      let failed = false;
      let failure: unknown;
      for (const asset of assets.filter(asset => intersects(asset, requestedBounds))) {
        const [west, south, east, north] = asset.bounds ?? requestedBounds;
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
        let sampler;
        let grid: Float32Array | undefined;
        try {
          if (layer.adapter.sampleGrid) {
            grid = await layer.adapter.sampleGrid(asset, query.longitudes.subarray(left, right + 1),
              query.latitudes.subarray(top, bottom + 1), signal);
          } else sampler = await layer.adapter.samplerFor?.(asset, bounds, signal);
        } catch (error) {
          if (signal?.aborted) throw error;
          failed = true;
          failure = error;
          continue;
        }
        if (!sampler && !grid) continue;
        const gridWidth = right - left + 1;
        for (let row = top; row <= bottom; row++) {
          for (let column = left; column <= right; column++) {
            const index = row * width + column;
            if (Number.isFinite(values[index])) continue;
            const value = grid?.[(row - top) * gridWidth + column - left]
              ?? sampler?.(query.longitudes[column] ?? 0, query.latitudes[row] ?? 0) ?? Number.NaN;
            if (!Number.isFinite(value)) continue;
            values[index] = value;
            provenance[index] = layer.provenance;
            matched = true;
            missing--;
          }
        }
        if (missing === 0) break;
      }
      if (failed) {
        this.failed(layer, failure);
        issues.push({ sourceIndex: layer.provenance, message: layer.lastError! });
      }
      else this.succeeded(layer);
      progress?.(missing === 0 ? 100 : completedPercentage(layerIndex, candidates.length));
      if (missing === 0) break;
    }
    progress?.(100);
    if (!matched && query.spacingArcSeconds > 0) {
      throw new Error(`No enabled terrain dataset can provide ${query.spacingArcSeconds} arc-second detail in this view.`);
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
    return { values, provenance, ...(issues.length ? { issues } : {}) };
  }

  setSourceEnabled(sourceIndex: number, enabled: boolean): Promise<SourceState[]> {
    const layer = this.layers[sourceIndex - 1];
    if (!layer) return Promise.reject(new Error("Unknown terrain source."));
    layer.enabled = enabled;
    layer.failures = 0;
    layer.retryAt = 0;
    return this.sourceStates();
  }

  sourceStates(): Promise<SourceState[]> {
    return Promise.resolve(this.layers.map(layer => ({
      sourceIndex: layer.provenance,
      enabled: layer.enabled,
      failures: layer.failures,
      retryAt: layer.retryAt,
    })));
  }

  close(): void {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort(new DOMException("Terrain dataset closed.", "AbortError"));
    for (const layer of this.layers) layer.adapter.close?.();
    this.onClose?.(this);
  }

  private candidates(spacingArcSeconds: number, allowCoarser = false): SourceLayer[] {
    const available = this.layers.filter(layer => layer.enabled && layer.retryAt <= this.dependencies.clock());
    if (spacingArcSeconds === 0) return available;
    const adequate = available.filter(layer => layer.definition.arcSeconds <= spacingArcSeconds)
      .toSorted((first, second) => second.definition.arcSeconds - first.definition.arcSeconds);
    return allowCoarser ? [...adequate, ...available.filter(layer => layer.definition.arcSeconds > spacingArcSeconds)
      .toSorted((first, second) => first.definition.arcSeconds - second.definition.arcSeconds)] : adequate;
  }

  private unavailable(): TerrainIssue[] {
    return this.layers.filter(layer => layer.enabled && layer.retryAt > this.dependencies.clock())
      .map(layer => ({ sourceIndex: layer.provenance, message: layer.lastError ?? `${layer.definition.name} is temporarily unavailable.` }));
  }

  private failed(layer: SourceLayer, error: unknown): void {
    layer.failures++;
    layer.lastError = `${layer.definition.name} is temporarily unavailable. ${error instanceof Error ? error.message : String(error)}`;
    layer.retryAt = this.dependencies.clock() + Math.min(60_000, 1_000 * 2 ** (layer.failures - 1));
  }

  private succeeded(layer: SourceLayer): void {
    layer.failures = 0;
    layer.lastError = undefined;
    layer.retryAt = 0;
  }
}

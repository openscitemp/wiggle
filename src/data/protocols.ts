import type { Bounds, GridInfo } from "../domain/geo.ts";

export interface DriverDefinition {
  readonly [property: string]: unknown;
  readonly type: string;
}

export interface UrlClientDefinition extends DriverDefinition {
  type: "url";
  url: string;
}

export interface TemplateClientDefinition extends DriverDefinition {
  tileLatitude?: "north" | "south";
  tileSizeDegrees: number;
  type: "template";
  url: string;
}

export interface S3ClientDefinition extends DriverDefinition {
  endpoint: string;
  key: string;
  tileLatitude?: "north" | "south";
  tileSizeDegrees: number;
  type: "s3";
}

export interface StacClientDefinition extends DriverDefinition {
  asset: string;
  assetBaseUrl?: string;
  assetIdRemove?: string;
  assetTemplate?: string;
  collection: string;
  endpoint: string;
  type: "stac";
}

export type DataSourceDefinition = DriverDefinition;
export type DataAdapterDefinition = DriverDefinition;

export interface GeoTiffAdapterDefinition extends DriverDefinition {
  type: "geotiff";
  wholeFile?: boolean;
  zeroIsNoData?: boolean;
}

export interface SourceMetadata {
  arcSeconds: number;
  citationUrl: string;
  name: string;
  notice?: string;
  surface?: string;
}

export interface SourceState {
  enabled: boolean;
  failures: number;
  retryAt: number;
  sourceIndex: number;
}

export interface RasterSourceDefinition extends SourceMetadata {
  adapter: DataAdapterDefinition;
  client: DataSourceDefinition;
  probe: [longitude: number, latitude: number];
}

export interface OverviewDefinition extends RasterSourceDefinition, GridInfo {
  resolutionArcMinutes: number;
}

export interface TerrainManifest {
  overview: OverviewDefinition;
  sources: RasterSourceDefinition[];
}

export interface RasterAsset {
  bounds?: Bounds;
  href: string;
}

export interface DataSourceClient<Query, Asset> {
  assetsFor(query: Query, signal?: AbortSignal): Promise<readonly Asset[]>;
  firstAssetFor(query: Query, signal?: AbortSignal): Promise<Asset | undefined>;
}

export interface SpatialAssetQuery {
  bounds: Bounds;
}

export type RasterSourceClient = DataSourceClient<SpatialAssetQuery, RasterAsset>;

export type ElevationSampler = (longitude: number, latitude: number) => number;

export interface GridExpectation {
  bounds: Bounds;
  height: number;
  width: number;
}

export interface RasterAdapter {
  covers(asset: RasterAsset, bounds: Bounds, signal?: AbortSignal): Promise<boolean>;
  loadGrid(asset: RasterAsset, expectation: GridExpectation, signal?: AbortSignal): Promise<Float32Array>;
  close?(): void;
  sampleGrid?(asset: RasterAsset, longitudes: Float64Array, latitudes: Float64Array, signal?: AbortSignal): Promise<Float32Array>;
  samplerFor?(asset: RasterAsset, bounds: Bounds, signal?: AbortSignal): Promise<ElevationSampler | null>;
}

export interface ElevationQuery {
  /** Permit lower-resolution sources to fill uncovered cells without discarding the requested spacing. */
  allowCoarser?: boolean;
  latitudes: Float64Array;
  longitudes: Float64Array;
  spacingArcSeconds: number;
}

export interface ElevationFrame {
  issues?: TerrainIssue[];
  provenance: Uint16Array;
  values: Float32Array;
}

export interface TerrainMatchRequest {
  bounds: Bounds;
  spacingArcSeconds: number;
}

export interface TerrainMatch {
  issues?: TerrainIssue[];
  resolutionArcSeconds: number;
  sourceIndex: number;
}

export interface TerrainIssue {
  sourceIndex: number;
  message: string;
}

export type ProgressReporter = (percentage: number) => void;
export type LoadTracker = <Result>(load: (progress: ProgressReporter) => Promise<Result>) => Promise<Result>;

export interface ElevationGridQuery {
  bounds: Bounds;
  width: number;
  height: number;
  edges: boolean;
}

export interface TerrainModel {
  readonly heights: Float32Array;
  readonly info: GridInfo;
  readonly maxWaterLevel: number;
  readonly minWaterLevel: number;
  readonly overview: SourceMetadata;
  readonly sources: SourceMetadata[];
  elevationAt(longitude: number, latitude: number): number;
  match(request: TerrainMatchRequest, signal?: AbortSignal, progress?: ProgressReporter): Promise<TerrainMatch | null>;
  sample(query: ElevationQuery, signal?: AbortSignal, progress?: ProgressReporter): Promise<ElevationFrame>;
  sampleGrid(query: ElevationGridQuery, signal?: AbortSignal, progress?: ProgressReporter): Promise<ElevationFrame>;
  setSourceEnabled(sourceIndex: number, enabled: boolean): Promise<SourceState[]>;
  sourceStates(): Promise<SourceState[]>;
}

export interface TerrainHandle extends TerrainModel {
  close(): void | Promise<void>;
}

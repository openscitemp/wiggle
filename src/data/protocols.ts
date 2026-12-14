import type { Bounds, GridInfo } from "../domain/geo.ts";

export interface DriverDefinition {
  readonly [property: string]: unknown;
  readonly type: string;
}

export interface UrlClientDefinition extends DriverDefinition {
  bounds: Bounds;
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
  bounds: Bounds;
  href: string;
}

export interface DataSourceClient<Query, Asset> {
  assetsFor(query: Query): Promise<readonly Asset[]>;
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
  loadGrid(asset: RasterAsset, expectation: GridExpectation): Promise<Float32Array>;
  samplerFor(asset: RasterAsset, bounds: Bounds, signal?: AbortSignal): Promise<ElevationSampler | null>;
}

export interface ElevationQuery {
  latitudes: Float64Array;
  longitudes: Float64Array;
  spacingArcSeconds: number;
}

export interface ElevationFrame {
  provenance: Uint16Array;
  values: Float32Array;
}

export type LoadTracker = <Result>(load: () => Promise<Result>) => Promise<Result>;

export interface TerrainModel {
  readonly heights: Float32Array;
  readonly info: GridInfo;
  readonly maxWaterLevel: number;
  readonly minWaterLevel: number;
  readonly overview: SourceMetadata;
  readonly sources: SourceMetadata[];
  elevationAt(longitude: number, latitude: number): number;
  sample(query: ElevationQuery, signal?: AbortSignal): Promise<ElevationFrame>;
}

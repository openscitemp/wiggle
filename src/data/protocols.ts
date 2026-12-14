import type { Bounds, GridInfo } from "../domain/geo.ts";

export interface UrlClientDefinition {
  bounds: Bounds;
  type: "url";
  url: string;
}

export interface TemplateClientDefinition {
  tileLatitude?: "north" | "south";
  tileSizeDegrees: number;
  type: "template";
  url: string;
}

export interface S3ClientDefinition {
  endpoint: string;
  key: string;
  tileLatitude?: "north" | "south";
  tileSizeDegrees: number;
  type: "s3";
}

export type DataSourceDefinition = S3ClientDefinition | TemplateClientDefinition | UrlClientDefinition;

export interface GeoTiffAdapterDefinition {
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
  adapter: GeoTiffAdapterDefinition;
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

export interface DataSourceClient {
  assetsFor(longitudes: ArrayLike<number>, latitudes: ArrayLike<number>): Promise<RasterAsset[]>;
}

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

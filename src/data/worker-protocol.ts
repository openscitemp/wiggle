import type { GeoPoint, GridInfo } from "../domain/geo.ts";
import type {
  CoverageFrame, CoverageSample, ElevationFrame, ElevationQuery, SourceMetadata, SourceState, TerrainMatch,
  TemporalPosition, TerrainMatchRequest,
} from "./protocols.ts";

export interface TerrainBootstrap {
  heights: Float32Array;
  info: GridInfo;
  maxWaterLevel: number;
  minWaterLevel: number;
  overview: SourceMetadata;
  sources: SourceMetadata[];
}

export interface SnowBootstrap {
  sources: SourceMetadata[];
  times: readonly TemporalPosition[];
}

export interface DataBootstrap {
  snow: SnowBootstrap;
  terrain: TerrainBootstrap;
}

export interface WorkerOperations {
  load: { arguments: [terrainManifestUrl: string, snowManifestUrl: string]; result: DataBootstrap };
  match: { arguments: [request: TerrainMatchRequest]; result: TerrainMatch | null };
  sample: { arguments: [query: ElevationQuery]; result: ElevationFrame };
  snowOverview: { arguments: [time: string]; result: CoverageFrame | null };
  snowAt: { arguments: [time: string, location: GeoPoint]; result: CoverageSample };
  setSourceEnabled: { arguments: [sourceIndex: number, enabled: boolean]; result: SourceState[] };
  sourceStates: { arguments: []; result: SourceState[] };
}

export type WorkerRequest = {
  [Operation in keyof WorkerOperations]: {
    arguments: WorkerOperations[Operation]["arguments"];
    id: number;
    operation: Operation;
  }
}[keyof WorkerOperations] | { id: number; operation: "cancel" };

export type WorkerResponse =
  | { id: number; progress: number }
  | { id: number; ok: false; error: string }
  | { id: number; ok: true; result: CoverageFrame | CoverageSample | DataBootstrap | ElevationFrame
    | SourceState[] | TerrainMatch | null };

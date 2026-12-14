import type { GeoPoint, GridInfo } from "../domain/geo.ts";
import type {
  ElevationFrame, ElevationQuery, SnowCoverage, SourceMetadata, SourceState, TerrainMatch, TerrainMatchRequest,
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
  source: SourceMetadata;
  year: number;
}

export interface DataBootstrap {
  snow: SnowBootstrap;
  terrain: TerrainBootstrap;
}

export interface WorkerOperations {
  load: { arguments: [terrainManifestUrl: string, snowManifestUrl: string]; result: DataBootstrap };
  match: { arguments: [request: TerrainMatchRequest]; result: TerrainMatch | null };
  sample: { arguments: [query: ElevationQuery]; result: ElevationFrame };
  snowOverview: { arguments: [day: number]; result: SnowCoverage | null };
  snowAt: { arguments: [day: number, location: GeoPoint]; result: number };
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
  | { id: number; ok: true; result: DataBootstrap | ElevationFrame | SnowCoverage | number | SourceState[] | TerrainMatch | null };

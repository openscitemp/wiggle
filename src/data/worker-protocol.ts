import type { GridInfo } from "../domain/geo.ts";
import type {
  ElevationFrame, ElevationQuery, SnowFrame, SnowQuery, SourceMetadata, SourceState, TerrainMatch, TerrainMatchRequest,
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
  height: number;
  modelCitationUrl: string;
  modelName: string;
  source: SourceMetadata;
  width: number;
}

export interface DataBootstrap {
  snow: SnowBootstrap;
  terrain: TerrainBootstrap;
}

export interface WorkerOperations {
  load: { arguments: [terrainManifestUrl: string, snowManifestUrl: string]; result: DataBootstrap };
  match: { arguments: [request: TerrainMatchRequest]; result: TerrainMatch | null };
  sample: { arguments: [query: ElevationQuery]; result: ElevationFrame };
  snow: { arguments: [query: SnowQuery]; result: SnowFrame };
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
  | { id: number; ok: true; result: DataBootstrap | ElevationFrame | SnowFrame | SourceState[] | TerrainMatch | null };

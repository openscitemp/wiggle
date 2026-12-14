import type { GridInfo } from "../domain/geo.ts";
import type {
  ElevationFrame, ElevationQuery, SourceMetadata, TerrainMatch, TerrainMatchRequest,
} from "./protocols.ts";

export interface TerrainBootstrap {
  heights: Float32Array;
  info: GridInfo;
  maxWaterLevel: number;
  minWaterLevel: number;
  overview: SourceMetadata;
  sources: SourceMetadata[];
}

export interface WorkerOperations {
  load: { arguments: [manifestUrl: string]; result: TerrainBootstrap };
  match: { arguments: [request: TerrainMatchRequest]; result: TerrainMatch | null };
  sample: { arguments: [query: ElevationQuery]; result: ElevationFrame };
}

export type WorkerRequest = {
  [Operation in keyof WorkerOperations]: {
    arguments: WorkerOperations[Operation]["arguments"];
    id: number;
    operation: Operation;
  }
}[keyof WorkerOperations] | { id: number; operation: "cancel" };

export type WorkerResponse =
  | { id: number; ok: false; error: string }
  | { id: number; ok: true; result: ElevationFrame | TerrainBootstrap | TerrainMatch | null };

import type { GridInfo } from "../domain/geo.ts";
import type {
  ElevationFrame, ElevationQuery, SourceMetadata, SourceState, TerrainMatch, TerrainMatchRequest,
} from "./protocols.ts";
import type { FieldBatch, FieldError, FieldReadRequest, FieldSource, OpenFieldResult } from "../fields/protocols.ts";

export interface TerrainBootstrap {
  heights: Float32Array;
  info: GridInfo;
  maxWaterLevel: number;
  minWaterLevel: number;
  overview: SourceMetadata;
  sources: SourceMetadata[];
}

export interface WorkerOperations {
  closeField: { arguments: [fieldId: number]; result: void };
  load: { arguments: [manifestUrl: string]; result: TerrainBootstrap };
  match: { arguments: [request: TerrainMatchRequest]; result: TerrainMatch | null };
  openField: { arguments: [source: FieldSource]; result: OpenFieldResult };
  readField: { arguments: [fieldId: number, request: FieldReadRequest]; result: FieldBatch };
  sample: { arguments: [query: ElevationQuery]; result: ElevationFrame };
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
  | { id: number; ok: false; error: { code?: FieldError["code"]; message: string } }
  | { id: number; ok: true; result: ElevationFrame | FieldBatch | OpenFieldResult | SourceState[] | TerrainBootstrap | TerrainMatch | null | void };

import type { GridInfo } from "../domain/geo.ts";
import type {
  ElevationFrame, ElevationGridQuery, ElevationQuery, SourceMetadata, SourceState, TerrainMatch, TerrainMatchRequest,
} from "./protocols.ts";
import type {
  FieldBatch, FieldError, FieldReadRequest, FieldSource, OpenFieldResult, FieldProbe, FieldProbeRequest,
} from "../fields/protocols.ts";
import type { OpenScenarioResult, ScenarioDefinition, ScenarioResult, ScenarioStep } from "../scenarios/protocols.ts";

export interface TerrainBootstrap {
  heights: Float32Array;
  info: GridInfo;
  maxWaterLevel: number;
  minWaterLevel: number;
  overview: SourceMetadata;
  sources: SourceMetadata[];
}

export interface WorkerOperations {
  advanceScenario: { arguments: [scenarioId: number, step: ScenarioStep]; result: ScenarioResult };
  closeScenario: { arguments: [scenarioId: number]; result: void };
  closeField: { arguments: [fieldId: number]; result: void };
  load: { arguments: [manifestUrl: string]; result: TerrainBootstrap };
  match: { arguments: [request: TerrainMatchRequest]; result: TerrainMatch | null };
  openField: { arguments: [source: FieldSource]; result: OpenFieldResult };
  openScenario: { arguments: [definition: ScenarioDefinition]; result: OpenScenarioResult };
  probeField: { arguments: [fieldId: number, request: FieldProbeRequest]; result: FieldProbe };
  readField: { arguments: [fieldId: number, request: FieldReadRequest]; result: FieldBatch };
  resetScenario: { arguments: [scenarioId: number]; result: void };
  sample: { arguments: [query: ElevationQuery]; result: ElevationFrame };
  sampleGrid: { arguments: [query: ElevationGridQuery]; result: ElevationFrame };
  setSourceEnabled: { arguments: [sourceIndex: number, enabled: boolean]; result: SourceState[] };
  sourceStates: { arguments: []; result: SourceState[] };
}

export type WorkerRequest = {
  [Operation in keyof WorkerOperations]: {
    arguments: WorkerOperations[Operation]["arguments"];
    id: number;
    operation: Operation;
    reportProgress?: boolean;
  }
}[keyof WorkerOperations] | { id: number; operation: "cancel" };

export type WorkerResponse =
  | { id: number; progress: number }
  | { id: number; ok: false; error: { code?: FieldError["code"]; message: string } }
  | { id: number; ok: true; result: ElevationFrame | FieldBatch | FieldProbe | OpenFieldResult | OpenScenarioResult | ScenarioResult | SourceState[] | TerrainBootstrap | TerrainMatch | null | void };

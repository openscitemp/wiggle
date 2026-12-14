import type { Bounds } from "../domain/geo.ts";
import type { FieldBatch, FieldMetadata, FieldSelection, OpenFieldResult, ScalarTile } from "../fields/protocols.ts";

export interface ScenarioGrid {
  bounds: Bounds;
  height: number;
  width: number;
}

export interface ScenarioDefinition {
  grid: ScenarioGrid;
  inputs: Readonly<Record<string, { field: OpenFieldResult; selection: FieldSelection; resampling?: "linear" | "nearest" }>>;
  model: string;
  parameters: Readonly<Record<string, number>>;
}

export interface ScenarioStep {
  /** Beginning of the forcing interval, in UTC. */
  date: string;
  hours: number;
  selections?: Readonly<Record<string, FieldSelection>>;
}

export interface OpenScenarioResult {
  metadata: FieldMetadata;
  scenarioId: number;
}

export interface ScenarioResult {
  /** Committed simulation time at the end of the interval, in UTC. */
  date: string;
  outputs: Readonly<Record<string, FieldBatch>>;
}

export interface ScenarioService {
  /** Cancellation returns the worker's committed result or rejects once cancellation is acknowledged. */
  advance(scenarioId: number, step: ScenarioStep, signal?: AbortSignal): Promise<ScenarioResult>;
  close(scenarioId: number): Promise<void>;
  open(definition: ScenarioDefinition, signal?: AbortSignal): Promise<OpenScenarioResult>;
  reset(scenarioId: number): Promise<void>;
}

export interface ScenarioModel {
  readonly metadata: FieldMetadata;
  advance(inputs: Readonly<Record<string, ScalarTile>>, step: ScenarioStep, signal: AbortSignal): Promise<ScenarioResult>;
  close(): void;
  reset(): void;
}

export type ScenarioFactory = (definition: ScenarioDefinition, signal?: AbortSignal) => Promise<ScenarioModel>;

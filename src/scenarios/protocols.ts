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
  date: string;
  hours: number;
  selections?: Readonly<Record<string, FieldSelection>>;
}

export interface OpenScenarioResult {
  metadata: FieldMetadata;
  scenarioId: number;
}

export interface ScenarioResult {
  date: string;
  outputs: Readonly<Record<string, FieldBatch>>;
}

export interface ScenarioService {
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

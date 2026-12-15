import type { Bounds } from "../domain/geo.ts";
import type { FieldBatch, FieldMetadata, FieldSelection, FieldSource, OpenFieldResult, ScalarTile } from "../fields/protocols.ts";

export interface ScenarioGrid {
  bounds: Bounds;
  height: number;
  width: number;
}

export interface ScenarioDefinition {
  grid: ScenarioGrid;
  inputs: Readonly<Record<string, ScenarioInput>>;
  model: string;
  parameters: Readonly<Record<string, number>>;
}

interface StepSelection {
  /** Beginning of the forcing interval, in UTC. */
  date: string;
  selections?: Readonly<Record<string, FieldSelection>>;
}

export type ScenarioStep = StepSelection & ({ hours: number; months?: never } | { hours?: never; months: 1 });

interface ForcingFrame {
  /** Explicit coordinates resolved against the opened source; never infer axis meaning. */
  coordinates?: Readonly<Record<string, number>>;
  selection: FieldSelection;
  source: Exclude<FieldSource, { kind: "file" }>;
}

export type ScenarioForcing = { calendar: "gregorian" } & (
  | { kind: "dated"; frames: readonly (ForcingFrame & { start: string; end: string })[] }
  | { kind: "climatology"; period: readonly [startYear: number, endYear: number];
    frames: readonly (ForcingFrame & { month: number })[] }
);

export type ScenarioInput = { resampling?: "linear" | "nearest" } & (
  | { field: OpenFieldResult; selection: FieldSelection }
  | { forcing: ScenarioForcing }
);

export interface ScenarioForcingMetadata {
  calendar?: "gregorian";
  end: string;
  kind: "field" | ScenarioForcing["kind"];
  period?: readonly [number, number];
  provenance: FieldMetadata["provenance"];
  selection: FieldSelection;
  start: string;
}

export interface OpenScenarioResult {
  metadata: FieldMetadata;
  scenarioId: number;
}

export interface ScenarioResult {
  /** Committed simulation time at the end of the interval, in UTC. */
  date: string;
  forcing?: Readonly<Record<string, ScenarioForcingMetadata>>;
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

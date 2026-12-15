import { rasterTopology } from "../fields/coordinates.ts";
import { FieldError, type FieldMetadata, type ScalarTile } from "../fields/protocols.ts";
import { scenarioInterval } from "./calendar.ts";
import { inputProvenance } from "./forcing.ts";
import type { ScenarioDefinition, ScenarioModel, ScenarioResult, ScenarioStep } from "./protocols.ts";

export const PDD_REFERENCE = "https://doi.org/10.3189/172756505781829601";
const parameterNames = ["melt_factor_snow", "temperature_stddev", "snow_temperature", "rain_temperature", "lapse_rate"];
const inputUnits = { temperature: "C", precipitation: "mm", elevation: "m", reference_elevation: "m", land_fraction: "1" };
const variables = [
  { id: "swe", name: "Snow water equivalent per land area", units: "mm" },
  { id: "snowfall", name: "Snowfall water equivalent per step", units: "mm" },
  { id: "snow_melt", name: "Snow meltwater per step", units: "mm" },
  { id: "liquid_water", name: "Rain and snow meltwater per step", units: "mm" },
  { id: "pdd", name: "Positive degree days per step", units: "K day" },
];

interface Exports extends WebAssembly.Exports {
  free(pointer: number): void;
  malloc(bytes: number): number;
  memory: WebAssembly.Memory;
  snow_pdd_step(count: number, days: number, factor: number, sigma: number, snowTemperature: number, rainTemperature: number,
    temperature: number, precipitation: number, valid: number, state: number, output: number): void;
}

let module: Promise<WebAssembly.Module> | undefined;
export async function openPddSnow(definition: ScenarioDefinition, signal?: AbortSignal): Promise<PddSnow> {
  signal?.throwIfAborted();
  module ??= fetch(new URL("../../.generated/pdd/pdd.wasm", import.meta.url)).then(response => {
    if (!response.ok) throw new FieldError("transport", `PDD module returned HTTP ${response.status}.`);
    return WebAssembly.compileStreaming(response);
  }).catch(error => { module = undefined; throw error; });
  const compiled = await module;
  signal?.throwIfAborted();
  return new PddSnow(await WebAssembly.instantiate(compiled), definition);
}

export class PddSnow implements ScenarioModel {
  readonly metadata: FieldMetadata;
  private readonly api: Exports;
  private state: Float64Array;
  private mask: Uint8Array;
  private nextDate?: number;
  private generation = 0;

  constructor(instance: WebAssembly.Instance, private readonly definition: ScenarioDefinition) {
    this.api = instance.exports as Exports;
    const p = definition.parameters;
    if (parameterNames.some(name => !Number.isFinite(p[name])) || Object.keys(p).some(name => !parameterNames.includes(name))
      || p.melt_factor_snow <= 0 || p.temperature_stddev < 0 || p.snow_temperature >= p.rain_temperature
      || p.snow_temperature <= -273.15 || p.lapse_rate < 0) {
      throw new FieldError("invalid-request", "PDD needs explicit finite snow melt factor (mm water/K/day), temperature deviation (K), ordered snow/rain thresholds (C), and lapse rate (K/km).");
    }
    for (const name of Object.keys(inputUnits)) {
      if (!Object.hasOwn(definition.inputs, name)) throw new FieldError("invalid-request", `PDD requires ${name} forcing.`);
    }
    this.state = new Float64Array(definition.grid.width * definition.grid.height);
    this.mask = new Uint8Array(this.state.length).fill(1);
    this.metadata = {
      defaultKind: "scalar", format: "derived", id: "pdd-snow", name: "Monthly positive-degree-day land snow",
      provenance: [{ id: "pdd", label: "Calov & Greve (2005) · land snow accumulation and melt", url: PDD_REFERENCE },
        { id: "lapse-rate", label: "Explicit elevation lapse correction relative to forcing orography",
          url: "https://www.pism.io/docs/climate_forcing/atmosphere.html" },
        ...Object.values(definition.inputs).flatMap(inputProvenance)],
      topology: rasterTopology(definition.grid.bounds, definition.grid.width, definition.grid.height),
      variables: variables.map(variable => ({ ...variable, axes: [], kind: "scalar" })),
    };
  }

  async advance(inputs: Readonly<Record<string, ScalarTile>>, step: ScenarioStep, signal: AbortSignal): Promise<ScenarioResult> {
    if (step.months !== 1) throw new FieldError("unsupported", "The monthly PDD model requires calendar-month mean forcing.");
    const { start, end } = scenarioInterval(step);
    if (this.nextDate !== undefined && start !== this.nextDate) {
      throw new FieldError("invalid-request", "PDD steps must be consecutive; reset before changing the simulation clock.");
    }
    const count = this.state.length;
    const mask = this.mask.slice();
    for (const [name, units] of Object.entries(inputUnits)) {
      const input = inputs[name];
      const geopotential = name === "reference_elevation" && (input?.units === "m2 s-2" || input?.units === "m+2 s-2");
      if (!input || input.units !== units && !(name === "precipitation" && input.units === "mm/day") && !geopotential
        || input.width !== this.definition.grid.width || input.height !== this.definition.grid.height
        || input.values.length !== count || input.mask.length !== count
        || input.bounds.length !== 4 || input.bounds.some((value, index) => value !== this.definition.grid.bounds[index])) {
        throw new FieldError("invalid-metadata", `PDD ${name} forcing must share the scenario grid and declare ${name === "precipitation"
          ? "mm per month or mm/day" : name === "reference_elevation" ? "m or surface geopotential in m2 s-2" : units}.`);
      }
      for (let index = 0; index < count; index++) {
        if (input.mask[index] !== 1 || !Number.isFinite(input.values[index])) mask[index] = 0;
        else if (name === "precipitation" && input.values[index] < 0
          || name === "land_fraction" && (input.values[index] < 0 || input.values[index] > 1)
          || name === "temperature" && input.values[index] <= -273.15) {
          throw new FieldError("invalid-metadata", `PDD ${name} forcing is outside its physical domain.`);
        } else if (name === "land_fraction" && input.values[index] === 0) mask[index] = 0;
      }
    }
    signal.throwIfAborted();
    const days = (end - start) / 86_400_000;
    const temperature = new Float64Array(count);
    const precipitation = new Float64Array(count);
    const p = this.definition.parameters;
    for (let index = 0; index < count; index++) {
      if (mask[index] !== 1) continue;
      temperature[index] = inputs.temperature.values[index]
        - p.lapse_rate * (inputs.elevation.values[index] - inputs.reference_elevation.values[index]
          / (inputs.reference_elevation.units === "m" ? 1 : 9.80665)) / 1000;
      if (!Number.isFinite(temperature[index]) || temperature[index] <= -273.15) {
        throw new FieldError("invalid-metadata", "PDD elevation correction produced a nonphysical temperature.");
      }
      precipitation[index] = inputs.precipitation.values[index] * (inputs.precipitation.units === "mm/day" ? days : 1);
    }
    const allocations: number[] = [];
    const allocate = (values: Float64Array): number => {
      const pointer = this.api.malloc(values.byteLength);
      if (!pointer) throw new FieldError("size-limit", "PDD exhausted its 32 MiB WebAssembly memory budget.");
      allocations.push(pointer);
      new Float64Array(this.api.memory.buffer, pointer, values.length).set(values);
      return pointer;
    };
    try {
      const t = allocate(temperature);
      const precip = allocate(precipitation);
      const valid = allocate(Float64Array.from(mask));
      const state = allocate(this.state);
      const output = allocate(new Float64Array(count * variables.length));
      for (let offset = 0; offset < count; offset += 4096) {
        signal.throwIfAborted();
        this.api.snow_pdd_step(Math.min(4096, count - offset), days, p.melt_factor_snow, p.temperature_stddev,
          p.snow_temperature, p.rain_temperature, t + offset * 8, precip + offset * 8,
          valid + offset * 8, state + offset * 8, output + offset * variables.length * 8);
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
      signal.throwIfAborted();
      const values = new Float64Array(this.api.memory.buffer, output, count * variables.length);
      const outputs: Record<string, ScalarTile> = {};
      for (const [column, variable] of variables.entries()) {
        const data = new Float32Array(count).fill(Number.NaN);
        let min = Infinity;
        let max = -Infinity;
        for (let index = 0; index < count; index++) {
          if (mask[index] !== 1) continue;
          const value = Math.fround(values[index * variables.length + column]);
          if (!Number.isFinite(value) || value < 0) throw new FieldError("decode", `PDD returned invalid ${variable.name}.`);
          data[index] = value;
          min = Math.min(min, value);
          max = Math.max(max, value);
        }
        outputs[variable.id] = { ...this.definition.grid, generation: this.generation + 1, kind: "scalar", mask: mask.slice(),
          max: Number.isFinite(max) ? max : 0, min: Number.isFinite(min) ? min : 0,
          topology: this.metadata.topology, units: variable.units, values: data };
      }
      this.state = new Float64Array(this.api.memory.buffer, state, count).slice();
      this.mask = mask;
      this.nextDate = end;
      this.generation++;
      return { date: new Date(end).toISOString().replace(".000Z", "Z"), outputs };
    } finally { for (const pointer of allocations) this.api.free(pointer); }
  }

  reset(): void {
    this.state.fill(0);
    this.mask.fill(1);
    this.nextDate = undefined;
  }

  close(): void {
    this.state = new Float64Array();
    this.mask = new Uint8Array();
  }
}

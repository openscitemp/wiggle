import { FieldError, type FieldMetadata, type ScalarTile } from "../fields/protocols.ts";
import { rasterTopology } from "../fields/coordinates.ts";
import { inputProvenance } from "./forcing.ts";
import type { ScenarioDefinition, ScenarioModel, ScenarioResult, ScenarioStep } from "./protocols.ts";

// NOAA-OWP/snow17 0228bca51b3ed3aea28c81a963879dd0ff74453f, Anderson (2006).
export const SNOW17_REFERENCE = "https://www.weather.gov/media/owp/oh/hrl/docs/22snow17.pdf";
const parameterNames = ["scf", "mfmax", "mfmin", "uadj", "si", "nmf", "tipm", "mbase", "pxtemp", "plwhc", "daygm",
  ...Array.from({ length: 11 }, (_, index) => `adc${index + 1}`)];
const variables = [
  { id: "swe", name: "Snow water equivalent", units: "mm" },
  { id: "depth", name: "Snow depth", units: "m" },
  { id: "runoff", name: "Snowpack outflow per step", units: "mm" },
  { id: "snowfall", name: "Snowfall water equivalent per step", units: "mm" },
];

interface Exports extends WebAssembly.Exports {
  free(pointer: number): void;
  malloc(bytes: number): number;
  memory: WebAssembly.Memory;
  snow17_step(count: number, day: number, month: number, year: number, hours: number,
    temperature: number, precipitation: number, latitude: number, elevation: number, pressure: number,
    parameters: number, state: number, valid: number, output: number): void;
}

let module: Promise<WebAssembly.Module> | undefined;
export async function openSnow17(definition: ScenarioDefinition, signal?: AbortSignal): Promise<Snow17> {
  signal?.throwIfAborted();
  module ??= fetch(new URL("../../.generated/snow17/snow17.wasm", import.meta.url))
    .then(response => {
      if (!response.ok) throw new FieldError("transport", `SNOW-17 module returned HTTP ${response.status}.`);
      return WebAssembly.compileStreaming(response);
    }).catch(error => { module = undefined; throw error; });
  const compiled = await module;
  signal?.throwIfAborted();
  return new Snow17(await WebAssembly.instantiate(compiled), definition);
}

export class Snow17 implements ScenarioModel {
  readonly metadata: FieldMetadata;
  private readonly api: Exports;
  private readonly parameters: Float32Array;
  private readonly latitudes: Float32Array;
  private state: Float32Array;
  private mask: Uint8Array;
  private nextDate?: number;
  private hours?: number;
  private generation = 0;

  constructor(instance: WebAssembly.Instance, private readonly definition: ScenarioDefinition) {
    this.api = instance.exports as Exports;
    const p = definition.parameters;
    if (parameterNames.some(name => !Number.isFinite(Math.fround(p[name]))) || Object.keys(p).some(name => !parameterNames.includes(name))
      || p.scf <= 0 || p.mfmin < 0 || p.mfmax <= 0 || p.mfmax < p.mfmin || p.uadj < 0 || p.si <= 0
      || p.nmf < 0 || p.tipm < 0 || p.tipm > 1 || p.plwhc < 0 || p.plwhc > 0.4 || p.daygm < 0
      || parameterNames.slice(11).some((name, index, names) => p[name] < 0 || p[name] > 1
        || index > 0 && p[name] < p[names[index - 1]]) || p.adc11 !== 1) {
      throw new FieldError("invalid-request", "SNOW-17 requires all 22 documented, finite model parameters and an ordered depletion curve ending at 1.");
    }
    for (const name of ["temperature", "precipitation", "elevation", "pressure", "land_mask"]) {
      if (!Object.hasOwn(definition.inputs, name)) throw new FieldError("invalid-request", `SNOW-17 requires ${name} forcing.`);
    }
    const { bounds, height, width } = definition.grid;
    if (bounds[1] + (bounds[3] - bounds[1]) / height / 2 < 0 && p.mfmax !== p.mfmin) {
      throw new FieldError("unsupported", "SNOW-17's built-in seasonal melt curve is Northern Hemisphere only; Southern Hemisphere use requires a validated parameterization.");
    }
    this.parameters = Float32Array.from(parameterNames, name => p[name]);
    this.state = new Float32Array(width * height * 20);
    this.mask = new Uint8Array(width * height).fill(1);
    this.latitudes = Float32Array.from(this.mask, (_, index) => bounds[3] - (bounds[3] - bounds[1]) * (Math.floor(index / width) + 0.5) / height);
    this.metadata = {
      defaultKind: "scalar", format: "derived", id: "snow17", name: "SNOW-17 land snow scenario",
      provenance: [{ id: "snow17", label: "NOAA SNOW-17 · Anderson (2006)", url: SNOW17_REFERENCE },
        ...Object.values(definition.inputs).flatMap(inputProvenance)],
      topology: rasterTopology(bounds, width, height),
      variables: variables.map(variable => ({ ...variable, axes: [], kind: "scalar" })),
    };
  }

  async advance(inputs: Readonly<Record<string, ScalarTile>>, step: ScenarioStep, signal: AbortSignal): Promise<ScenarioResult> {
    if (step.hours === undefined) throw new FieldError("unsupported", "SNOW-17 accepts hourly weather steps, not calendar-month climate forcing.");
    const timestamp = Date.parse(step.date);
    if (this.nextDate !== undefined && timestamp !== this.nextDate) {
      throw new FieldError("invalid-request", "SNOW-17 steps must be consecutive; reset before changing the simulation clock.");
    }
    if (![1, 2, 3, 4, 6, 8, 12, 24].includes(step.hours)) throw new FieldError("invalid-request", "SNOW-17 requires a timestep that divides 24 hours.");
    if (this.hours !== undefined && step.hours !== this.hours) {
      throw new FieldError("invalid-request", "SNOW-17 carryover depends on the timestep; reset before changing its duration.");
    }
    const count = this.mask.length;
    const mask = this.mask.slice();
    for (const [name, units] of [["temperature", "C"], ["precipitation", "mm"], ["elevation", "m"], ["pressure", "hPa"], ["land_mask", "1"]]) {
      const input = inputs[name];
      if (!input || input.units !== units && !(name === "precipitation" && input.units === "mm/day")
        || input.width !== this.definition.grid.width || input.height !== this.definition.grid.height
        || input.values.length !== count || input.mask.length !== count
        || input.bounds.some((value, index) => value !== this.definition.grid.bounds[index])) {
        throw new FieldError("invalid-metadata", `SNOW-17 ${name} forcing must share the scenario grid and declare ${name === "precipitation" ? "mm per step or mm/day" : units}.`);
      }
      for (let index = 0; index < count; index++) {
        if (input.mask[index] !== 1 || !Number.isFinite(input.values[index])) mask[index] = 0;
        else if (name === "land_mask") {
          if (input.values[index] !== 0 && input.values[index] !== 1) throw new FieldError("invalid-metadata", "SNOW-17 needs an explicit binary land mask.");
          if (input.values[index] === 0) mask[index] = 0;
        }
        else if (name === "precipitation" && input.values[index] < 0
          || name === "pressure" && input.values[index] <= 0
          || name === "temperature" && input.values[index] <= -100) {
          throw new FieldError("invalid-metadata", `SNOW-17 ${name} forcing is outside its physical domain.`);
        }
      }
    }
    signal.throwIfAborted();
    const allocations: number[] = [];
    const allocate = (values: Float32Array): number => {
      const pointer = this.api.malloc(values.byteLength);
      if (!pointer) throw new FieldError("size-limit", "SNOW-17 exhausted its 64 MB WebAssembly memory budget.");
      allocations.push(pointer);
      new Float32Array(this.api.memory.buffer, pointer, values.length).set(values);
      return pointer;
    };
    try {
      const temperature = allocate(inputs.temperature.values);
      const precipitation = allocate(inputs.precipitation.values);
      if (inputs.precipitation.units === "mm/day") {
        const totals = new Float32Array(this.api.memory.buffer, precipitation, count);
        for (let index = 0; index < count; index++) totals[index] *= step.hours / 24;
      }
      const latitude = allocate(this.latitudes);
      const elevation = allocate(inputs.elevation.values);
      const pressure = allocate(inputs.pressure.values);
      const parameters = allocate(this.parameters);
      const state = allocate(this.state);
      const valid = allocate(Float32Array.from(mask));
      const output = allocate(new Float32Array(count * 4));
      const date = new Date(timestamp);
      for (let start = 0; start < count; start += 4096) {
        signal.throwIfAborted();
        const length = Math.min(4096, count - start);
        this.api.snow17_step(length, date.getUTCDate(), date.getUTCMonth() + 1, date.getUTCFullYear(), step.hours,
          temperature + start * 4, precipitation + start * 4, latitude + start * 4, elevation + start * 4,
          pressure + start * 4, parameters, state + start * 80, valid + start * 4, output + start * 16);
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
      signal.throwIfAborted();
      const values = new Float32Array(this.api.memory.buffer, output, count * 4);
      const outputs: Record<string, ScalarTile> = {};
      for (let variableIndex = 0; variableIndex < variables.length; variableIndex++) {
        const variable = variables[variableIndex];
        const data = new Float32Array(count).fill(Number.NaN);
        let min = Number.POSITIVE_INFINITY;
        let max = Number.NEGATIVE_INFINITY;
        for (let index = 0; index < count; index++) {
          if (mask[index] !== 1) continue;
          const value = values[index * 4 + variableIndex];
          if (!Number.isFinite(value) || value < 0) throw new FieldError("decode", `SNOW-17 returned invalid ${variable.name}.`);
          data[index] = value;
          min = Math.min(min, value);
          max = Math.max(max, value);
        }
        outputs[variable.id] = { ...this.definition.grid, generation: this.generation + 1, kind: "scalar", mask: mask.slice(),
          max: Number.isFinite(max) ? max : 0, min: Number.isFinite(min) ? min : 0,
          topology: this.metadata.topology, units: variable.units, values: data };
      }
      this.state = new Float32Array(this.api.memory.buffer, state, count * 20).slice();
      this.mask = mask;
      this.nextDate = timestamp + step.hours * 3_600_000;
      this.hours = step.hours;
      this.generation++;
      return { date: new Date(this.nextDate).toISOString().replace(".000Z", "Z"), outputs };
    } finally { for (const pointer of allocations) this.api.free(pointer); }
  }

  reset(): void {
    this.state.fill(0);
    this.mask.fill(1);
    this.nextDate = undefined;
    this.hours = undefined;
  }

  close(): void {
    this.state = new Float32Array();
    this.mask = new Uint8Array();
  }
}

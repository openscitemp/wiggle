import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { beforeAll, test } from "vitest";
import type { FieldMetadata, ScalarTile, ScientificFieldService } from "../src/fields/protocols.ts";
import type { ScenarioDefinition } from "../src/scenarios/protocols.ts";
import { Snow17 } from "../src/scenarios/snow17.ts";
import { PddSnow } from "../src/scenarios/pdd.ts";
import { ScenarioManager } from "../src/scenarios/service.ts";
import { scenarioInterval } from "../src/scenarios/calendar.ts";
import reference from "./snow17-reference.json" with { type: "json" };

let compiled: WebAssembly.Module;
let pddCompiled: WebAssembly.Module;
beforeAll(async () => {
  compiled = await WebAssembly.compile(await readFile(new URL("../.generated/snow17/snow17.wasm", import.meta.url)));
  pddCompiled = await WebAssembly.compile(await readFile(new URL("../.generated/pdd/pdd.wasm", import.meta.url)));
});

void test("public scenario geometry cannot redirect later forcing or change private model metadata", async () => {
  for (const kind of ["snow17", "pdd-snow"]) {
    const config = definition(50);
    config.model = kind;
    if (kind === "pdd-snow") {
      config.parameters = { melt_factor_snow: 3, temperature_stddev: 0, snow_temperature: 0, rain_temperature: 2, lapse_rate: 0 };
      config.inputs = Object.fromEntries(["temperature", "precipitation", "elevation", "reference_elevation", "land_fraction"]
        .map(name => [name, { field: { fieldId: 1, metadata }, selection: {} }]));
    }
    for (const [name, binding] of Object.entries(config.inputs)) {
      assert.ok("selection" in binding);
      binding.selection = { variableId: name };
    }
    const reads: number[] = [];
    const fields: ScientificFieldService = {
      close: () => Promise.resolve(), open: () => Promise.reject(new Error("unused")), probe: () => Promise.resolve({ value: null }),
      read: (_id, request) => {
        assert.ok(request.bounds);
        reads.push(request.bounds[0]);
        const input = forcing(config, [-10, request.bounds[0] > 5 ? 100 : 10, 0, 1013.25, 1]);
        const name = request.variableId === "reference_elevation" ? "elevation"
          : request.variableId === "land_fraction" ? "land_mask" : request.variableId!;
        return Promise.resolve({ ...input[name], bounds: request.bounds });
      },
    };
    const manager = new ScenarioManager(fields, { [kind]: definition => Promise.resolve(kind === "snow17"
      ? new Snow17(new WebAssembly.Instance(compiled), definition) : new PddSnow(new WebAssembly.Instance(pddCompiled), definition)) });
    const opened = await manager.open(config);
    assert.ok(opened.metadata.topology.kind === "regular");
    opened.metadata.topology.affine[0] = 100;
    const first = await manager.advance(opened.scenarioId, kind === "snow17"
      ? { date: "2026-01-01T00:00:00Z", hours: 24 } : { date: "2026-01-01T00:00:00Z", months: 1 });
    const snow = first.outputs.swe;
    assert.ok(snow.kind === "scalar" && snow.topology.kind === "regular");
    assert.equal(snow.topology.affine[0], 0);
    snow.bounds[0] += 10;
    snow.bounds[2] += 10;
    snow.topology.affine[0] = 200;
    const second = await manager.advance(opened.scenarioId, kind === "snow17"
      ? { date: "2026-01-02T00:00:00Z", hours: 24 } : { date: "2026-02-01T00:00:00Z", months: 1 });
    assert.ok(second.outputs.swe.kind === "scalar" && second.outputs.swe.topology.kind === "regular");
    assert.equal(second.outputs.swe.values[0], 20);
    assert.deepEqual(second.outputs.swe.bounds, config.grid.bounds);
    assert.equal(second.outputs.swe.topology.affine[0], 0);
    assert.ok(reads.every(west => west === config.grid.bounds[0]));
    await manager.close(opened.scenarioId);
  }
});

const names = ["scf", "mfmax", "mfmin", "uadj", "si", "nmf", "tipm", "mbase", "pxtemp", "plwhc", "daygm",
  ...Array.from({ length: 11 }, (_, index) => `adc${index + 1}`)];
const metadata: FieldMetadata = { defaultKind: "scalar", format: "derived", id: "fixture", name: "Synthetic forcing fixture",
  provenance: [], topology: { crs: "EPSG:4326", kind: "mesh" }, variables: [] };

function definition(latitude: number): ScenarioDefinition {
  return { model: "snow17", grid: { bounds: [-0.5, latitude - 0.5, 1.5, latitude + 1.5], width: 2, height: 2 },
    parameters: Object.fromEntries(names.map((name, index) => [name, reference.parameters[index]])),
    inputs: Object.fromEntries(["temperature", "precipitation", "elevation", "pressure", "land_mask"]
      .map(name => [name, { field: { fieldId: 1, metadata }, selection: {} }])) };
}

function forcing(config: ScenarioDefinition, values: readonly number[]): Record<string, ScalarTile> {
  return Object.fromEntries(["temperature", "precipitation", "elevation", "pressure", "land_mask"].map((name, index) => [name, {
    ...config.grid, generation: 1, kind: "scalar", mask: new Uint8Array(4).fill(1), max: values[index], min: values[index],
    topology: metadata.topology, units: ["C", "mm", "m", "hPa", "1"][index], values: new Float32Array(4).fill(values[index]),
  }]));
}

void test("WebAssembly SNOW-17 matches independently compiled NOAA Fortran fixtures", async () => {
  for (const fixture of reference.cases) {
    const config = definition(fixture.latitude);
    const model = new Snow17(await WebAssembly.instantiate(compiled), config);
    const stepMs = fixture.hours * 3_600_000;
    let precipitationTotal = 0;
    let outflowTotal = 0;
    for (let index = 0; index < reference.temperature.length; index++) {
      const date = new Date(Date.parse(fixture.start) + index * stepMs).toISOString().replace(".000Z", "Z");
      const result = await model.advance(forcing(config, [reference.temperature[index], reference.precipitation[index],
        fixture.elevation, fixture.pressure, 1]), { date, hours: fixture.hours }, new AbortController().signal);
      assert.equal(result.date, new Date(Date.parse(date) + stepMs).toISOString().replace(".000Z", "Z"));
      for (const [column, id] of ["swe", "depth", "runoff", "snowfall"].entries()) {
        const output = result.outputs[id];
        assert.ok(output.kind === "scalar");
        const expected = fixture.expected[index][column];
        const actual = output.values[2];
        assert.ok(Math.abs(actual - expected) <= Math.max(0.0001, Math.abs(expected) * 0.00003),
          `${fixture.latitude}°, step ${index}, ${id}: ${actual} vs native Fortran ${expected}`);
      }
      const { swe, runoff } = result.outputs;
      assert.ok(swe.kind === "scalar" && runoff.kind === "scalar");
      precipitationTotal += reference.precipitation[index];
      outflowTotal += runoff.values[2];
      assert.ok(Math.abs(precipitationTotal - outflowTotal - swe.values[2]) < 0.0001,
        `Precipitation must equal stored water plus outflow at ${fixture.hours} hours, step ${index}`);
    }
    model.close();
  }
});

void test("native fixtures isolate season and latitude; elevation alone does not downscale forcing", () => {
  const fixture = (latitude: number, elevation: number, month: number) => {
    const found = reference.cases.find(value => value.latitude === latitude && value.elevation === elevation
      && value.pressure === 1013.25 && value.hours === 24 && new Date(value.start).getUTCMonth() === month - 1);
    assert.ok(found, `Missing isolated fixture for ${latitude}°, ${elevation} m, month ${month}`);
    return found.expected;
  };
  const winter = fixture(50, 0, 1);
  const summer = fixture(50, 0, 7);
  assert.notDeepEqual(winter.map(value => value[0]), summer.map(value => value[0]));
  assert.deepEqual(summer, fixture(70, 0, 7));
  assert.notDeepEqual(fixture(50, 0, 4).map(value => value[0]), fixture(70, 0, 4).map(value => value[0]));
  assert.deepEqual(fixture(50, 3000, 1), winter);
});

void test("snow masks persist after missing forcing, reset restores state, and cancellation is atomic", async () => {
  const config = definition(50);
  const model = new Snow17(await WebAssembly.instantiate(compiled), config);
  const input = forcing(config, [-10, 10, 0, 1013.25, 1]);
  input.land_mask.values[0] = 0;
  input.temperature.mask[1] = 0;
  const step = { date: "2026-01-01T00:00:00Z", hours: 24 };
  const abort = new AbortController();
  const cancelled = model.advance(input, step, abort.signal);
  abort.abort(new Error("cancelled simulation"));
  await assert.rejects(cancelled, /cancelled simulation/u);
  const result = await model.advance(input, step, new AbortController().signal);
  const snow = result.outputs.swe;
  assert.ok(snow.kind === "scalar");
  assert.deepEqual([...snow.mask], [0, 0, 1, 1]);
  assert.equal(snow.values[2], 10);
  input.temperature.mask[1] = 1;
  const next = await model.advance(input, { ...step, date: "2026-01-02T00:00:00Z" }, new AbortController().signal);
  assert.ok(next.outputs.swe.kind === "scalar" && next.outputs.swe.mask[1] === 0);
  await assert.rejects(model.advance(input, step, new AbortController().signal), /consecutive/u);
  model.reset();
  const reset = await model.advance(input, step, new AbortController().signal);
  assert.ok(reset.outputs.swe.kind === "scalar" && reset.outputs.swe.values[1] === 10);
  input.temperature.units = "K";
  model.reset();
  await assert.rejects(model.advance(input, step, new AbortController().signal), /declare C/u);
  assert.throws(() => new Snow17(new WebAssembly.Instance(compiled), definition(-20)), /Northern Hemisphere/u);
  model.close();
});

void test("snow carryover keeps its committed timestep until reset, and cancelled steps do not pin it", async () => {
  const config = definition(50);
  const model = new Snow17(await WebAssembly.instantiate(compiled), config);
  const signal = new AbortController().signal;
  const snow = forcing(config, [-10, 10, 0, 1013.25, 1]);
  const dry = forcing(config, [-10, 0, 0, 1013.25, 1]);
  const step = { date: "2026-01-01T00:00:00Z", hours: 24 };
  await model.advance(snow, step, signal);
  await assert.rejects(model.advance(dry, { date: "2026-01-02T00:00:00Z", hours: 3 }, signal), /reset before changing its duration/u);
  const retry = await model.advance(dry, { date: "2026-01-02T00:00:00Z", hours: 24 }, signal);
  assert.ok(retry.outputs.swe.kind === "scalar" && retry.outputs.swe.values[2] === 10);
  assert.ok(retry.outputs.runoff.kind === "scalar" && retry.outputs.runoff.values[2] === 0);
  model.reset();
  const abort = new AbortController();
  const cancelled = model.advance(snow, step, abort.signal);
  abort.abort(new Error("cancelled before commit"));
  await assert.rejects(cancelled, /cancelled before commit/u);
  const changed = await model.advance(snow, { ...step, hours: 3 }, signal);
  assert.equal(changed.date, "2026-01-01T03:00:00Z");
  assert.ok(changed.outputs.swe.kind === "scalar" && changed.outputs.swe.values[2] === 10);
  model.close();
});

void test("snow precipitation rates integrate over the actual timestep without mutating shared forcing", async () => {
  const config = definition(50);
  const model = new Snow17(await WebAssembly.instantiate(compiled), config);
  const signal = new AbortController().signal;
  const input = forcing(config, [-10, 10, 0, 1013.25, 1]);
  input.precipitation.units = "mm/day";
  const result = await model.advance(input, { date: "2026-01-01T00:00:00Z", hours: 3 }, signal);
  assert.ok(result.outputs.swe.kind === "scalar" && result.outputs.swe.values[2] === 1.25);
  assert.ok(result.outputs.snowfall.kind === "scalar" && result.outputs.snowfall.values[2] === 1.25);
  assert.equal(input.precipitation.values[2], 10);
  model.reset();
  const daily = await model.advance(input, { date: "2026-01-01T00:00:00Z", hours: 24 }, signal);
  assert.ok(daily.outputs.swe.kind === "scalar" && daily.outputs.swe.values[2] === 10);
  input.precipitation.units = "mm/hour";
  model.reset();
  await assert.rejects(model.advance(input, { date: "2026-01-01T00:00:00Z", hours: 3 }, signal), /mm per step or mm\/day/u);
  model.close();
});

void test("scenario reset cancels active and queued steps and preserves input ownership", async () => {
  const config = definition(50);
  config.model = "fixture";
  const gate = Promise.withResolvers<void>();
  let resets = 0;
  let advances = 0;
  let closes = 0;
  let inputCloses = 0;
  const fields: ScientificFieldService = {
    close: () => { inputCloses++; return Promise.resolve(); },
    open: () => Promise.reject(new Error("unused")),
    probe: () => Promise.resolve({ value: null }),
    read: async (_id, request, signal) => {
      assert.deepEqual(request.bounds, config.grid.bounds);
      assert.equal(request.width, 2);
      await gate.promise;
      signal?.throwIfAborted();
      return forcing(config, [-10, 10, 0, 1013.25, 1]).temperature;
    },
  };
  const manager = new ScenarioManager(fields, { fixture: () => Promise.resolve({
    metadata,
    advance: (_inputs, step) => { advances++; return Promise.resolve({ date: new Date(scenarioInterval(step).end)
      .toISOString().replace(".000Z", "Z"), outputs: {} }); },
    close: () => { closes++; }, reset: () => { resets++; },
  }) });
  const { scenarioId } = await manager.open(config);
  const step = { date: "2026-01-01T00:00:00Z", hours: 24 };
  const pending = manager.advance(scenarioId, step);
  await Promise.resolve();
  const queued = manager.advance(scenarioId, step);
  const reset = manager.reset(scenarioId);
  const rejected = [assert.rejects(pending), assert.rejects(queued, /reset before/u)];
  gate.resolve();
  await Promise.all(rejected);
  await reset;
  assert.equal(resets, 1);
  assert.equal(advances, 0);
  await manager.advance(scenarioId, step);
  assert.equal(advances, 1);
  await assert.rejects(manager.advance(scenarioId, { ...step, date: "2026-02-30T00:00:00Z" }), /exact UTC/u);
  await manager.close(scenarioId);
  assert.equal(closes, 1);
  assert.equal(inputCloses, 0);
  assert.throws(() => manager.advance(scenarioId, step), /Unknown scenario/u);
  await assert.rejects(manager.open({ ...config, grid: { ...config.grid, width: 1000, height: 1000 } }), /262,144/u);
  await assert.rejects(manager.open({ ...config, model: "toString" }), /Unknown scenario model/u);
});

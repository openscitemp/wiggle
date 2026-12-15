import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { beforeAll, test } from "vitest";
import type { FieldMetadata, ScalarTile } from "../src/fields/protocols.ts";
import { PddSnow } from "../src/scenarios/pdd.ts";
import type { ScenarioDefinition } from "../src/scenarios/protocols.ts";
import reference from "./pdd-reference.json" with { type: "json" };

let compiled: WebAssembly.Module;
beforeAll(async () => {
  compiled = await WebAssembly.compile(await readFile(new URL("../.generated/pdd/pdd.wasm", import.meta.url)));
});
const variables = ["swe", "snowfall", "snow_melt", "liquid_water", "pdd"];
const metadata: FieldMetadata = { defaultKind: "scalar", format: "derived", id: "fixture", name: "Synthetic forcing fixture",
  provenance: [], topology: { crs: "EPSG:4326", kind: "mesh" }, variables: [] };
function definition(): ScenarioDefinition {
  return { model: "pdd-snow", grid: { bounds: [-1, 49, 1, 51], width: 2, height: 2 },
    parameters: reference.cases[0].parameters,
    inputs: Object.fromEntries(["temperature", "precipitation", "elevation", "reference_elevation", "land_fraction"]
      .map(name => [name, { field: { fieldId: 1, metadata }, selection: {} }])) };
}
function forcing(config: ScenarioDefinition, temperature: number, precipitation: number, elevation = 500, referenceElevation = 500): Record<string, ScalarTile> {
  return Object.fromEntries([["temperature", "C", temperature], ["precipitation", "mm", precipitation],
    ["elevation", "m", elevation], ["reference_elevation", "m", referenceElevation], ["land_fraction", "1", 1]]
    .map(([name, units, value]) => [name, { ...config.grid, generation: 1, kind: "scalar",
      mask: new Uint8Array(config.grid.width * config.grid.height).fill(1), max: Number(value), min: Number(value),
      topology: metadata.topology, units: String(units), values: new Float32Array(config.grid.width * config.grid.height).fill(Number(value)) }]));
}
function value(outputs: Awaited<ReturnType<PddSnow["advance"]>>["outputs"], id: string, index = 0): number {
  const tile = outputs[id];
  assert.ok(tile.kind === "scalar");
  return tile.values[index];
}
const signal = new AbortController().signal;

void test("monthly PDD matches independent PyPDD routines for 120 calendar intervals and conserves water", async () => {
  for (const fixture of reference.cases) {
    const config = { ...definition(), parameters: fixture.parameters };
    const model = new PddSnow(new WebAssembly.Instance(compiled), config);
    let previous = 0;
    for (let month = 1; month <= 12; month++) {
      const date = `${fixture.year}-${String(month).padStart(2, "0")}-01T00:00:00Z`;
      const result = await model.advance(forcing(config, fixture.temperature[month - 1], fixture.precipitation[month - 1],
        fixture.elevation, fixture.reference_elevation), { date, months: 1 }, signal);
      for (const [column, id] of variables.entries()) {
        const actual = value(result.outputs, id);
        const expected = fixture.expected[month - 1][column];
        assert.ok(Math.abs(actual - expected) <= Math.max(0.00002, Math.abs(expected) * 1e-6),
          `${fixture.name}, month ${month}, ${id}: ${actual} vs PyPDD ${expected}`);
      }
      const swe = value(result.outputs, "swe");
      assert.ok(Math.abs(previous + fixture.precipitation[month - 1] - swe - value(result.outputs, "liquid_water")) < 0.0002);
      assert.ok(swe >= 0 && value(result.outputs, "snow_melt") <= previous + value(result.outputs, "snowfall") + 0.0002);
      previous = swe;
    }
    model.close();
  }
});

void test("reference seasons follow forcing in both hemispheres, latitude and elevation without invented phase shifts", () => {
  const results = (name: string) => reference.cases.find(fixture => fixture.name === name)!.expected;
  const north = results("northern_midlatitude");
  const south = results("southern_midlatitude");
  assert.ok(north[1][0] > 0 && north[6][0] === 0);
  assert.ok(south[1][0] === 0 && south[7][0] > 0);
  assert.ok(results("equatorial").every(row => row[0] === 0));
  assert.ok(results("high_latitude")[3][0] > north[3][0]);
  assert.ok(results("mountain")[5][0] > north[5][0]);
  assert.ok(results("below_reference")[1][0] < north[1][0]);
});

void test("monthly PDD integrates rates using real calendar days, including leap February", async () => {
  const config = { ...definition(), parameters: { ...definition().parameters, temperature_stddev: 0 } };
  for (const [year, expected] of [[2024, 58], [2026, 56]]) {
    const model = new PddSnow(new WebAssembly.Instance(compiled), config);
    const input = forcing(config, -10, 2);
    input.precipitation.units = "mm/day";
    const result = await model.advance(input, { date: `${year}-02-01T00:00:00Z`, months: 1 }, signal);
    assert.equal(value(result.outputs, "swe"), expected);
    assert.equal(input.precipitation.values[0], 2);
    assert.equal(result.date, `${year}-03-01T00:00:00Z`);
    model.close();
  }
});

void test("surface geopotential uses explicit gravity conversion, never a units override", async () => {
  const config = definition();
  const outputs: number[] = [];
  for (const units of ["m", "m2 s-2", "m+2 s-2"]) {
    const model = new PddSnow(new WebAssembly.Instance(compiled), config);
    const input = forcing(config, -1, 80, 1500, units === "m" ? 500 : 500 * 9.80665);
    input.reference_elevation.units = units;
    const result = await model.advance(input, { date: "2026-01-01T00:00:00Z", months: 1 }, signal);
    outputs.push(value(result.outputs, "swe"));
    model.close();
  }
  assert.ok(outputs.every(amount => Math.abs(amount - outputs[0]) < 0.0001));
});

void test("PDD masks, reset, invalid inputs and cancelled steps preserve the committed state", async () => {
  const config = { ...definition(), parameters: { ...definition().parameters, temperature_stddev: 0 } };
  const model = new PddSnow(new WebAssembly.Instance(compiled), config);
  const input = forcing(config, -10, 50, -100, -100);
  input.land_fraction.values[0] = 0;
  input.temperature.mask[1] = 0;
  input.land_fraction.values[2] = 0.25;
  const step = { date: "2026-01-01T00:00:00Z", months: 1 as const };
  const abort = new AbortController();
  const cancelled = model.advance(input, step, abort.signal);
  abort.abort(new Error("cancel PDD"));
  await assert.rejects(cancelled, /cancel PDD/u);
  const result = await model.advance(input, step, signal);
  assert.ok(result.outputs.swe.kind === "scalar");
  assert.deepEqual([...result.outputs.swe.mask], [0, 0, 1, 1]);
  assert.ok(Number.isNaN(value(result.outputs, "swe", 0)));
  assert.equal(value(result.outputs, "swe", 2), 50);
  input.temperature.mask[1] = 1;
  const next = await model.advance(input, { date: "2026-02-01T00:00:00Z", months: 1 }, signal);
  assert.ok(next.outputs.swe.kind === "scalar" && next.outputs.swe.mask[1] === 0);
  await assert.rejects(model.advance(input, step, signal), /consecutive/u);
  model.reset();
  input.precipitation.units = "mm/hour";
  await assert.rejects(model.advance(input, step, signal), /mm per month or mm\/day/u);
  input.precipitation.units = "mm";
  input.land_fraction.values[2] = -1;
  await assert.rejects(model.advance(input, step, signal), /physical domain/u);
  input.land_fraction.values[2] = 0.25;
  const reset = await model.advance(input, step, signal);
  assert.equal(value(reset.outputs, "swe", 1), 50);
  await assert.rejects(model.advance(input, { date: "2026-02-01T00:00:00Z", hours: 24 }, signal), /calendar-month/u);
  model.close();
  assert.throws(() => new PddSnow(new WebAssembly.Instance(compiled), { ...config,
    parameters: { ...config.parameters, rain_temperature: -1 } }), /ordered snow\/rain thresholds/u);
});

void test("largest allowed PDD grid fits fixed memory and reuses allocations after cancellation", async () => {
  const config: ScenarioDefinition = { ...definition(), grid: { bounds: [-180, -90, 180, 90], width: 512, height: 512 },
    parameters: { ...definition().parameters, temperature_stddev: 0 } };
  const instance = new WebAssembly.Instance(compiled);
  const memory = instance.exports.memory as WebAssembly.Memory;
  const model = new PddSnow(instance, config);
  const input = forcing(config, -10, 10);
  const step = { date: "2026-01-01T00:00:00Z", months: 1 as const };
  const abort = new AbortController();
  const pending = model.advance(input, step, abort.signal);
  abort.abort();
  await assert.rejects(pending);
  const result = await model.advance(input, step, signal);
  assert.equal(value(result.outputs, "swe", 262143), 10);
  assert.equal(memory.buffer.byteLength, 32 * 1024 * 1024);
  assert.throws(() => memory.grow(1));
  model.close();
});

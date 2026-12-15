import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { beforeAll, test } from "vitest";
import type { FieldMetadata, ScalarTile, ScientificFieldService } from "../src/fields/protocols.ts";
import { scenarioInterval } from "../src/scenarios/calendar.ts";
import type { ScenarioDefinition, ScenarioForcing, ScenarioStep } from "../src/scenarios/protocols.ts";
import { ScenarioManager } from "../src/scenarios/service.ts";
import { Snow17 } from "../src/scenarios/snow17.ts";
import reference from "./snow17-reference.json" with { type: "json" };

let compiled: WebAssembly.Module;
beforeAll(async () => {
  compiled = await WebAssembly.compile(await readFile(new URL("../.generated/snow17/snow17.wasm", import.meta.url)));
});

const metadata: FieldMetadata = { defaultKind: "scalar", format: "netcdf", id: "forcing", name: "Synthetic forcing",
  provenance: [], topology: { crs: "EPSG:4326", kind: "mesh" }, variables: [] };
const grid = { bounds: [-0.5, 49.5, 1.5, 51.5] as [number, number, number, number], height: 2, width: 2 };
const start = "2026-01-31T00:00:00Z";
const middle = "2026-02-01T00:00:00Z";
const end = "2026-02-02T00:00:00Z";

function series(variableId: string): ScenarioForcing {
  return { calendar: "gregorian", kind: "dated", frames: [
    { start, end: middle, source: { kind: "url", url: "https://science.example/first.nc" }, selection: { variableId } },
    { start: middle, end, source: { kind: "url", url: "https://science.example/second.nc" }, selection: { variableId } },
  ] };
}

function definition(): ScenarioDefinition {
  const names = ["scf", "mfmax", "mfmin", "uadj", "si", "nmf", "tipm", "mbase", "pxtemp", "plwhc", "daygm",
    ...Array.from({ length: 11 }, (_, index) => `adc${index + 1}`)];
  return { model: "snow17", grid, parameters: Object.fromEntries(names.map((name, index) => [name, reference.parameters[index]])),
    inputs: { temperature: { forcing: series("temperature") }, precipitation: { forcing: series("precipitation") },
      ...Object.fromEntries(["elevation", "pressure", "land_mask"].map(variableId => [variableId,
        { field: { fieldId: 1, metadata }, selection: { variableId }, resampling: "nearest" as const }])) } };
}

function fields() {
  let next = 100;
  let peak = 0;
  const active = new Map<number, string>();
  const closed: number[] = [];
  const opened: string[] = [];
  const service: ScientificFieldService = {
    open: source => {
      assert.equal(source.kind, "url");
      if (source.kind !== "url") throw new Error("Expected URL");
      const fieldId = next++;
      active.set(fieldId, source.url);
      opened.push(source.url);
      peak = Math.max(peak, active.size);
      return Promise.resolve({ fieldId, metadata: { ...metadata, provenance: [{ id: source.url, label: source.url, url: source.url }] } });
    },
    close: id => { closed.push(id); active.delete(id); return Promise.resolve(); },
    probe: () => Promise.resolve({ value: null }),
    read: (id, request, signal) => {
      signal?.throwIfAborted();
      assert.deepEqual(request.bounds, grid.bounds);
      const values: Record<string, [number, string]> = { temperature: [-10, "C"],
        precipitation: [active.get(id)?.endsWith("second.nc") ? 20 : 10, "mm/day"],
        elevation: [0, "m"], pressure: [1013.25, "hPa"], land_mask: [1, "1"] };
      const [value, units] = values[request.variableId ?? "temperature"];
      const batch: ScalarTile = { ...grid, kind: "scalar", generation: 1, units, min: value, max: value,
        mask: new Uint8Array(4).fill(1), values: new Float32Array(4).fill(value), topology: metadata.topology };
      return Promise.resolve(batch);
    },
  };
  return { service, active, closed, opened, peak: () => peak };
}

function manager(service: ScientificFieldService) {
  return new ScenarioManager(service, { snow17: config => Promise.resolve(new Snow17(new WebAssembly.Instance(compiled), config)) });
}

void test("forcing switches source files without losing snow state, and releases only owned handles", async () => {
  const source = fields();
  const scenarios = manager(source.service);
  const { scenarioId } = await scenarios.open(definition());
  const first = await scenarios.advance(scenarioId, { date: start, hours: 24 });
  const second = await scenarios.advance(scenarioId, { date: middle, hours: 24 });
  assert.ok(first.outputs.swe.kind === "scalar" && second.outputs.swe.kind === "scalar");
  assert.equal(first.outputs.swe.values[0], 10);
  assert.equal(second.outputs.swe.values[0], 30);
  assert.equal(second.date, end);
  assert.deepEqual(second.forcing?.temperature, { calendar: "gregorian", kind: "dated", start: middle, end,
    provenance: [{ id: "https://science.example/second.nc", label: "https://science.example/second.nc", url: "https://science.example/second.nc" }],
    selection: { variableId: "temperature" } });
  assert.equal(source.opened.length, 2);
  assert.equal(source.peak(), 1);
  assert.deepEqual(source.closed, [100]);
  await scenarios.reset(scenarioId);
  assert.equal(source.active.size, 0);
  const reset = await scenarios.advance(scenarioId, { date: start, hours: 24 });
  assert.ok(reset.outputs.swe.kind === "scalar" && reset.outputs.swe.values[0] === 10);
  await scenarios.close(scenarioId);
  assert.deepEqual(source.closed, [100, 101, 102]);
  assert.equal(source.active.size, 0);
});

void test("a forcing interval mismatch fails before opening files or advancing the model", async () => {
  const source = fields();
  const scenarios = manager(source.service);
  const { scenarioId } = await scenarios.open(definition());
  await assert.rejects(scenarios.advance(scenarioId, { date: start, hours: 3 }), /complete scenario interval/u);
  await assert.rejects(scenarios.advance(scenarioId, { date: start, hours: 24,
    selections: { temperature: { indices: { time: 5 } } } }), /owns its frame selection/u);
  assert.equal(source.opened.length, 0);
  const result = await scenarios.advance(scenarioId, { date: start, hours: 24 });
  assert.ok(result.outputs.swe.kind === "scalar" && result.outputs.swe.values[0] === 10);
  await scenarios.close(scenarioId);
});

void test("managed coordinates reject nonfinite values and overlapping index selections before opening sources", async () => {
  for (const value of [NaN, Infinity, 1]) {
    const source = fields();
    const config = definition();
    const forcing = series("temperature");
    assert.ok(forcing.kind === "dated");
    forcing.frames = forcing.frames.map(frame => ({ ...frame, coordinates: { month: value },
      selection: { ...frame.selection, ...(value === 1 ? { indices: { month: 0 } } : {}) } }));
    config.inputs = { ...config.inputs, temperature: { forcing } };
    await assert.rejects(manager(source.service).open(config), /Forcing coordinates must be finite/u);
    assert.equal(source.opened.length, 0);
  }
});

void test("reusing a grid request cannot override managed variable and time selections", async () => {
  const source = fields();
  const original = source.service.read.bind(source.service);
  const reads: { variableId?: string; indices?: Readonly<Record<string, number>> }[] = [];
  source.service.read = async (...args) => {
    if (args[0] >= 100) reads.push({ variableId: args[1].variableId, indices: args[1].indices });
    return original(...args);
  };
  const config = definition();
  const sharedRequest = { ...grid, variableId: "pressure", indices: { time: 0.5 } };
  config.grid = sharedRequest;
  const scenarios = manager(source.service);
  const { scenarioId } = await scenarios.open(config);
  const result = await scenarios.advance(scenarioId, { date: start, hours: 24 });
  assert.deepEqual(reads, [{ variableId: "temperature", indices: undefined }, { variableId: "precipitation", indices: undefined }]);
  assert.deepEqual(result.forcing?.temperature.selection, { variableId: "temperature" });
  assert.ok(result.outputs.swe.kind === "scalar" && result.outputs.swe.values[0] === 10);
  await scenarios.close(scenarioId);
});

void test("mutating committed forcing metadata cannot change a later read", async () => {
  const source = fields();
  const original = source.service.read.bind(source.service);
  const positions: (number | undefined)[] = [];
  source.service.read = async (...args) => {
    if (args[1].variableId === "temperature") positions.push(args[1].indices?.time);
    return original(...args);
  };
  const config = definition();
  const forcing = series("temperature");
  forcing.frames[0].selection.indices = { time: 0 };
  config.inputs = { ...config.inputs, temperature: { forcing } };
  const scenarios = manager(source.service);
  const { scenarioId } = await scenarios.open(config);
  const first = await scenarios.advance(scenarioId, { date: start, hours: 24 });
  const indices = first.forcing?.temperature.selection.indices;
  assert.ok(indices);
  (indices as Record<string, number>).time = 1;
  await scenarios.reset(scenarioId);
  await scenarios.advance(scenarioId, { date: start, hours: 24 });
  assert.deepEqual(positions, [0, 0]);
  await scenarios.close(scenarioId);
});

void test("cancelling a delayed forcing open closes its late handle and leaves the clock unchanged", async () => {
  const source = fields();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const original = source.service.open.bind(source.service);
  source.service.open = async (...args) => { entered.resolve(); await gate.promise; return original(...args); };
  const scenarios = manager(source.service);
  const { scenarioId } = await scenarios.open(definition());
  const abort = new AbortController();
  const pending = scenarios.advance(scenarioId, { date: start, hours: 24 }, abort.signal);
  await entered.promise;
  abort.abort(new Error("cancelled forcing"));
  const rejection = assert.rejects(pending, /cancelled forcing/u);
  gate.resolve();
  await rejection;
  assert.deepEqual(source.closed, [100]);
  assert.equal(source.active.size, 0);
  const result = await scenarios.advance(scenarioId, { date: start, hours: 24 });
  assert.ok(result.outputs.swe.kind === "scalar" && result.outputs.swe.values[0] === 10);
  await scenarios.close(scenarioId);
});

void test("calendar months preserve leap years and reject partial or ambiguous intervals", () => {
  for (const [year, days] of [[1900, 28], [2000, 29], [2024, 29], [2026, 28]]) {
    const interval = scenarioInterval({ date: `${year}-02-01T00:00:00Z`, months: 1 });
    assert.equal((interval.end - interval.start) / 86_400_000, days);
    assert.equal(new Date(interval.end).toISOString(), `${year}-03-01T00:00:00.000Z`);
  }
  assert.throws(() => scenarioInterval({ date: "2026-01-31T00:00:00Z", months: 1 }), /first day/u);
  assert.throws(() => scenarioInterval({ date: "2026-02-30T00:00:00Z", hours: 24 }), /exact UTC/u);
  assert.throws(() => scenarioInterval({ date: start, hours: 24, months: 1 } as unknown as ScenarioStep), /1 to 24/u);
});

void test("failed forcing reads and malformed grids release their source without advancing snow state", async () => {
  for (const failure of ["transport", "grid"]) {
    const source = fields();
    const original = source.service.read.bind(source.service);
    let fail = true;
    source.service.read = async (...args) => {
      const batch = await original(...args);
      if (fail && args[1].variableId === "temperature") {
        fail = false;
        if (failure === "transport") throw new Error("Source unavailable");
        assert.ok(batch.kind === "scalar");
        return { ...batch, width: 3 };
      }
      return batch;
    };
    const scenarios = manager(source.service);
    const { scenarioId } = await scenarios.open(definition());
    await assert.rejects(scenarios.advance(scenarioId, { date: start, hours: 24 }), /Source unavailable|match the scenario grid/u);
    assert.deepEqual(source.closed, [100]);
    assert.equal(source.active.size, 0);
    const result = await scenarios.advance(scenarioId, { date: start, hours: 24 });
    assert.ok(result.outputs.swe.kind === "scalar" && result.outputs.swe.values[0] === 10);
    await scenarios.close(scenarioId);
  }
});

void test("reset cancels an owned-source read and queued advance before releasing all provider state", async () => {
  const source = fields();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const original = source.service.read.bind(source.service);
  source.service.read = async (...args) => {
    if (args[0] >= 100) { entered.resolve(); await gate.promise; }
    return original(...args);
  };
  const scenarios = manager(source.service);
  const { scenarioId } = await scenarios.open(definition());
  const pending = scenarios.advance(scenarioId, { date: start, hours: 24 });
  await entered.promise;
  const queued = scenarios.advance(scenarioId, { date: start, hours: 24 });
  const reset = scenarios.reset(scenarioId);
  const rejected = [assert.rejects(pending), assert.rejects(queued, /reset before/u)];
  gate.resolve();
  await Promise.all(rejected);
  await reset;
  assert.deepEqual(source.closed, [100]);
  assert.equal(source.active.size, 0);
  const result = await scenarios.advance(scenarioId, { date: start, hours: 24 });
  assert.ok(result.outputs.swe.kind === "scalar" && result.outputs.swe.values[0] === 10);
  await scenarios.close(scenarioId);
});

void test("a forcing manifest cannot override an unsupported calendar declared by its dataset", async () => {
  const source = fields();
  const original = source.service.open.bind(source.service);
  source.service.open = async (...args) => {
    const field = await original(...args);
    return { ...field, metadata: { ...field.metadata, variables: [{ id: "temperature", name: "Temperature", kind: "scalar", units: "C",
      axes: [{ calendar: "360_day", name: "time", role: "time", length: 1 }] }] } };
  };
  const scenarios = manager(source.service);
  const { scenarioId } = await scenarios.open(definition());
  await assert.rejects(scenarios.advance(scenarioId, { date: start, hours: 24 }), /unsupported source calendar/u);
  assert.deepEqual(source.closed, [100]);
  assert.equal(source.active.size, 0);
  await scenarios.close(scenarioId);
});

void test("borrowed forcing fields also reject unsupported declared calendars without being closed", async () => {
  const source = fields();
  const config = definition();
  config.inputs = { ...config.inputs, temperature: { field: { fieldId: 1, metadata: { ...metadata,
    variables: [{ id: "temperature", name: "Temperature", kind: "scalar", units: "C",
      axes: [{ calendar: "360_day", name: "time", role: "time", length: 1 }] }] } }, selection: { variableId: "temperature" } } };
  const scenarios = manager(source.service);
  const { scenarioId } = await scenarios.open(config);
  await assert.rejects(scenarios.advance(scenarioId, { date: start, hours: 24 }), /unsupported source calendar/u);
  assert.equal(source.opened.length, 0);
  await scenarios.close(scenarioId);
  assert.deepEqual(source.closed, []);
});

void test("climatology keeps its reference period across simulation years and cannot masquerade as hourly weather", async () => {
  const source = fields();
  const config = definition();
  config.model = "monthly-fixture";
  const climate: ScenarioForcing = { calendar: "gregorian", kind: "climatology", period: [2001, 2025],
    frames: Array.from({ length: 12 }, (_, index) => ({ month: index + 1, selection: { variableId: "temperature" },
      source: { kind: "url", url: `https://science.example/month-${index + 1}.nc` } })) };
  config.inputs = { temperature: { forcing: climate } };
  let state = 0;
  const scenarios = new ScenarioManager(source.service, { "monthly-fixture": () => Promise.resolve({ metadata,
    advance: (_inputs, step) => { state++; return Promise.resolve({ date: new Date(scenarioInterval(step).end)
      .toISOString().replace(".000Z", "Z"), outputs: {} }); }, reset: () => { state = 0; }, close: () => undefined }) });
  const { scenarioId } = await scenarios.open(config);
  await assert.rejects(scenarios.advance(scenarioId, { date: "2026-12-01T00:00:00Z", hours: 24 }), /complete scenario interval/u);
  const december = await scenarios.advance(scenarioId, { date: "2026-12-01T00:00:00Z", months: 1 });
  const january = await scenarios.advance(scenarioId, { date: "2027-01-01T00:00:00Z", months: 1 });
  assert.equal(state, 2);
  assert.equal(december.date, "2027-01-01T00:00:00Z");
  assert.equal(january.date, "2027-02-01T00:00:00Z");
  assert.deepEqual(january.forcing?.temperature.period, [2001, 2025]);
  assert.equal(january.forcing?.temperature.kind, "climatology");
  assert.deepEqual(source.opened, ["https://science.example/month-12.nc", "https://science.example/month-1.nc"]);
  assert.equal(source.peak(), 1);
  await scenarios.close(scenarioId);
  assert.equal(source.active.size, 0);
  const snow = new Snow17(new WebAssembly.Instance(compiled), definition());
  await assert.rejects(snow.advance({}, { date: middle, months: 1 }, new AbortController().signal), /not calendar-month/u);
  snow.close();
});

void test("forcing manifests reject unsupported calendars, overlapping dates, duplicate months and annual slices", async () => {
  const source = fields();
  const scenarios = manager(source.service);
  const invalid: unknown[] = [
    { ...series("temperature"), calendar: "360_day" },
    ...["blob:unowned-data", "https://user:password@science.example/data.nc"].map(url => ({ calendar: "gregorian", kind: "dated", frames: [
      { start, end, source: { kind: "url", url }, selection: {} },
    ] })),
    { calendar: "gregorian", kind: "dated", frames: Array.from({ length: 513 }, () => ({ start, end,
      source: { kind: "url", url: "https://science.example/data.nc" }, selection: {} })) },
    { calendar: "gregorian", kind: "dated", frames: [
      { start, end, source: { kind: "url", url: "https://science.example/first.nc" }, selection: {} },
      { start: middle, end, source: { kind: "url", url: "https://science.example/second.nc" }, selection: {} },
    ] },
    ...[1, 13].map(month => ({ calendar: "gregorian", kind: "climatology", period: [2001, 2025], frames: Array.from({ length: 12 },
      (_, index) => ({ month: index === 11 ? month : index + 1,
        source: { kind: "url", url: "https://science.example/climate.nc" }, selection: {} })) })),
  ];
  for (const forcing of invalid) {
    const config = definition();
    config.inputs = { ...config.inputs, temperature: { forcing: forcing as ScenarioForcing } };
    await assert.rejects(scenarios.open(config));
  }
  assert.equal(source.opened.length, 0);
});

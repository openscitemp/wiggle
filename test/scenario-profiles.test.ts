import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import init from "@fieldglass/wasm/full";
import { writeArrayBuffer } from "geotiff";
import { afterEach, beforeAll, test, vi } from "vitest";
import { TerrainGrid } from "../src/domain/geo.ts";
import { ImageServiceDataset } from "../src/fields/image-service.ts";
import { ScientificFieldManager } from "../src/fields/open.ts";
import { TerrainFieldDataset } from "../src/fields/terrain.ts";
import { PddSnow } from "../src/scenarios/pdd.ts";
import { openScenarioProfile, scenarioProfiles, type ScenarioProfile } from "../src/scenarios/profiles.ts";
import { ScenarioManager } from "../src/scenarios/service.ts";
import { pddForcingFixture } from "./scientific-fixtures.ts";

let wasm: WebAssembly.Module;
beforeAll(async () => {
  await init({ module_or_path: await readFile(new URL("../node_modules/@fieldglass/wasm/full/fieldglass_wasm_bg.wasm", import.meta.url)) });
  wasm = await WebAssembly.compile(await readFile(new URL("../.generated/pdd/pdd.wasm", import.meta.url)));
});
afterEach(() => vi.unstubAllGlobals());

function setup(coordinates = [13, 7, 1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12], reopenedCoordinates = coordinates) {
  const months: number[] = [];
  let opens = 0;
  vi.stubGlobal("fetch", (value: URL | string) => {
    const url = new URL(String(value));
    if (url.pathname.endsWith("multidimensionalInfo")) {
      const months = opens++ === 0 ? coordinates : reopenedCoordinates;
      return Promise.resolve(Response.json({ multidimensionalInfo: {
        variables: [{ name: "T2M", unit: "C" }, { name: "PRECTOTCORR_SUM", unit: "mm" }].map(variable => ({ ...variable,
          attributes: { _FillValue: -999 }, dimensions: [{ name: "month", values: months }] })),
      } }));
    }
    const rule = JSON.parse(url.searchParams.get("mosaicRule")!) as { multidimensionalDefinition: { values: number[]; variableName: string }[] };
    const month = rule.multidimensionalDefinition[0].values[0];
    months.push(month);
    const amount = rule.multidimensionalDefinition[0].variableName === "T2M" ? -10 : 10;
    return Promise.resolve(new Response(writeArrayBuffer(new Float32Array(4).fill(amount), { width: 2, height: 2,
      GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326, ModelPixelScale: [1, 1, 0], ModelTiepoint: [0, 0, 0, -0.5, 51.5, 0] })));
  });
  const terrain = Object.assign(new TerrainGrid({ width: 4, height: 2, horizontalCrs: "EPSG:4326", verticalDatum: "EGM2008", units: "m" },
    new Float32Array(8)), { overview: { name: "Synthetic terrain", arcSeconds: 324000, citationUrl: "https://example.test/terrain" } });
  const fields = new ScientificFieldManager({ "terrain-overview": () => Promise.resolve(new TerrainFieldDataset(terrain)),
    "power-climatology": () => ImageServiceDataset.open("https://example.test/climate/ImageServer") });
  const scenarios = new ScenarioManager(fields, { "pdd-snow": definition => Promise.resolve(new PddSnow(new WebAssembly.Instance(wasm), definition)) });
  const profile: ScenarioProfile = structuredClone(scenarioProfiles[0]);
  profile.grid = { bounds: [-0.5, 49.5, 1.5, 51.5], width: 2, height: 2 };
  profile.sources = { ...profile.sources, constants: { kind: "file", name: "constants.nc", bytes: Uint8Array.from(pddForcingFixture()).buffer } };
  profile.bindings = { ...profile.bindings,
    land_fraction: { ...profile.bindings.land_fraction, variable: "land_fraction" },
    reference_elevation: { ...profile.bindings.reference_elevation, variable: "reference_elevation", units: ["m"] } };
  const parameters = { ...Object.fromEntries(profile.parameters.map(value => [value.id, value.value])), temperature_stddev: 0, lapse_rate: 0 };
  return { fields, scenarios, profile, parameters, months };
}

void test("profile binds explicit month coordinates to managed providers and releases every owned field", async () => {
  const { fields, scenarios, profile, parameters, months } = setup();
  const session = await openScenarioProfile(profile, parameters, fields, scenarios, new AbortController().signal);
  try {
    for (const month of [1, 2]) {
      const frame = await scenarios.advance(session.scenarioId, { date: `2026-0${month}-01T00:00:00Z`, months: 1 });
      assert.ok(frame.outputs.swe.kind === "scalar");
      assert.equal(frame.outputs.swe.values[0], month * 10);
      assert.equal(frame.outputs.swe.mask.filter(value => value === 1).length, 3);
      assert.deepEqual(frame.forcing?.temperature.period, [2001, 2025]);
      assert.equal(frame.forcing?.temperature.selection.indices?.month, month === 1 ? 2 : 3);
    }
    assert.deepEqual(months, [1, 1, 2, 2]);
  } finally { await session.close(); await session.close(); }
  assert.throws(() => scenarios.advance(session.scenarioId, { date: "2026-03-01T00:00:00Z", months: 1 }), /Unknown scenario/u);
  const reopened = await Promise.all(Array.from({ length: 3 }, () => fields.open({ kind: "provider", id: "terrain-overview" })));
  assert.equal(reopened.length, 3);
  fields.closeAll();
});

void test("profile failure releases static handles and rejects missing or duplicated calendar months", async () => {
  const { fields, scenarios, profile, parameters } = setup([1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13]);
  await assert.rejects(openScenarioProfile(profile, parameters, fields, scenarios, new AbortController().signal), /twelve calendar months/u);
  const reopened = await Promise.all(Array.from({ length: 3 }, () => fields.open({ kind: "provider", id: "terrain-overview" })));
  assert.equal(reopened.length, 3);
  fields.closeAll();
});

void test("a profile resolves the requested month against each reopened source's coordinates", async () => {
  const { fields, scenarios, profile, parameters, months } = setup(
    Array.from({ length: 13 }, (_, index) => index + 1), [13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  const session = await openScenarioProfile(profile, parameters, fields, scenarios, new AbortController().signal);
  try {
    const result = await scenarios.advance(session.scenarioId, { date: "2026-01-01T00:00:00Z", months: 1 });
    assert.deepEqual(months, [1, 1]);
    assert.equal(result.forcing?.temperature.selection.indices?.month, 12);
  } finally { await session.close(); fields.closeAll(); }
});

void test("a reopened source cannot remove or duplicate the requested month's coordinate", async () => {
  for (const liveMonths of [[13, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], [1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]]) {
    const { fields, scenarios, profile, parameters, months } = setup(Array.from({ length: 13 }, (_, index) => index + 1), liveMonths);
    const session = await openScenarioProfile(profile, parameters, fields, scenarios, new AbortController().signal);
    try {
      await assert.rejects(scenarios.advance(session.scenarioId, { date: "2026-01-01T00:00:00Z", months: 1 }), /one declared month coordinate/u);
      assert.deepEqual(months, []);
    } finally { await session.close(); fields.closeAll(); }
  }
});

void test("cancelling profile initialization releases its already-open static inputs", async () => {
  const { fields, scenarios, profile, parameters } = setup();
  const fetcher = globalThis.fetch;
  const requested = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
    if (String(input).includes("multidimensionalInfo")) { requested.resolve(); await gate.promise; }
    return fetcher(input, init);
  });
  const abort = new AbortController();
  const pending = openScenarioProfile(profile, parameters, fields, scenarios, abort.signal);
  await requested.promise;
  abort.abort(new Error("cancel profile"));
  gate.resolve();
  await assert.rejects(pending, /cancel profile/u);
  const reopened = await Promise.all(Array.from({ length: 3 }, () => fields.open({ kind: "provider", id: "terrain-overview" })));
  assert.equal(reopened.length, 3);
  fields.closeAll();
});

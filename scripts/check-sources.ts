import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import initFieldglass from "@fieldglass/wasm/full";
import { parseManifest } from "../src/data/manifest.ts";
import type { RasterSourceDefinition } from "../src/data/protocols.ts";
import { createRasterAdapter } from "../src/data/geotiff-adapter.ts";
import { createSourceClientFactory } from "../src/data/source-clients.ts";
import { openField } from "../src/fields/open.ts";
import { MAX_LOCAL_FILE_BYTES, type FieldProbe } from "../src/fields/protocols.ts";
import { WORLD } from "../src/domain/geo.ts";
import { openPowerClimatology } from "../src/fields/power-climatology.ts";
import { scenarioProfiles } from "../src/scenarios/profiles.ts";

const ORIGIN = "https://openscitemp.github.io";
const nativeFetch = fetch;
const manifest = parseManifest(JSON.parse(await readFile(
  new URL("../manifests/terrain.json", import.meta.url),
  "utf8",
)));

function assertCors(response: Response, label: string): void {
  const allowed = response.headers.get("access-control-allow-origin");
  assert.ok(allowed === "*" || allowed === ORIGIN, `${label} does not allow browser requests from ${ORIGIN}.`);
}

const corsFetch: typeof fetch = async (input, init) => {
  const headers = new Headers(init?.headers);
  headers.set("origin", ORIGIN);
  const response = await nativeFetch(input, { ...init, headers });
  assert.ok(response.ok, `${response.url} returned HTTP ${response.status}.`);
  assertCors(response, response.url);
  return response;
};

async function probe(source: RasterSourceDefinition): Promise<void> {
  const signal = AbortSignal.timeout(90_000);
  const client = createSourceClientFactory(corsFetch)(
    source.client,
    new URL("https://openscitemp.github.io/wiggle/manifests/terrain.json"),
  );
  const [longitude, latitude] = source.probe;
  const assets = await client.assetsFor({ bounds: [longitude, latitude, longitude, latitude] }, signal);
  const asset = assets[0];
  assert.ok(asset, `${source.name} did not publish an asset at its probe location.`);
  await Promise.all(assets.map(async asset => {
    const response = await corsFetch(asset.href, source.adapter.wholeFile === true
      ? { method: "HEAD", signal }
      : { headers: { range: "bytes=0-15" }, signal });
    if (source.adapter.wholeFile !== true) {
      assert.equal(response.status, 206, `${source.name} does not support GeoTIFF byte ranges.`);
      assert.match(response.headers.get("content-range") ?? "", /^bytes 0-15\//u);
    }
    await response.body?.cancel();
  }));
  const adapter = createRasterAdapter(source.adapter);
  try {
    if (source === manifest.overview) await adapter.loadGrid(asset, { bounds: WORLD,
      width: manifest.overview.width, height: manifest.overview.height }, signal);
    const values = await adapter.sampleGrid?.(
      asset, Float64Array.of(longitude), Float64Array.of(latitude), signal,
    );
    assert.ok(values, `${source.name} could not open its probe asset.`);
    assert.ok(Number.isFinite(values[0]), `${source.name} returned no elevation at its probe.`);
  } finally { adapter.close?.(); }
}

async function probeClimate(): Promise<void> {
  const signal = AbortSignal.timeout(90_000);
  const climate = await openPowerClimatology(signal);
  try {
    const temperatures: number[] = [];
    for (const month of [0, 6]) {
      const request = { variableId: "T2M", indices: { month } };
      const native = await climate.probe({ ...request, longitude: 0.5, latitude: 50.5 }, signal);
      const tile = await climate.read({ ...request, bounds: [0, 50, 1, 51], width: 1, height: 1, resampling: "nearest" }, 1, signal);
      assert.ok(tile.kind === "scalar" && tile.units === "C" && tile.mask[0] === 1 && native.value !== null);
      assert.ok(Math.abs(tile.values[0] - native.value) < 0.00001, "NASA native inspection and the requested cell center must agree.");
      temperatures.push(tile.values[0]);
    }
    assert.ok(temperatures[0] < temperatures[1], "Expected a warmer July than January at the northern control point.");
    const rain = await climate.read({ variableId: "PRECTOTCORR_SUM", indices: { month: 0 }, bounds: [0, 50, 1, 51], width: 1, height: 1 }, 1, signal);
    assert.ok(rain.kind === "scalar" && rain.units === "mm" && rain.mask[0] === 1 && rain.values[0] >= 0);
  } finally { climate.close(); }
}

async function probeGeophysicalConstants(): Promise<void> {
  const signal = AbortSignal.timeout(90_000);
  const source = scenarioProfiles[0].sources.constants;
  assert.ok(source.kind === "url");
  const constants = await openField(source, signal);
  try {
    for (const name of ["PHIS", "FRLAND"]) {
      const variable = constants.metadata.variables.find(variable => variable.name === name);
      assert.ok(variable);
      const native = await constants.probe?.({ longitude: 8, latitude: 46.5, variableId: variable.id }, signal);
      assert.ok(native?.value !== null && native?.value !== undefined && Number.isFinite(native.value));
      if (name === "FRLAND") assert.ok(variable.units === "1" && native.value >= 0 && native.value <= 1);
      else assert.ok(variable.units === "m+2 s-2" || variable.units === "m2 s-2");
    }
    const land = constants.metadata.variables.find(variable => variable.name === "FRLAND");
    const ice = constants.metadata.variables.find(variable => variable.name === "FRLANDIC");
    assert.ok(land && ice);
    for (const [longitude, latitude] of [[-40, 75], [0, -80]]) {
      const ground: FieldProbe | undefined = await constants.probe?.({ longitude, latitude, variableId: land.id }, signal);
      const glacier: FieldProbe | undefined = await constants.probe?.({ longitude, latitude, variableId: ice.id }, signal);
      assert.ok(ground?.value === 0 && glacier?.value === 1, "Permanent land ice must be excluded from the land-snow domain.");
    }
  } finally { constants.close(); }
}

async function probeScientificRaster(): Promise<void> {
  const url = "https://www.ncei.noaa.gov/data/oceans/woa/WOA18/DATA/nitrate/netcdf/all/1.00/woa18_all_n01_01.nc";
  const signal = AbortSignal.timeout(60_000);
  const response = await corsFetch(url, { method: "HEAD", signal });
  const size = Number(response.headers.get("content-length"));
  assert.ok(size > 80 * 1_024 * 1_024 && size <= MAX_LOCAL_FILE_BYTES, "Expected a scientific input near the 100 MB limit.");
  const dataset = await openField({ kind: "url", url }, signal);
  try {
    const variableId = dataset.metadata.variables.find(variable => variable.name === "n_an")?.id;
    assert.ok(variableId, "WOA18 nitrate variable is missing.");
    const native = await dataset.probe?.({ longitude: -64.5, latitude: 32.5, variableId }, signal);
    assert.ok(native?.value !== null && native?.value !== undefined && Math.abs(native.value - 0.4507778883) < 0.000001);
    const tile = await dataset.read({ bounds: [-65.5, 31.5, -63.5, 33.5], width: 3, height: 3, variableId }, 1, signal);
    assert.ok(tile.kind === "scalar" && tile.mask[4] === 1 && tile.values[4] === native.value,
      "Native source inspection and the co-registered display cell must agree.");
  } finally { dataset.close(); }
}

await initFieldglass({ module_or_path: await readFile(new URL("../node_modules/@fieldglass/wasm/full/fieldglass_wasm_bg.wasm", import.meta.url)) });
globalThis.fetch = corsFetch;
const results = await Promise.allSettled([
  ...[manifest.overview, ...manifest.sources].map(probe),
  probeScientificRaster(),
  probeClimate(),
  probeGeophysicalConstants(),
]);
globalThis.fetch = nativeFetch;
const failures = [];
for (const result of results) {
  if (result.status === "rejected") {
    const error: unknown = result.reason;
    failures.push(error);
  }
}
if (failures.length) throw new AggregateError(failures, "Live source checks failed.");
console.log(`Verified browser access and raster decoding for ${manifest.sources.length + 1} terrain sources, an 89 MB scientific NetCDF, NASA climate slices, and MERRA-2 geophysical fields.`);

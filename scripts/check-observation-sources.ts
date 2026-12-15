import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadObservationSource, parseObservationManifest, type ObservationData } from "../src/data/observations.ts";
import { record } from "../src/common/validation.ts";

const ORIGIN = "https://openscitemp.github.io";
const manifestUrl = new URL("https://openscitemp.github.io/wiggle/manifests/observations.json");
const manifest = parseObservationManifest(JSON.parse(await readFile(
  new URL("../manifests/observations.json", import.meta.url), "utf8",
)));

const corsFetch: typeof fetch = async (input, init) => {
  const headers = new Headers(init?.headers);
  headers.set("origin", ORIGIN);
  const response = await fetch(input, { ...init, headers });
  const allowed = response.headers.get("access-control-allow-origin");
  assert.ok(allowed === "*" || allowed === ORIGIN, `${response.url} does not allow browser requests from ${ORIGIN}.`);
  return response;
};

function readings(result: ObservationData): number {
  if (result.type === "numeric-table") return result.data.rows.length;
  if (result.type === "coops") return result.data.data.length;
  if (result.data.type === "FeatureCollection") {
    for (const feature of result.data.features) {
      const { mag, time } = feature.properties;
      assert.ok(mag === null || typeof mag === "number" && Number.isFinite(mag));
      assert.ok(typeof time === "number" || typeof time === "string" && Number.isFinite(Date.parse(time)));
    }
    return result.data.features.length;
  }
  const parameters = record(result.data.properties.parameter, "POWER parameters");
  const temperatures = Object.values(record(parameters.T2M, "POWER temperatures"));
  assert.ok(temperatures.every(value => typeof value === "number" && Number.isFinite(value)));
  return temperatures.length;
}

for (const source of manifest.sources) {
  const result = await loadObservationSource(source, manifestUrl, corsFetch, AbortSignal.timeout(30_000));
  const count = readings(result);
  assert.ok(count > 0, `${source.id} returned no example readings.`);
  console.log(`${source.id}: ${count} rows/features; CORS and decoding passed.`);
}
console.log(`Verified ${manifest.sources.length} public observation sources.`);

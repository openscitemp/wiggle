import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { terrainPyramid } from "./geotiff-pyramid-fixture.ts";
import { pddForcingFixture } from "./scientific-fixtures.ts";
import type * as DataApi from "../src/data/index.ts";

const entry = new URL("../dist/data/data.js", import.meta.url);
const api = await import(entry.href) as typeof DataApi;
const visited = new Set<string>();
async function checkImports(url: URL): Promise<void> {
  if (visited.has(url.href)) return;
  visited.add(url.href);
  const source = await readFile(url, "utf8");
  const mapFile = /\/\/# sourceMappingURL=(.+)/u.exec(source)?.[1];
  if (mapFile) {
    const map = JSON.parse(await readFile(new URL(mapFile, url), "utf8")) as { sources: string[] };
    assert.ok(map.sources.every(source => !/\/src\/(ui|views)\/|\/node_modules\/(?:react|react-dom|ol|cesium|@mui)\//u.test(source)),
      "the reusable data build must not bundle UI or renderer code");
  }
  for (const [, path] of source.matchAll(/\b(?:from|import)\s*["'](\.[^"']+)["']/gu)) await checkImports(new URL(path, url));
}
await checkImports(entry);
assert.equal(typeof document, "undefined");
assert.equal(typeof Worker, "undefined");
const data = api.createDataLoader();
try {
  const { fieldId } = await data.fields.open({ kind: "file", name: "terrain.tif", bytes: terrainPyramid() });
  const result = await data.fields.read(fieldId, { width: 32, height: 32 });
  assert.ok(result.kind === "scalar" && result.values.every(value => value === 5000));
  assert.equal((await data.fields.probe(fieldId, { longitude: 0.5, latitude: 0.5 })).value, 9000);
  await data.fields.close(fieldId);
  const fixture = pddForcingFixture();
  const netcdf = await data.fields.open({ kind: "file", name: "forcing.nc", bytes: Uint8Array.from(fixture).buffer });
  const temperature = netcdf.metadata.variables.find(variable => variable.name === "temperature");
  assert.ok(temperature);
  const forcing = await data.fields.read(netcdf.fieldId, { variableId: temperature.id, bounds: [0, 50, 1, 51], width: 2, height: 2 });
  assert.ok(forcing.kind === "scalar" && forcing.values.every(value => value === -10));
} finally { await data.dispose(); }
console.log("Production data API: headless GeoTIFF/NetCDF reads, overview selection, native probe, disposal and renderer isolation pass.");

import assert from "node:assert/strict";
import { test } from "vitest";
import { TerrainGrid, WORLD } from "../src/domain/geo.ts";
import { ScientificFieldManager } from "../src/fields/open.ts";
import { TerrainFieldDataset } from "../src/fields/terrain.ts";
import type { FieldDataset } from "../src/fields/protocols.ts";

function terrain() {
  const grid = new TerrainGrid({ width: 4, height: 2, horizontalCrs: "EPSG:4326", units: "m", verticalDatum: "EGM2008" },
    Float32Array.of(-4000, -100, 100, 4000, -3000, -50, 50, 3000));
  return Object.assign(grid, { overview: { arcSeconds: 324000, citationUrl: "https://example.test/terrain", name: "Synthetic terrain" } });
}

void test("terrain provider preserves native sample centers, elevation units and source provenance", async () => {
  const source = terrain();
  const dataset = new TerrainFieldDataset(source);
  const fields = new ScientificFieldManager({ "terrain-overview": () => Promise.resolve(dataset) });
  const opened = await fields.open({ kind: "provider", id: "terrain-overview" });
  assert.equal(opened.metadata.variables[0].units, "m");
  assert.equal(opened.metadata.provenance[0].url, source.overview.citationUrl);
  opened.metadata.provenance[0].label = "mutated public copy";
  assert.notEqual(dataset.metadata.provenance[0].label, "mutated public copy");
  const tile = await fields.read(opened.fieldId, { bounds: WORLD, width: 4, height: 2, resampling: "nearest" });
  assert.ok(tile.kind === "scalar");
  assert.deepEqual(tile.values, source.heights);
  assert.equal(tile.units, "m");
  assert.equal(tile.min, -4000);
  assert.equal(tile.max, 4000);
  assert.ok(tile.mask.every(value => value === 1));
  assert.deepEqual(await fields.probe(opened.fieldId, { longitude: -45, latitude: 45 }), { column: 1, row: 0, value: -100, units: "m" });
  assert.equal((await fields.probe(opened.fieldId, { longitude: -180, latitude: -90 })).value,
    (await fields.probe(opened.fieldId, { longitude: 180, latitude: -90 })).value);
  const interpolated = await fields.read(opened.fieldId, { bounds: [-10, -10, 10, 10], width: 2, height: 2 });
  assert.ok(interpolated.kind === "scalar");
  assert.equal(interpolated.values[0], Math.fround(source.elevationAt(-5, 5)));
  const contours = await fields.read(opened.fieldId, { bounds: WORLD, width: 4, height: 2, kind: "contours", contourLevels: [0] });
  assert.equal(contours.kind, "lines");
  await fields.close(opened.fieldId);
  await assert.rejects(fields.read(opened.fieldId, {}), /Unknown open field/u);
  assert.equal(source.elevationAt(-45, 45), -100);
  assert.throws(() => dataset.probe({ longitude: 0, latitude: 0 }));
});

void test("terrain reads validate grids, variables and cancellation before publishing a raster", async () => {
  const source = terrain();
  const dataset = new TerrainFieldDataset(source);
  await assert.rejects(dataset.read({ bounds: [10, 0, 0, 10], width: 2, height: 2 }, 1), /ordered geographic/u);
  await assert.rejects(dataset.read({ width: 4096, height: 4096 }, 1), /4,194,304/u);
  await assert.rejects(dataset.read({ variableId: "temperature" }, 1), /Unknown terrain/u);
  await assert.rejects(dataset.read({ kind: "vector" }, 1), /scalar or contour/u);
  const abort = new AbortController();
  const pending = dataset.read({ width: 512, height: 256 }, 1, abort.signal);
  abort.abort(new Error("cancel terrain input"));
  await assert.rejects(pending, /cancel terrain input/u);
  const result = await dataset.read({ bounds: WORLD, width: 4, height: 2 }, 2);
  assert.ok(result.kind === "scalar");
  assert.deepEqual(result.values, source.heights);
  assert.deepEqual(source.heights, Float32Array.of(-4000, -100, 100, 4000, -3000, -50, 50, 3000));
  dataset.close();
});

void test("provider opens share field limits and release a late result after cancellation", async () => {
  let closes = 0;
  const deferred = Promise.withResolvers<FieldDataset>();
  const fields = new ScientificFieldManager({ fixture: () => deferred.promise });
  await assert.rejects(fields.open({ kind: "provider", id: "toString" }), /Unknown scientific field provider/u);
  const abort = new AbortController();
  const pending = fields.open({ kind: "provider", id: "fixture" }, abort.signal);
  const second = fields.open({ kind: "provider", id: "fixture" });
  const third = fields.open({ kind: "provider", id: "fixture" });
  await assert.rejects(fields.open({ kind: "provider", id: "fixture" }), /Close an open scientific layer/u);
  abort.abort(new Error("cancel provider"));
  const original = new TerrainFieldDataset(terrain());
  deferred.resolve({ metadata: original.metadata, read: original.read.bind(original), close: () => { closes++; } });
  await assert.rejects(pending, /cancel provider/u);
  const opened = await Promise.all([second, third]);
  assert.equal(closes, 1);
  for (const value of opened) await fields.close(value.fieldId);
  assert.equal(closes, 3);
  fields.closeAll();
});

void test("failed provider metadata is closed before publishing or consuming a field slot", async () => {
  let closes = 0;
  const fields = new ScientificFieldManager({ broken: () => Promise.resolve({
    get metadata(): FieldDataset["metadata"] { throw new Error("invalid provider metadata"); },
    read: () => Promise.reject(new Error("not opened")), close: () => { closes++; },
  }), uncloneable: () => {
    const dataset = new TerrainFieldDataset(terrain());
    const metadata = { ...dataset.metadata, bad: () => undefined };
    return Promise.resolve({ metadata, read: dataset.read.bind(dataset), close: () => { closes++; dataset.close(); } });
  }, valid: () => Promise.resolve(new TerrainFieldDataset(terrain())) });
  for (let attempt = 0; attempt < 4; attempt++) {
    await assert.rejects(fields.open({ kind: "provider", id: "broken" }), /invalid provider metadata/u);
  }
  assert.equal(closes, 4);
  await assert.rejects(fields.open({ kind: "provider", id: "uncloneable" }), { name: "DataCloneError" });
  assert.equal(closes, 5);
  assert.equal((await Promise.all(Array.from({ length: 3 }, () => fields.open({ kind: "provider", id: "valid" })))).length, 3);
  fields.closeAll();
});

void test("native overview inspection agrees at date-line representations on fractional degree grids", async () => {
  for (const width of [7, 2160]) {
    const source = Object.assign(new TerrainGrid({ width, height: 2, horizontalCrs: "EPSG:4326", units: "m", verticalDatum: "EGM2008" },
      Float32Array.from({ length: width * 2 }, (_, index) => index)), { overview: terrain().overview });
    const dataset = new TerrainFieldDataset(source);
    assert.deepEqual(await dataset.probe({ longitude: -180, latitude: 45 }), { value: 0, column: 0, row: 0, units: "m" });
    assert.deepEqual(await dataset.probe({ longitude: 180, latitude: 45 }), { value: 0, column: 0, row: 0, units: "m" });
    for (const column of [0, Math.floor(width / 2), width - 1]) {
      assert.equal((await dataset.probe({ longitude: -180 + (column + 0.5) * 360 / width, latitude: 45 })).value, column);
    }
    dataset.close();
  }
});

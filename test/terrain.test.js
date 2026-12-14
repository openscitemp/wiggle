import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fromArrayBuffer, writeArrayBuffer } from "geotiff";
import { ATLANTIC, Terrain, sampleAtlantic } from "../terrain.js";

const info = JSON.parse(await readFile(new URL("../terrain/etopo-2022.json", import.meta.url)));
const bytes = await readFile(new URL(`../terrain/${info.file}`, import.meta.url));
const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
const terrain = new Terrain(info, buffer);

test("the checked-in NOAA grid has global coverage and signed elevations", () => {
  assert.equal(createHash("sha256").update(bytes).digest("hex"), info.sha256);
  assert.equal(info.width * info.resolutionArcMinutes, 360 * 60);
  assert.equal(info.height * info.resolutionArcMinutes, 180 * 60);
  assert.equal(terrain.overview.arcSeconds, 600);
  assert.ok(terrain.maxWaterLevel >= 8738, "the water control reaches above the Everest source grid");
  assert.ok(terrain.elevationAt(-60, 35) < -4000, "Atlantic abyssal plain");
  assert.ok(terrain.elevationAt(142.2, 11.3) < -9000, "Mariana Trench");
  assert.ok(terrain.elevationAt(86.9, 28) > 4500, "Himalayan terrain");
});

test("the overview samples cell centres and wraps across the antimeridian", () => {
  const heights = new ArrayBuffer(16);
  const data = new DataView(heights);
  const elevations = [-40, 120, 220, -80, -180, -60, 300, -400];
  elevations.forEach((elevation, i) => {
    data.setInt16(i * 2, elevation, true);
  });
  const grid = new Terrain({ ...info, width: 4, height: 2 }, heights);
  for (const [lon, lat, expected] of [[-135, 45, -40], [-90, 0, -40], [-180, 45, -60],
    [180, 45, -60], [-135, 90, -40], [135, -90, -400]]) {
    assert.equal(grid.elevationAt(lon, lat), expected);
  }
  assert.throws(() => new Terrain(grid.info, heights.slice(0, 2)), /complete geographic elevation grid/);
});

test("a tile combines finer regional elevations with the global source and falls back at coarser scales", async () => {
  const region = { name: "Land and coast", url: "region.tif", arcSeconds: 1, bounds: [0, 0, 90, 90] };
  const global = { name: "Sea floor", url: "global.tif", arcSeconds: 60, bounds: [-180, -90, 180, 90] };
  const baseUrl = new URL("https://test.invalid/terrain/");
  let reads = 0;
  const grid = new Terrain({ ...info, width: 4, height: 2, sources: [region, global] },
    new ArrayBuffer(16), baseUrl, (load) => { reads++; return load(); });
  for (const [source, values, size] of [
    [region, [90, NaN, -7, -30], [2, 2]],
    [global, Array(8).fill(-100), [4, 2]],
  ]) {
    const [west, south, east, north] = source.bounds;
    const [width, height] = size;
    const tiff = await fromArrayBuffer(writeArrayBuffer(Float32Array.from(values), {
      width, height, GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326,
      ModelPixelScale: [(east - west) / width, (north - south) / height, 0],
      ModelTiepoint: [0, 0, 0, west, north, 0],
    }));
    grid.mosaic.images.set(new URL(source.url, baseUrl).href, tiff.getImage());
  }
  const point = await grid.inspect(22.5, 22.5);
  assert.equal(point.elevation, -7);
  assert.equal(point.source, region);
  assert.equal(reads, 1, "no lower source is requested for a valid regional point");
  const fine = await grid.samples([-135, 22.5, 67.5], [67.5], 1);
  assert.deepEqual([...fine.heights], [-100, 90, -100]);
  assert.deepEqual([...fine.provenance], [2, 1, 2]);
  const moderate = await grid.samples([22.5], [67.5], 60);
  assert.equal(moderate.heights[0], -100);
  const beforeOverview = reads;
  const wide = await grid.samples([22.5], [67.5], 600);
  assert.equal(wide.heights[0], 0);
  assert.equal(reads, beforeOverview, "world-scale tiles never open detailed sources");
});

test("the published regional grids match their catalogue and include signed coastal samples", async () => {
  for (const source of info.sources.filter(({ sha256 }) => sha256)) {
    const file = await readFile(new URL(`../terrain/${source.url}`, import.meta.url));
    assert.equal(createHash("sha256").update(file).digest("hex"), source.sha256);
    const tiff = await fromArrayBuffer(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength));
    const image = await tiff.getImage();
    assert.equal(image.getGeoKeys().VerticalCSTypeGeoKey, 3855);
    const [west, south, east, north] = image.getBoundingBox();
    const [left, bottom, right, top] = source.bounds;
    assert.ok(west <= left && south <= bottom + 1e-9 && east + 1e-9 >= right && north + 1e-9 >= top);
    const values = await image.readRasters({ interleave: true });
    assert.ok(values.some(value => value > 0));
    if (source.url === "golden-gate.tif") assert.ok(values.some(value => value < 0));
  }
});

test("the Atlantic section traces the same latitude grid between source cell centres", () => {
  const samples = sampleAtlantic(terrain);
  assert.equal(samples[0].longitude, ATLANTIC.west);
  assert.equal(samples.at(-1).longitude, ATLANTIC.east);
  for (let i = 1; i < samples.length; i++) {
    const west = samples[i - 1];
    const east = samples[i];
    assert.ok(east.longitude > west.longitude);
    const midpoint = (east.longitude + west.longitude) / 2;
    const height = (west.elevation + east.elevation) / 2;
    assert.ok(Math.abs(terrain.elevationAt(midpoint, ATLANTIC.latitude) - height) < 1e-8);
  }
});

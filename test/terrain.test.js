import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fromArrayBuffer, writeArrayBuffer } from "geotiff";
import { Terrain } from "../terrain.js";
import { ATLANTIC, atlanticLongitudes } from "../terrain-grid.js";

const info = JSON.parse(await readFile(new URL("../terrain/etopo-2022.json", import.meta.url)));
const terrain = new Terrain(info, Float32Array.from({ length: info.width * info.height }, (_, i) => i % 1200 - 600));

test("the overview catalogue describes a public global grid", () => {
  assert.equal(new URL(info.overviewUrl).protocol, "https:");
  assert.equal(info.width * info.resolutionArcMinutes, 360 * 60);
  assert.equal(info.height * info.resolutionArcMinutes, 180 * 60);
  assert.equal(terrain.overview.arcSeconds, 600);
  assert.ok(terrain.maxWaterLevel >= 8738, "the water control reaches above the Everest source grid");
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
  const region = { name: "Land and coast", url: "region.tif", arcSeconds: 1, bounds: [0, 0, 90, 90], zeroIsOcean: true };
  const global = { name: "Sea floor", url: "global.tif", arcSeconds: 60, bounds: [-180, -90, 180, 90] };
  const baseUrl = new URL("https://test.invalid/terrain/");
  let reads = 0;
  const grid = new Terrain({ ...info, width: 4, height: 2, sources: [region, global] },
    new ArrayBuffer(16), baseUrl, (load) => { reads++; return load(); });
  for (const [source, values, size] of [
    [region, [90, 0, -7, -30], [2, 2]],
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

test("both published Copernicus catalogues include land across continents and omit open-ocean tiles", async () => {
  for (const source of info.sources.filter(({ coverage }) => coverage)) {
    const coverage = await readFile(new URL(`../terrain/${source.coverage}`, import.meta.url));
    assert.equal(coverage.length, 8100);
    function hasTile(lon, lat) {
      const cell = (Math.floor(lat) + 90) * 360 + Math.floor(lon) + 180;
      return Boolean(coverage[cell >> 3] & (1 << (cell % 8)));
    }
    for (const [lon, lat] of [[-112.12, 36.12], [18.45, -33.95], [-73.15, -50.08], [18.95, 69.65],
      [170.25, -43.75], [110.45, -7.7], [25, -79]]) {
      assert.ok(hasTile(lon, lat), `${source.name} covers ${lon}, ${lat}`);
    }
    assert.equal(hasTile(-140, 0), false);
  }
});

test("the Atlantic section traces the same latitude grid between source cell centres", () => {
  const samples = atlanticLongitudes(360 / terrain.info.width).map(longitude =>
    ({ longitude, elevation: terrain.elevationAt(longitude, ATLANTIC.latitude) }));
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

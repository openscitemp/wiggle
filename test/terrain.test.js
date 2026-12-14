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
  assert.ok(terrain.elevationAt(-60, 35) < -4000, "Atlantic abyssal plain");
  assert.ok(terrain.elevationAt(142.2, 11.3) < -9000, "Mariana Trench");
  assert.ok(terrain.elevationAt(86.9, 28) > 4500, "Himalayan terrain");
});

test("the overview and native terrain sample the same cell-centred coordinates at the seam and poles", async () => {
  const heights = new ArrayBuffer(16);
  const data = new DataView(heights);
  const elevations = [-40, 120, 220, -80, -180, -60, 300, -400];
  elevations.forEach((elevation, i) => {
    data.setInt16(i * 2, elevation, true);
  });
  const grid = new Terrain({ ...info, width: 4, height: 2 }, heights);
  const tiff = await fromArrayBuffer(writeArrayBuffer(Float32Array.from(elevations), {
    width: 4, height: 2, GTRasterTypeGeoKey: 1,
  }));
  grid.nativeImage = tiff.getImage();
  for (const [lon, lat, expected] of [[-135, 45, -40], [-90, 0, -40], [-180, 45, -60],
    [180, 45, -60], [-135, 90, -40], [135, -90, -400]]) {
    assert.equal(grid.elevationAt(lon, lat), expected);
    const sample = await grid.nativeSampler([lon, lat, lon, lat]);
    assert.equal(sample.elevationAt(lon, lat), expected);
  }
  assert.throws(() => new Terrain(grid.info, heights.slice(0, 2)), /complete geographic elevation grid/);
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

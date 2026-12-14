import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { writeArrayBuffer } from "geotiff";
import { test } from "vitest";
import { advectVector, collocateStaggered, rotateGridVectors } from "../src/fields/coordinates.ts";
import { contoursFromRaster } from "../src/fields/contours.ts";
import { ByteLruCache } from "../src/fields/memory.ts";
import { openField, ScientificFieldManager } from "../src/fields/open.ts";
import { MAX_LOCAL_FILE_BYTES, type ScalarTile } from "../src/fields/protocols.ts";

const WKT = "GEOGCS[\"WGS 84\",DATUM[\"WGS_1984\",SPHEROID[\"WGS 84\",6378137,298.257223563]],PRIMEM[\"Greenwich\",0],UNIT[\"degree\",0.0174532925199433],AXIS[\"Longitude\",EAST],AXIS[\"Latitude\",NORTH]]";

function lasHeader(pointDataOffset: number, pointCount: number, vlrCount: number): Buffer {
  const header = Buffer.alloc(375);
  header.write("LASF");
  header.writeUInt16LE(16, 6);
  header[24] = 1;
  header[25] = 4;
  header.writeUInt16LE(375, 94);
  header.writeUInt32LE(pointDataOffset, 96);
  header.writeUInt32LE(vlrCount, 100);
  header[104] = 6;
  header.writeUInt16LE(30, 105);
  header.writeUInt32LE(pointCount, 107);
  for (const [offset, value] of [[131, 0.01], [139, 0.01], [147, 0.01], [155, 0], [163, 0], [171, 0],
    [179, 10], [187, 10], [195, 20], [203, 20], [211, 30], [219, 30]] as const) header.writeDoubleLE(value, offset);
  header.writeBigUInt64LE(BigInt(pointCount), 247);
  return header;
}

function vlr(user: string, record: number, content: Buffer): Buffer {
  const header = Buffer.alloc(54);
  header.write(user, 2, 16, "ascii");
  header.writeUInt16LE(record, 18);
  header.writeUInt16LE(content.length, 20);
  return Buffer.concat([header, content]);
}

function lasFixture(): ArrayBuffer {
  const projection = vlr("LASF_Projection", 2112, Buffer.from(`${WKT}\0`));
  const pointOffset = 375 + projection.length;
  const point = Buffer.alloc(30);
  point.writeInt32LE(1000, 0);
  point.writeInt32LE(2000, 4);
  point.writeInt32LE(3000, 8);
  point.writeUInt16LE(42, 12);
  return Uint8Array.from(Buffer.concat([lasHeader(pointOffset, 1, 1), projection, point])).buffer;
}

function copcFixture(): ArrayBuffer {
  const projection = vlr("LASF_Projection", 2112, Buffer.from(`${WKT}\0`));
  const info = Buffer.alloc(160);
  for (const [offset, value] of [[0, 10], [8, 20], [16, 30], [24, 10], [32, 1]] as const) info.writeDoubleLE(value, offset);
  const infoVlr = vlr("copc", 1, info);
  const pageOffset = 375 + infoVlr.length + projection.length;
  info.writeBigUInt64LE(BigInt(pageOffset), 40);
  info.writeBigUInt64LE(32n, 48);
  const hierarchy = Buffer.alloc(32);
  const header = lasHeader(pageOffset, 0, 2);
  return Uint8Array.from(Buffer.concat([header, vlr("copc", 1, info), projection, hierarchy])).buffer;
}

function shapefileZip(): ArrayBuffer {
  const shape = Buffer.alloc(188);
  shape.writeInt32BE(9994, 0);
  shape.writeInt32BE(94, 24);
  shape.writeInt32LE(1000, 28);
  shape.writeInt32LE(3, 32);
  shape.writeDoubleLE(-1, 36);
  shape.writeDoubleLE(0, 44);
  shape.writeDoubleLE(1, 52);
  shape.writeDoubleLE(2, 60);
  shape.writeInt32BE(1, 100);
  shape.writeInt32BE(40, 104);
  shape.writeInt32LE(3, 108);
  shape.writeDoubleLE(-1, 112);
  shape.writeDoubleLE(0, 120);
  shape.writeDoubleLE(1, 128);
  shape.writeDoubleLE(2, 136);
  shape.writeInt32LE(1, 144);
  shape.writeInt32LE(2, 148);
  shape.writeInt32LE(0, 152);
  shape.writeDoubleLE(-1, 156);
  shape.writeDoubleLE(0, 164);
  shape.writeDoubleLE(1, 172);
  shape.writeDoubleLE(2, 180);
  let crc = 0xffffffff;
  for (const byte of shape) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc >>> 1 ^ (crc & 1 ? 0xedb88320 : 0);
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  const filename = Buffer.from("contours.shp");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(shape.length, 18);
  local.writeUInt32LE(shape.length, 22);
  local.writeUInt16LE(filename.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(shape.length, 20);
  central.writeUInt32LE(shape.length, 24);
  central.writeUInt16LE(filename.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + filename.length, 12);
  end.writeUInt32LE(local.length + filename.length + shape.length, 16);
  return Uint8Array.from(Buffer.concat([local, filename, shape, central, filename, end])).buffer;
}

void test("the byte cache evicts by bytes and entry count and disposes values", () => {
  const disposed: number[] = [];
  const cache = new ByteLruCache<string, number>(5, value => disposed.push(value), 2);
  cache.set("first", 1, 2);
  cache.set("second", 2, 2);
  assert.equal(cache.get("first"), 1);
  cache.set("third", 3, 2);
  assert.deepEqual(disposed, [2]);
  cache.set("oversize", 4, 6);
  assert.deepEqual(disposed, [2, 4]);
  assert.equal(cache.byteLength, 4);
  cache.clear();
  assert.deepEqual(disposed, [2, 4, 1, 3]);
});

void test("staggered components collocate and rotate into east/north", () => {
  const [east, north] = collocateStaggered(Float32Array.of(0, 2, 2, 4), 2,
    Float32Array.of(0, 2, 4), 1, 1, 2);
  assert.deepEqual(Array.from(east), [1, 3]);
  assert.deepEqual(Array.from(north), [1, 3]);
  rotateGridVectors(east, north, Float32Array.of(Math.PI / 2, Math.PI / 2));
  assert.ok(Math.abs((east[0] ?? 0) + 1) < 1e-6);
  assert.ok(Math.abs((north[0] ?? 0) - 1) < 1e-6);
  const advected = advectVector({
    bounds: [0, 0, 1, 1], east: Float32Array.of(111_320), generation: 1, height: 1, kind: "vector",
    mask: Uint8Array.of(1), north: Float32Array.of(111_320),
    topology: { affine: [0, 0, 1, 1], crs: "EPSG:4326", height: 1, kind: "regular", width: 1 },
    units: "m s-1", width: 1,
  }, 0, 0, 1);
  assert.deepEqual(advected?.map(value => Math.round(value)), [1, 1]);
});

void test("raster contours derive useful default levels and respect masks", () => {
  const tile: ScalarTile = {
    bounds: [0, 0, 1, 1], generation: 1, height: 2, kind: "scalar",
    mask: Uint8Array.of(1, 1, 1, 1), max: 10, min: 0,
    topology: { affine: [0, 1, 1, -1], crs: "EPSG:4326", height: 2, kind: "regular", width: 2 },
    values: Float32Array.of(0, 10, 0, 10), width: 2,
  };
  assert.ok(contoursFromRaster(tile, []).positions.length > 0);
  tile.mask[0] = 0;
  assert.equal(contoursFromRaster(tile, [5]).positions.length, 0);
});

void test("GeoJSON and GeoTIFF use the shared dataset contract", async () => {
  const geojson = new TextEncoder().encode(JSON.stringify({
    type: "FeatureCollection",
    features: [{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [[-1, 0], [1, 2]] } }],
  }));
  const features = await openField({ bytes: geojson.buffer, kind: "file", name: "contours.geojson" });
  assert.equal((await features.read({ kind: "features" }, 1)).kind, "lines");

  const tiff = writeArrayBuffer(Float32Array.of(0, 1, 2, 3), {
    width: 2, height: 2, GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326,
    ModelPixelScale: [1, 1, 0], ModelTiepoint: [0, 0, 0, 0, 2, 0],
  });
  const manager = new ScientificFieldManager();
  const opened = await manager.open({ bytes: tiff, kind: "file", name: "field.tif" });
  const scalar = await manager.read(opened.fieldId, { bounds: [0, 0, 2, 2], height: 2, kind: "scalar", width: 2 });
  assert.equal(scalar.kind, "scalar");
  assert.deepEqual(scalar.kind === "scalar" ? [scalar.width, scalar.height] : [], [2, 2]);
  await manager.close(opened.fieldId);
});

void test("format-preserving contour and point fixtures decode through the same contract", async () => {
  const shapes = await openField({ bytes: shapefileZip(), kind: "file", name: "contours.zip" });
  const lines = await shapes.read({ kind: "features" }, 1);
  assert.equal(lines.kind, "lines");
  assert.equal(lines.kind === "lines" ? lines.positions.length : 0, 4);

  const las = await openField({ bytes: lasFixture(), kind: "file", name: "points.las" });
  const points = await las.read({ kind: "points" }, 1);
  assert.equal(points.kind, "points");
  assert.deepEqual(points.kind === "points" ? Array.from(points.positions) : [], [10, 20, 30]);

  const copc = await openField({ bytes: copcFixture(), kind: "file", name: "empty.copc.laz" });
  const ranged = await copc.read({ kind: "points" }, 1);
  assert.equal(ranged.kind === "points" ? ranged.positions.length : -1, 0);
});

void test("local input validation and cancellation occur before decoding", async () => {
  await assert.rejects(openField({ bytes: new ArrayBuffer(MAX_LOCAL_FILE_BYTES + 1), kind: "file", name: "too-large.nc" }),
    /100 MB/u);
  const abort = new AbortController();
  abort.abort(new Error("cancelled"));
  await assert.rejects(openField({ bytes: new ArrayBuffer(4), kind: "file", name: "cancel.geojson" }, abort.signal),
    /cancelled/u);
});

void test("scientific views depend on shared batches, not format decoders, and data is never persisted", async () => {
  for (const file of ["flat-map.ts", "globe.ts", "cross-section.ts"]) {
    const source = await readFile(new URL(`../src/views/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /fieldglass|shpjs|\bcopc\b|from "geotiff"/u);
  }
  const worker = await readFile(new URL("../src/data/worker.ts", import.meta.url), "utf8");
  assert.match(worker, /ScientificFieldManager/u);
  assert.doesNotMatch(worker, /FieldglassDataset|GeoTiffFieldDataset|LasDataset/u);
  const fields = await Promise.all(["fieldglass.ts", "features.ts", "geotiff.ts", "points.ts", "open.ts", "sources.ts"]
    .map(file => readFile(new URL(`../src/fields/${file}`, import.meta.url), "utf8")));
  assert.doesNotMatch(fields.join("\n"), /indexedDB|localStorage|CacheStorage|caches\./u);
  const serviceWorker = await readFile(new URL("../src/service-worker.ts", import.meta.url), "utf8");
  assert.doesNotMatch(serviceWorker, /DATA_CACHE|rangeCacheKey|partialResponse/u);
});

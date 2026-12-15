import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import initFieldglass, { Handle } from "@fieldglass/wasm/full";
import { fromArrayBuffer, GeoTIFF, writeArrayBuffer } from "geotiff";
import { beforeAll, test, vi } from "vitest";
import { advectVector, collocateStaggered, nearestRegularCell, rasterTopology, rotateGridVectors, scalarAt, vectorAt } from "../src/fields/coordinates.ts";
import { contoursFromRaster } from "../src/fields/contours.ts";
import { ByteLruCache } from "../src/fields/memory.ts";
import { viewportRequests } from "../src/fields/viewport.ts";
import { openField, ScientificFieldManager } from "../src/fields/open.ts";
import { GeoTiffSampler } from "../src/fields/geotiff-grid.ts";
import { GeoTiffFieldDataset } from "../src/fields/geotiff.ts";
import { CopcDataset } from "../src/fields/points.ts";
import { MAX_LOCAL_FILE_BYTES, type FieldReadRequest, type ScalarTile } from "../src/fields/protocols.ts";
import { openByteSource, readBoundedResponse, type ByteSource } from "../src/fields/sources.ts";
import { atmosphereOceanFixture, curvilinearVectorFixture, netcdfFixture, staggeredVectorFixture } from "./scientific-fixtures.ts";
import { zarrObjects } from "./zarr-fixture.ts";

const WKT = "GEOGCS[\"WGS 84\",DATUM[\"WGS_1984\",SPHEROID[\"WGS 84\",6378137,298.257223563]],PRIMEM[\"Greenwich\",0],UNIT[\"degree\",0.0174532925199433],AXIS[\"Longitude\",EAST],AXIS[\"Latitude\",NORTH]]";
const WEB_MERCATOR_WKT = "PROJCS[\"WGS 84 / Pseudo-Mercator\",GEOGCS[\"WGS 84\",DATUM[\"WGS_1984\",SPHEROID[\"WGS 84\",6378137,298.257223563,AUTHORITY[\"EPSG\",\"7030\"]],AUTHORITY[\"EPSG\",\"6326\"]],PRIMEM[\"Greenwich\",0,AUTHORITY[\"EPSG\",\"8901\"]],UNIT[\"degree\",0.0174532925199433,AUTHORITY[\"EPSG\",\"9122\"]],AUTHORITY[\"EPSG\",\"4326\"]],PROJECTION[\"Mercator_1SP\"],PARAMETER[\"central_meridian\",0],PARAMETER[\"scale_factor\",1],PARAMETER[\"false_easting\",0],PARAMETER[\"false_northing\",0],UNIT[\"metre\",1,AUTHORITY[\"EPSG\",\"9001\"]],AXIS[\"Easting\",EAST],AXIS[\"Northing\",NORTH],EXTENSION[\"PROJ4\",\"+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +wktext +no_defs\"],AUTHORITY[\"EPSG\",\"3857\"]]";
let largeTiffBytes: ArrayBuffer;

beforeAll(async () => {
  const wasm = await readFile(new URL("../node_modules/@fieldglass/wasm/full/fieldglass_wasm_bg.wasm", import.meta.url));
  await initFieldglass({ module_or_path: wasm });
  // Encode the real six-million-cell fixture during setup, outside the sampler's timeout.
  const width = 3000;
  const height = 2000;
  largeTiffBytes = writeArrayBuffer(new Float32Array(width * height).fill(17), {
    width, height, GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326,
    ModelPixelScale: [0.01, 0.01, 0], ModelTiepoint: [0, 0, 0, 0, 20, 0],
  });
});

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
  const projection = vlr("LASF_Projection", 2112, Buffer.from(`${WEB_MERCATOR_WKT}\0`));
  const lazZip = vlr("laszip encoded", 22204,
    Buffer.from("AwAAAAMEAwAAAAAA//////////////////////////8CAAoAHgADAAsABgADAA==", "base64"));
  const pointData = Buffer.from("rP///zkUAAC2EAAAgAAhAAQAAAAGAIwtBDkoCUVAhAAAANoA2xEAAFYtAABnAQAAKQMAAJsAAAAzAAAA7QcAAAAAAAAEAAAAqkAAAN0UAAA=", "base64");
  const info = Buffer.alloc(160);
  for (const [offset, value] of [[0, -8_242_596], [8, 4_966_606], [16, 0], [24, 300], [32, 2.34375]] as const) {
    info.writeDoubleLE(value, offset);
  }
  const infoVlr = vlr("copc", 1, info);
  const pointDataOffset = 375 + infoVlr.length + lazZip.length + projection.length;
  const pageOffset = pointDataOffset + pointData.length;
  info.writeBigUInt64LE(BigInt(pageOffset), 40);
  info.writeBigUInt64LE(32n, 48);
  const hierarchy = Buffer.alloc(32);
  hierarchy.writeBigUInt64LE(BigInt(pointDataOffset), 16);
  hierarchy.writeInt32LE(pointData.length, 24);
  hierarchy.writeInt32LE(1, 28);
  const header = lasHeader(pointDataOffset, 1, 3);
  header[104] = 0x87;
  header.writeUInt16LE(36, 105);
  for (const [offset, value] of [[155, -8_242_596], [163, 4_966_606], [171, 0],
    [179, -8_242_596.84], [187, -8_242_596.84], [195, 4_966_657.77], [203, 4_966_657.77],
    [211, 42.78], [219, 42.78]] as const) header.writeDoubleLE(value, offset);
  return Uint8Array.from(Buffer.concat([header, vlr("copc", 1, info), lazZip, projection, pointData, hierarchy])).buffer;
}

function lazFixture(): ArrayBuffer {
  // A laz-perf one-point file; insert its required WKT VLR without changing the compressed stream.
  const file = Buffer.from("TEFTRgAAEAAAAAAAAAAAAAAAAAAAAAAAAQQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHcB1QEAAAEAAACGHgABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB7FK5H4XqEP3sUrkfheoQ/exSuR+F6hD8AAAAAaXFfwQAAAIAz8lJBAAAAAAAAAABcj8I1aXFfwVyPwjVpcV/BFK5HcUDyUkEUrkdxQPJSQaRwPQrXY0VApHA9CtdjRUAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABsYXN6aXAgZW5jb2RlZAAAvFYoAGxhenBlcmYgdmFyaWFudAAAAAAAAAAAAAAAAAAAAAAAAwAAAAMEAwAAAAAAUMMAAP////////////////////8BAAoAHgADACsCAAAAAAAArP///zkUAAC2EAAAKgAAAAAAAAAAAAAAAAAAAAAAAQAAAAQAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAABAAAAAAAAAAEAAAA69wAAAA==", "base64");
  const projection = vlr("LASF_Projection", 2112, Buffer.from(`${WEB_MERCATOR_WKT}\0`));
  const oldOffset = file.readUInt32LE(96);
  const header = Buffer.from(file.subarray(0, oldOffset));
  header.writeUInt32LE(oldOffset + projection.length, 96);
  header.writeUInt32LE(header.readUInt32LE(100) + 1, 100);
  const data = Buffer.from(file.subarray(oldOffset));
  data.writeBigUInt64LE(data.readBigUInt64LE(0) + BigInt(projection.length), 0);
  return Uint8Array.from(Buffer.concat([header, projection, data])).buffer;
}

function shapefileZip(withProjection = true): ArrayBuffer {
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
  const files: [string, Buffer][] = [["contours.shp", shape]];
  if (withProjection) files.push(["contours.prj", Buffer.from(WKT)]);
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let localOffset = 0;
  for (const [name, body] of files) {
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = crc >>> 1 ^ (crc & 1 ? 0xedb88320 : 0);
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const filename = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(filename.length, 26);
    locals.push(local, filename, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE(localOffset, 42);
    centrals.push(central, filename);
    localOffset += local.length + filename.length + body.length;
  }
  const centralSize = centrals.reduce((total, part) => total + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(localOffset, 16);
  return Uint8Array.from(Buffer.concat([...locals, ...centrals, end])).buffer;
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

void test("concurrent field opens reserve the bounded source budget", async () => {
  const manager = new ScientificFieldManager();
  const bytes = new TextEncoder().encode(JSON.stringify({ type: "FeatureCollection", features: [
    { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } },
  ] })).buffer;
  const results = await Promise.allSettled(Array.from({ length: 4 }, () => manager.open({ kind: "file", name: "point.geojson", bytes })));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 3);
  const rejected = results.find(result => result.status === "rejected");
  assert.ok(rejected?.status === "rejected" && rejected.reason instanceof Error && rejected.reason.message.includes("Close an open scientific layer"));
  manager.closeAll();
});

void test("unsupported NetCDF metadata releases its parsed handle", async () => {
  const bytes = Uint8Array.from(netcdfFixture({ lat: 2 }, [
    { name: "lat", dimensions: ["lat"], attributes: { units: "degrees_north" }, values: [34.5, 35.5] },
  ])).buffer;
  const close = vi.spyOn(Handle.prototype, "close");
  try {
    for (let index = 0; index < 3; index++) {
      await assert.rejects(openField({ kind: "file", name: "coordinates.nc", bytes }), /no drawable two-dimensional variables/u);
    }
    assert.equal(close.mock.calls.length, 3);
  } finally { close.mockRestore(); }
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

void test("generic scalar layers can be inspected without source-specific branches", () => {
  const tile: ScalarTile = {
    bounds: [-10, -5, 10, 5], generation: 1, height: 2, kind: "scalar", mask: Uint8Array.of(1, 0, 1, 1),
    max: 4, min: 1, topology: { affine: [-10, 5, 20, -10], crs: "EPSG:4326", height: 2, kind: "regular", width: 2 },
    values: Float32Array.of(1, 2, 3, 4), width: 2,
  };
  assert.equal(scalarAt(tile, -10, 5), 1);
  assert.equal(scalarAt(tile, 10, 5), undefined);
  assert.equal(scalarAt(tile, 10, -5), 4);
  assert.equal(scalarAt(tile, 11, 0), undefined);
});

void test("native inspection of a periodic model raster agrees at both representations of the date line", () => {
  for (const width of [4, 7, 2160]) {
    const tile: ScalarTile = { bounds: [-180, -90, 180, 90], generation: 1, kind: "scalar", width, height: 2,
      values: Float32Array.from({ length: width * 2 }, (_, index) => index + 1), mask: new Uint8Array(width * 2).fill(1), min: 1, max: width * 2,
      topology: rasterTopology([-180, -90, 180, 90], width, 2) };
    for (const longitude of [-180, 180]) {
      assert.equal(scalarAt(tile, longitude, 45), 1);
      assert.equal(scalarAt(tile, longitude, -90), width + 1);
      assert.deepEqual(vectorAt({ ...tile, kind: "vector", east: tile.values, north: tile.values }, longitude, 45), [1, 1]);
    }
  }
});

void test("periodic nearest sampling keeps seam ties, adjacent cells and native centers across grid widths", () => {
  for (let width = 1; width <= 8192; width++) {
    const topology = rasterTopology([-180, -90, 180, 90], width, 2);
    for (const longitude of [-180, 180]) assert.deepEqual(nearestRegularCell(topology, longitude, 90), [0, 0], `width ${width}, longitude ${longitude}`);
    assert.equal(nearestRegularCell(topology, -180 + 1e-7, 0)[0], 0);
    assert.equal(nearestRegularCell(topology, 180 - 1e-7, 0)[0], width - 1);
    for (const column of [0, Math.floor(width / 2), width - 1]) {
      assert.equal(nearestRegularCell(topology, topology.affine[0] + column * topology.affine[2], 0)[0], column);
    }
    const reversed = rasterTopology([180, -90, -180, 90], width, 2);
    assert.equal(nearestRegularCell(reversed, -180, 0)[0], 0);
    assert.equal(nearestRegularCell(reversed, 180, 0)[0], 0);
    assert.equal(nearestRegularCell(reversed, 180 - 1e-7, 0)[0], 0);
    assert.equal(nearestRegularCell(reversed, -180 + 1e-7, 0)[0], width - 1);
    const shifted = rasterTopology([0, -90, 360, 90], width, 2);
    assert.equal(nearestRegularCell(shifted, -180, 0)[0], Math.floor(width / 2));
    assert.equal(nearestRegularCell(shifted, 180, 0)[0], Math.floor(width / 2));
  }
});

void test("viewport reads preserve display detail, split the date line and bound allocations", () => {
  const [request] = viewportRequests({ bounds: [[-10, 30, 10, 40]], height: 900, width: 1600 });
  assert.deepEqual(request, { bounds: [-10, 30, 10, 40], height: 900, width: 1600 });
  const split = viewportRequests({ bounds: [[170, -10, 180, 10], [-180, -10, -160, 10]], height: 600, width: 1800 });
  assert.deepEqual(split.map(part => part.width), [600, 1200]);
  const [large] = viewportRequests({ bounds: [[-180, -90, 180, 90]], height: 8000, width: 16000 });
  assert.ok((large.width ?? 0) * (large.height ?? 0) <= 4_194_304);
  for (const [width, height] of [[1e9, 1], [1, 1e9]]) {
    const parts = viewportRequests({ bounds: [[170, -10, 180, 10], [-180, -10, -160, 10]], width, height });
    assert.ok(parts.reduce((cells, part) => cells + (part.width ?? 0) * (part.height ?? 0), 0) <= 4_194_304);
  }
  assert.throws(() => viewportRequests({ bounds: [[170, -10, -170, 10]], height: 600, width: 1800 }), /ordered/u);
});

void test("default GeoTIFF reads preserve point and area sample centers", async () => {
  for (const mode of [1, 2]) {
    const bytes = writeArrayBuffer(Float32Array.of(11, 22, 33, 44), {
      width: 2, height: 2, GTRasterTypeGeoKey: mode, GeographicTypeGeoKey: 4326,
      ModelPixelScale: [1, 1, 0], ModelTiepoint: [0, 0, 0, 0, 2, 0],
    });
    const dataset = await GeoTiffFieldDataset.open({ kind: "file", name: "native-grid.tif", bytes });
    try {
      const tile = await dataset.read({}, 1);
      assert.ok(tile.kind === "scalar");
      assert.deepEqual(tile.bounds, mode === 1 ? [0, 0, 2, 2] : [-0.5, 0.5, 1.5, 2.5]);
      assert.deepEqual([...tile.values], [11, 22, 33, 44]);
      assert.ok(tile.mask.every(value => value === 1));
      assert.deepEqual(tile.topology.kind === "regular" ? tile.topology.affine : [], mode === 1 ? [0.5, 1.5, 1, -1] : [0, 2, 1, -1]);
    } finally { dataset.close(); }
  }
});

void test("point and area overviews retain the source extent and ignore reduced mask images", async () => {
  for (const mode of [1, 2]) {
    const encode = (width: number, values: Float32Array): ArrayBuffer => writeArrayBuffer(values, {
      width, height: width, GTRasterTypeGeoKey: mode, GeographicTypeGeoKey: 4326,
      ModelPixelScale: [1, 1, 0], ModelTiepoint: [0, 0, 0, 0, mode === 1 ? 4 : 3, 0],
    });
    const bytes = encode(4, Float32Array.from({ length: 16 }, (_, index) => index % 4 + 10 * Math.floor(index / 4)));
    const tiffs = await Promise.all([bytes, encode(2, Float32Array.of(5.5, 7.5, 25.5, 27.5)), encode(2, new Float32Array(4).fill(777))]
      .map(bytes => fromArrayBuffer(bytes)));
    const images = await Promise.all(tiffs.map(tiff => tiff.getImage()));
    images[1].getFileDirectory().actualizedFields.set(254, 1);
    images[2].getFileDirectory().actualizedFields.set(254, 5);
    const count = vi.spyOn(GeoTIFF.prototype, "getImageCount").mockResolvedValue(3);
    const image = vi.spyOn(GeoTIFF.prototype, "getImage").mockImplementation((index = 0) => Promise.resolve(images[index]));
    try {
      const dataset = await GeoTiffFieldDataset.open({ kind: "file", name: "overviews.tif", bytes });
      try {
        const tile = await dataset.read({ width: 2, height: 2 }, 1);
        assert.ok(tile.kind === "scalar");
        assert.deepEqual(tile.bounds, mode === 1 ? [0, 0, 4, 4] : [-0.5, -0.5, 3.5, 3.5]);
        assert.deepEqual([...tile.values], [5.5, 7.5, 25.5, 27.5]);
        assert.ok(tile.mask.every(value => value === 1));
        assert.equal((await dataset.probe({ longitude: mode === 1 ? 0.5 : 0, latitude: mode === 1 ? 3.5 : 3 })).value, 0);
      } finally { dataset.close(); }
    } finally {
      image.mockRestore();
      count.mockRestore();
      for (const tiff of tiffs) await tiff.close();
    }
  }
});

void test("native GeoTIFF inspection retains a cell erased by overview sampling", async () => {
  const values = new Float32Array(256 * 128);
  values[64 * 256 + 128] = 12345;
  const manager = new ScientificFieldManager();
  const file = new Uint8Array(MAX_LOCAL_FILE_BYTES);
  file.set(new Uint8Array(writeArrayBuffer(values, {
    width: 256, height: 128, GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326,
    ModelPixelScale: [1, 1, 0], ModelTiepoint: [0, 0, 0, -128, 64, 0],
  })));
  const opened = await manager.open({ kind: "file", name: "native.tif", bytes: file.buffer });
  const overview = await manager.read(opened.fieldId, { bounds: [-127.5, -63.5, 127.5, 63.5], width: 2, height: 2 });
  assert.ok(overview.kind === "scalar" && overview.values.every(value => value === 0));
  assert.deepEqual(await manager.probe(opened.fieldId, { longitude: 0.5, latitude: -0.5 }), { column: 128, row: 64, value: 12345 });
  assert.equal((await manager.probe(opened.fieldId, { longitude: 150, latitude: 0 })).value, null);
  await assert.rejects(manager.probe(opened.fieldId, { longitude: Number.NaN, latitude: 0 }), /finite geographic/u);
  await manager.close(opened.fieldId);
});

void test("large GeoTIFF sampling splits native decode windows and honors cancellation", async () => {
  const tiff = await fromArrayBuffer(largeTiffBytes);
  const image = await tiff.getImage();
  const reads = vi.spyOn(image, "readRasters");
  const sampler = new GeoTiffSampler(image);
  const sampled = await sampler.sampleBounds([0.005, 0.005, 29.995, 19.995], 8, 8, 0);
  assert.ok(sampled.values.every(value => value === 17));
  assert.ok(reads.mock.calls.length > 1);
  for (const [options] of reads.mock.calls) {
    const window = options?.window;
    assert.ok(window && (window[2] - window[0]) * (window[3] - window[1]) <= 4_194_304);
  }
  const abort = new AbortController();
  abort.abort(new Error("cancelled native read"));
  const completedReads = reads.mock.calls.length;
  await assert.rejects(sampler.sampleBounds([0.005, 0.005, 29.995, 19.995], 4, 4, 0, abort.signal), /cancelled native/u);
  assert.equal(reads.mock.calls.length, completedReads);
  await tiff.close();
});

void test("geographic rasters wrap at their own longitude seam and retain PixelIsArea edge coverage", async () => {
  const manager = new ScientificFieldManager();
  for (const west of [170, 0]) {
    const scale = west === 0 ? 180 : 10;
    const opened = await manager.open({ kind: "file", name: "longitude.tif", bytes: writeArrayBuffer(Float32Array.of(11, 22, 33, 44), {
      width: 2, height: 2, GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326,
      ModelPixelScale: [scale, 1, 0], ModelTiepoint: [0, 0, 0, west, 1, 0],
    }) });
    const longitude = west === 0 ? -90 : -175;
    assert.equal((await manager.probe(opened.fieldId, { longitude, latitude: 0.5 })).value, 22);
    const tile = await manager.read(opened.fieldId, { bounds: west === 0 ? [-180, -1, 180, 1] : [170, -1, 180, 1], width: 5, height: 3 });
    assert.ok(tile.kind === "scalar" && tile.mask.every(value => value === 1));
    if (west === 170) assert.equal(tile.values[0], 11);
    await manager.close(opened.fieldId);
  }
});

void test("periodic PixelIsPoint rasters interpolate across the source seam with and without duplicate endpoints", async () => {
  const manager = new ScientificFieldManager();
  for (const dx of [90, 120]) {
    const row = [11, 22, 33, dx === 120 ? 11 : 44];
    const opened = await manager.open({ kind: "file", name: "periodic.tif", bytes: writeArrayBuffer(Float32Array.from([...row, ...row]), {
      width: 4, height: 2, GTRasterTypeGeoKey: 2, GeographicTypeGeoKey: 4326,
      ModelPixelScale: [dx, 1, 0], ModelTiepoint: [0, 0, 0, 0, 1, 0],
    }) });
    assert.equal((await manager.probe(opened.fieldId, { longitude: -1, latitude: 1 })).value, 11);
    const tile = await manager.read(opened.fieldId, { bounds: [-2, 0, -1, 1], width: 2, height: 2 });
    assert.ok(tile.kind === "scalar" && tile.mask.every(value => value === 1));
    const expected = dx === 90 ? 11 + 33 * 1.25 / 90 : 11 + 22 * 1.25 / 120;
    assert.ok(Math.abs(tile.values[1] - expected) < 0.0001);
    await manager.close(opened.fieldId);
  }
});

void test("Zarr windows share bounded encoded chunks and isolate overlapping reads", async () => {
  const requests: string[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(url => {
    const key = new URL(url instanceof Request ? url.url : url).pathname.replace("/fixture.zarr/", "");
    requests.push(key);
    const body = zarrObjects.get(key);
    return Promise.resolve(new Response(body ? Uint8Array.from(body) : null, { status: body ? 200 : 404 }));
  });
  try {
    const dataset = await openField({ kind: "url", url: "https://example.test/fixture.zarr/" });
    const variableId = dataset.metadata.variables.find(variable => variable.name === "air_temperature")?.id;
    const request: FieldReadRequest = { bounds: [-120, 34.5, 0, 35.5], height: 2, width: 3, variableId };
    const [first, second] = await Promise.all([dataset.read({ ...request, indices: { time: 0 } }, 1),
      dataset.read({ ...request, indices: { time: 1 } }, 2)]);
    assert.ok(first.kind === "scalar" && second.kind === "scalar");
    assert.ok(Math.abs(first.values[0] - (280 + 3 * 0.75 + 1 / 3)) < 0.0001);
    assert.ok(Math.abs(second.values[0] - (286 + 3 * 0.75 + 1 / 3)) < 0.0001);
    await dataset.read({ ...request, indices: { time: 0 } }, 3);
    assert.equal(requests.filter(key => key === "air_temperature/0.0.0.0").length, 1);
    await assert.rejects(dataset.read({ ...request, bounds: [1, -1, 2, 1] }, 4), /interpolation-aware window/u);
    await assert.rejects(dataset.read({ ...request, bounds: [-80, 34.5, 0, 35.5] }, 4), /interpolation-aware window/u);
    dataset.close();
    await assert.rejects(dataset.read(request, 5));
  } finally { fetch.mockRestore(); }
});

void test("bounded responses validate declared lengths and allow decoded HTTP bodies", async () => {
  const body = Uint8Array.of(1, 2, 3);
  assert.deepEqual([...await readBoundedResponse(new Response(body, { headers: { "content-length": "3" } }))], [1, 2, 3]);
  await assert.rejects(readBoundedResponse(new Response(body, { headers: { "content-length": "4" } })), /ended before/u);
  await assert.rejects(readBoundedResponse(new Response(body, { headers: { "content-length": "2" } })), /exceeded its declared/u);
  assert.deepEqual([...await readBoundedResponse(new Response(body,
    { headers: { "content-length": "2", "content-encoding": "gzip" } }))], [1, 2, 3]);
  let cancelled = false;
  const response = new Response(new ReadableStream({ cancel: () => { cancelled = true; } }), { headers: { "content-length": "4" } });
  await assert.rejects(readBoundedResponse(response, 3), /3 bytes/u);
  assert.equal(cancelled, true);
});

void test("a missing HEAD length uses one bounded full response and scientific requests bypass HTTP storage", async () => {
  const methods: string[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((_url, options) => {
    assert.equal(options?.cache, "no-store");
    methods.push(options?.method ?? "GET");
    return Promise.resolve(options?.method === "HEAD" ? new Response(null)
      : new Response(Uint8Array.of(1, 2, 3), { headers: { "content-length": "3" } }));
  });
  try {
    const source = await openByteSource({ kind: "url", url: "https://example.test/dynamic.nc" });
    assert.equal(source.size, 3);
    assert.deepEqual([...await source.readAll()], [1, 2, 3]);
    assert.deepEqual(methods, ["HEAD", "GET"]);
  } finally { fetch.mockRestore(); }
});

void test("remote TIFFs without range support use one bounded transient file", async () => {
  const bytes = writeArrayBuffer(Float32Array.of(1, 2, 3, 4), { width: 2, height: 2,
    GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326, ModelPixelScale: [1, 1, 0], ModelTiepoint: [0, 0, 0, 0, 2, 0] });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((_url, options) => {
    assert.equal(options?.cache, "no-store");
    return Promise.resolve(new Response(bytes, { headers: { "content-length": String(bytes.byteLength) } }));
  });
  try {
    const dataset = await openField({ kind: "url", url: "https://example.test/full.tif" });
    assert.equal((await dataset.probe?.({ longitude: 0.5, latitude: 1.5 }))?.value, 1);
    assert.equal((await dataset.probe?.({ longitude: 1.5, latitude: 0.5 }))?.value, 4);
    assert.equal(fetch.mock.calls.length, 1);
    dataset.close();
  } finally { fetch.mockRestore(); }
});

void test("projected and rotated GeoTIFFs use explicit coordinate mappers", async () => {
  const projected = writeArrayBuffer(Float32Array.from({ length: 9 }, (_, index) => index), {
    width: 3, height: 3, GTRasterTypeGeoKey: 1, GTModelTypeGeoKey: 1, ProjectedCSTypeGeoKey: 3857, GeographicTypeGeoKey: 4326,
    ModelPixelScale: [74_213, 74_217, 0], ModelTiepoint: [0, 0, 0, -111_319.5, 111_325.1, 0],
  });
  const dataset = await openField({ bytes: projected, kind: "file", name: "mercator.tif" });
  assert.equal(dataset.metadata.topology.crs, "EPSG:3857");
  const scalar = await dataset.read({ bounds: [-0.5, -0.5, 0.5, 0.5], height: 3, kind: "scalar", width: 3 }, 1);
  assert.ok(scalar.kind === "scalar" && scalar.mask.every(value => value === 1));
  assert.ok(scalar.kind === "scalar" && Math.abs((scalar.values[4] ?? 0) - 4) < 0.01);
  dataset.close();

  const utm = writeArrayBuffer(Float32Array.of(1, 2, 3, 4), {
    width: 2, height: 2, GTRasterTypeGeoKey: 1, ProjectedCSTypeGeoKey: 32630,
    ModelPixelScale: [10_000, 10_000, 0], ModelTiepoint: [0, 0, 0, 490_000, 10_000, 0],
  });
  const utmDataset = await openField({ bytes: utm, kind: "file", name: "utm.tif" });
  assert.equal(utmDataset.metadata.topology.crs, "EPSG:32630");
  utmDataset.close();

  const unresolved = writeArrayBuffer(Float32Array.of(1, 2, 3, 4), {
    width: 2, height: 2, GTRasterTypeGeoKey: 1, GTModelTypeGeoKey: 1, GeographicTypeGeoKey: 4326,
    ModelPixelScale: [1, 1, 0], ModelTiepoint: [0, 0, 0, 0, 2, 0],
  });
  await assert.rejects(openField({ bytes: unresolved, kind: "file", name: "unresolved-projection.tif" }), /must declare an EPSG/u);

  const rotated = writeArrayBuffer(Float32Array.of(0, 1, 2, 3), {
    width: 2, height: 2, GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326,
    ModelTransformation: [1, 0.25, 0, -1, 0.2, -1, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1],
  });
  const affine = await openField({ bytes: rotated, kind: "file", name: "rotated.tif" });
  assert.equal(affine.metadata.topology.kind, "affine");
  affine.close();
});

void test("GeoTIFF native inspection and raster masks agree for decimal Float32 NoData", async () => {
  const bytes = writeArrayBuffer(Float32Array.of(1, 2, 9.96921e36, 4), {
    width: 2, height: 2, GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326, GDAL_NODATA: "9.96921e36",
    ModelPixelScale: [1, 1, 0], ModelTiepoint: [0, 0, 0, 0, 2, 0],
  });
  const dataset = await openField({ bytes, kind: "file", name: "missing.tif" });
  try {
    assert.equal((await dataset.probe?.({ longitude: 0.5, latitude: 0.5 }))?.value, null);
    const result = await dataset.read({ bounds: [0, 0, 2, 2], width: 2, height: 2, resampling: "nearest" }, 1);
    assert.ok(result.kind === "scalar");
    assert.deepEqual([...result.mask], [1, 1, 0, 1]);
    assert.equal(result.max, 4);
  } finally { dataset.close(); }
});

void test("integer NoData is checked before Float32 conversion, including periodic seam samples", async () => {
  for (const global of [false, true]) {
    const bytes = writeArrayBuffer(Uint32Array.of(1, 2, 4294967294, 4294967295), {
      width: 2, height: 2, BitsPerSample: [32], SampleFormat: [1], GDAL_NODATA: "4294967295", GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326,
      ModelPixelScale: global ? [180, 90, 0] : [1, 1, 0], ModelTiepoint: [0, 0, 0, global ? -180 : 0, global ? 90 : 2, 0],
    });
    const dataset = await openField({ bytes, kind: "file", name: "integer-missing.tif" });
    try {
      const result = await dataset.read({ bounds: global ? [-180, -90, 180, 90] : [0, 0, 2, 2], width: 2, height: 2, resampling: "nearest" }, 1);
      assert.ok(result.kind === "scalar");
      assert.deepEqual([...result.mask], [1, 1, 1, 0]);
      assert.equal(result.values[2], Math.fround(4294967294));
      assert.equal((await dataset.probe?.({ longitude: global ? -90 : 0.5, latitude: global ? -45 : 0.5 }))?.value, 4294967294);
      if (global) {
        const seam = await dataset.read({ bounds: [170, -46, 180, -44], width: 2, height: 2 }, 2);
        assert.ok(seam.kind === "scalar" && seam.mask.every(value => value === 0));
      }
    } finally { dataset.close(); }
  }
});

void test("GeoTIFF declarations reject incompatible projected, geographic and geocentric models", async () => {
  for (const keys of [{ GTModelTypeGeoKey: 1, ProjectedCSTypeGeoKey: 4326, GeographicTypeGeoKey: 4326 },
    { GTModelTypeGeoKey: 3, GeographicTypeGeoKey: 4326 },
    { GTModelTypeGeoKey: 2, ProjectedCSTypeGeoKey: 3857, GeographicTypeGeoKey: 4326 },
    { GTModelTypeGeoKey: 2, GeographicTypeGeoKey: 3857 }]) {
    const bytes = writeArrayBuffer(Float32Array.of(1, 2, 3, 4), { ...keys, width: 2, height: 2, GTRasterTypeGeoKey: 1,
      ModelPixelScale: [1, 1, 0], ModelTiepoint: [0, 0, 0, 0, 2, 0] });
    await assert.rejects(openField({ bytes, kind: "file", name: "inconsistent.tif" }), /GeoTIFF/u);
  }
});

void test("CF atmospheric and ocean fields share time, scalar, and vertical-section contracts", async () => {
  const dataset = await openField({ bytes: Uint8Array.from(atmosphereOceanFixture()).buffer, kind: "file", name: "circulation.nc" });
  const variable = (name: string): string => {
    const id = dataset.metadata.variables.find(candidate => candidate.name === name)?.id;
    assert.ok(id, `Missing ${name}.`);
    return id;
  };
  const temperature = variable("air_temperature");
  const pressure = dataset.metadata.variables.find(candidate => candidate.id === temperature)?.axes
    .find(axis => axis.role === "vertical");
  assert.deepEqual(pressure?.coordinates, [1000, 700, 300]);
  assert.equal(pressure?.positive, "down");
  const inspected = await dataset.probe?.({ longitude: -35, latitude: 40, variableId: temperature,
    indices: { pressure: 1, time: 1 } });
  assert.ok(inspected?.value !== null && inspected?.value !== undefined
    && Math.abs(inspected.value - (289 - 40 * 0.55 - 7 + 1.5 + 2 * Math.cos(-35 * Math.PI / 180))) < 0.0001);
  assert.equal(inspected.units, "K");
  const section = await dataset.read({ bounds: [-83.5, 34, -1, 36], indices: { time: 1 }, kind: "section", variableId: temperature }, 1);
  assert.equal(section.kind, "section");
  assert.deepEqual(section.kind === "section" ? Array.from(section.y) : [], [1000, 700, 300]);
  assert.ok(section.kind === "section" && Math.abs((section.values[0] ?? 0) - 272.0076) < 0.001,
    "The section should select the nearest source latitude to 35°N.");
  for (const [name, expected] of [["eastward_sea_water_velocity", [0, 500]],
    ["air_temperature_on_height", [0, 5000]]] as const) {
    const vertical = await dataset.read({
      bounds: [-83.5, 34, -1, 36], indices: { time: 1 }, kind: "section", variableId: variable(name),
    }, 1);
    assert.deepEqual(vertical.kind === "section" ? Array.from(vertical.y) : [], expected);
  }

  for (const name of ["eastward_wind", "northward_wind",
    "eastward_sea_water_velocity", "northward_sea_water_velocity"] as const) {
    const scalar = await dataset.read({
      bounds: [-100, -40, 20, 70], height: 12, indices: { time: 1 }, kind: "scalar",
      variableId: variable(name), width: 24,
    }, 2);
    assert.equal(scalar.kind, "scalar");
    assert.ok(scalar.kind === "scalar" && scalar.mask.some(value => value === 1));
  }
  const contours = await dataset.read({ bounds: [-100, -40, 20, 70], height: 24, kind: "contours",
    variableId: temperature, width: 48 }, 3);
  assert.ok(contours.kind === "lines" && contours.positions.length > 0);
  await assert.rejects(dataset.read({ kind: "vector", variableId: variable("eastward_wind"),
    vectorVariableId: variable("northward_wind") }, 4), /deferred until Fieldglass exposes their component frame/u);
  dataset.close();
});

void test("fractional time reads use two bracketing slices and retain at most one prefetch", async () => {
  const manager = new ScientificFieldManager();
  const opened = await manager.open({
    bytes: Uint8Array.from(atmosphereOceanFixture()).buffer, kind: "file", name: "time-window.nc",
  });
  const variableId = opened.metadata.variables.find(variable => variable.name === "air_temperature")?.id;
  assert.ok(variableId);
  const request: FieldReadRequest = { bounds: [-20, -10, 20, 10], height: 2, kind: "scalar", variableId, width: 3 };
  const first = await manager.read(opened.fieldId, { ...request, indices: { time: 0 } });
  const second = await manager.read(opened.fieldId, { ...request, indices: { time: 1 } });
  const middle = await manager.read(opened.fieldId, { ...request, indices: { time: 0.5 } });
  assert.ok(first.kind === "scalar" && second.kind === "scalar" && middle.kind === "scalar");
  if (first.kind === "scalar" && second.kind === "scalar" && middle.kind === "scalar") {
    const index = middle.mask.findIndex(value => value === 1);
    assert.ok(index >= 0);
    assert.ok(Math.abs((middle.values[index] ?? 0) - ((first.values[index] ?? 0) + (second.values[index] ?? 0)) / 2) < 1e-5);
  }
  await new Promise(resolve => setTimeout(resolve, 10));
  const cache = (manager as unknown as { cache: { size: number } }).cache;
  assert.ok(cache.size <= 3);
  await assert.rejects(manager.read(opened.fieldId, { ...request, indices: { time: 2 } }), /outside dimension time/u);
  await manager.close(opened.fieldId);
});

void test("CF curvilinear fields decode and sample through the production adapter", async () => {
  const dataset = await openField({ bytes: Uint8Array.from(curvilinearVectorFixture()).buffer, kind: "file", name: "curvilinear.nc" });
  const [u, v] = ["u", "v"].map(name => dataset.metadata.variables.find(variable => variable.name === name)?.id);
  assert.ok(u && v);
  const first = await dataset.read({ bounds: [-30, -20, 30, 20], height: 3, indices: { time: 0 }, kind: "scalar",
    variableId: u, width: 4 }, 1);
  const second = await dataset.read({ bounds: [-30, -20, 30, 20], height: 3, indices: { time: 1 }, kind: "scalar",
    variableId: u, width: 4 }, 2);
  assert.equal(first.kind, "scalar");
  assert.equal(second.kind, "scalar");
  assert.ok(first.kind === "scalar" && first.mask.some(value => value === 1));
  assert.ok(first.kind === "scalar" && second.kind === "scalar"
    && second.values.some((value, index) => first.mask[index] === 1 && Math.abs(value - (first.values[index] ?? value)) > 9));
  await assert.rejects(dataset.read({ bounds: [-30, -20, 30, 20], height: 3, kind: "vector",
    variableId: u, vectorVariableId: v, width: 4 }, 3), /deferred until Fieldglass exposes their component frame/u);
  dataset.close();
});

void test("CF staggered component scalars interpolate independently onto one output grid", async () => {
  const dataset = await openField({ bytes: Uint8Array.from(staggeredVectorFixture()).buffer, kind: "file", name: "staggered.nc" });
  const [u, v] = ["u", "v"].map(name => dataset.metadata.variables.find(variable => variable.name === name)?.id);
  assert.ok(u && v);
  const east = await dataset.read({ bounds: [-20, -10, 20, 10], height: 2, kind: "scalar", variableId: u, width: 3 }, 1);
  const north = await dataset.read({ bounds: [-20, -10, 20, 10], height: 2, kind: "scalar", variableId: v, width: 3 }, 1);
  assert.ok(east.kind === "scalar" && east.mask.every(value => value === 1));
  assert.ok(north.kind === "scalar" && north.mask.every(value => value === 1));
  assert.deepEqual(Array.from(east.values, Math.round), [-13, 0, 13, -13, 0, 13]);
  assert.deepEqual(Array.from(north.values, Math.round), [5, 5, 5, -5, -5, -5]);
  await assert.rejects(dataset.read({ kind: "vector", variableId: u, vectorVariableId: v }, 2),
    /deferred until Fieldglass exposes their component frame/u);
  dataset.close();
});

void test("GeoTIFF and CF rasters register values and contours at the same pixel centers", async () => {
  const manager = new ScientificFieldManager();
  const tiff = await manager.open({ kind: "file", name: "linear.tif", bytes: writeArrayBuffer(Float32Array.of(-30, -10, 10, 30, -30, -10, 10, 30), {
    width: 4, height: 2, GTRasterTypeGeoKey: 2, GeographicTypeGeoKey: 4326,
    ModelPixelScale: [20, 20, 0], ModelTiepoint: [0, 0, 0, -30, 10, 0],
  }) });
  const cf = await manager.open({ kind: "file", name: "linear.nc", bytes: Uint8Array.from(staggeredVectorFixture()).buffer });
  const request: FieldReadRequest = { bounds: [-20, -10, 20, 10], width: 3, height: 2 };
  const cfVariable = cf.metadata.variables.find(variable => variable.name === "u")?.id;
  for (const [field, variableId] of [[tiff, "0"], [cf, cfVariable]] as const) {
    const tile = await manager.read(field.fieldId, { ...request, variableId });
    assert.ok(tile.kind === "scalar");
    assert.deepEqual(tile.topology, rasterTopology(request.bounds!, 3, 2));
    for (let index = 0; index < tile.values.length; index++) {
      const longitude = -20 + (index % 3 + 0.5) * 40 / 3;
      assert.ok(Math.abs(tile.values[index] - longitude) < 0.00001);
    }
    assert.ok(Math.abs(scalarAt(tile, -20, 10)! + 40 / 3) < 0.00001);
    assert.equal(scalarAt(tile, -21, 10), undefined);
    const contour = contoursFromRaster(tile, [5]);
    assert.equal(contour.positions.length, 4);
    assert.deepEqual([...contour.positions], [5, 5, 5, -5]);
    const nearest = await manager.read(field.fieldId, { ...request, variableId, resampling: "nearest" });
    assert.ok(nearest.kind === "scalar");
    assert.deepEqual([...nearest.values], [-10, 10, 10, -10, 10, 10]);
    await manager.close(field.fieldId);
  }
});

void test("uneven CF and Zarr axes are refused before rendering or native inspection", async () => {
  const bytes = netcdfFixture({ lat: 2, lon: 3 }, [
    { name: "lat", dimensions: ["lat"], attributes: { units: "degrees_north" }, values: [34.5, 35.5] },
    { name: "lon", dimensions: ["lon"], attributes: { units: "degrees_east" }, values: [-120, -40, 0] },
    { name: "value", dimensions: ["lat", "lon"], values: [280, 281, 282, 283, 284, 285] },
  ]);
  const cf = await openField({ kind: "file", name: "uneven.nc", bytes: Uint8Array.from(bytes).buffer });
  await assert.rejects(cf.read({ width: 3, height: 2 }, 1), /Unevenly spaced geographic axes/u);
  await assert.rejects(cf.probe!({ longitude: -100, latitude: 35.25 }), /Unevenly spaced geographic axes/u);
  cf.close();
  const objects = new Map(zarrObjects);
  const longitudes = Buffer.alloc(12);
  [-120, -40, 0].forEach((value, index) => longitudes.writeFloatLE(value, index * 4));
  objects.set("lon/0", longitudes);
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(url => {
    const key = new URL(url instanceof Request ? url.url : url).pathname.replace("/uneven.zarr/", "");
    const body = objects.get(key);
    return Promise.resolve(new Response(body ? Uint8Array.from(body) : null, { status: body ? 200 : 404 }));
  });
  try {
    const zarr = await openField({ kind: "url", url: "https://example.test/uneven.zarr/" });
    await assert.rejects(zarr.read({ bounds: [-120, 34.5, 0, 35.5], width: 3, height: 2 }, 1), /Unevenly spaced geographic axes/u);
    zarr.close();
  } finally { fetch.mockRestore(); }
});

void test("Fieldglass refuses single-row display warps while retaining native probes", async () => {
  const cf = await openField({ kind: "file", name: "linear.nc", bytes: Uint8Array.from(staggeredVectorFixture()).buffer });
  await assert.rejects(cf.read({ bounds: [-20, -10, 20, 10], width: 3, height: 1 }, 1), /at least two rows and columns/u);
  assert.equal((await cf.probe!({ longitude: -10, latitude: 10 })).value, -10);
  cf.close();
});

void test("format-preserving contour and point fixtures decode through the same contract", async () => {
  await assert.rejects(openField({ bytes: shapefileZip(false), kind: "file", name: "ambiguous-contours.zip" }),
    /needs a matching \.prj coordinate system/u);
  const shapes = await openField({ bytes: shapefileZip(), kind: "file", name: "contours.zip" });
  const lines = await shapes.read({ kind: "features" }, 1);
  assert.equal(lines.kind, "lines");
  assert.equal(lines.kind === "lines" ? lines.positions.length : 0, 4);

  const las = await openField({ bytes: lasFixture(), kind: "file", name: "points.las" });
  const points = await las.read({ kind: "points" }, 1);
  assert.equal(points.kind, "points");
  assert.deepEqual(points.kind === "points" ? Array.from(points.positions) : [], [10, 20, 30]);

  const laz = await openField({ bytes: lazFixture(), kind: "file", name: "point.laz" });
  const compressed = await laz.read({ kind: "points" }, 1);
  assert.equal(compressed.kind === "points" ? compressed.positions.length : -1, 3);
  assert.ok(compressed.kind === "points" && compressed.positions.every(Number.isFinite));

  const copc = await openField({ bytes: copcFixture(), kind: "file", name: "point.copc.laz" });
  const ranged = await copc.read({ kind: "points" }, 1);
  assert.equal(ranged.kind === "points" ? ranged.positions.length : -1, 3);
  assert.ok(ranged.kind === "points" && ranged.positions.every(Number.isFinite));

  const bytes = new Uint8Array(copcFixture());
  const reads: [number, number][] = [];
  let readAll = false;
  const source: ByteSource = {
    name: "ranged.copc.laz", size: bytes.length,
    read: (offset, length) => {
      reads.push([offset, length]);
      return Promise.resolve(bytes.slice(offset, offset + length));
    },
    readAll: () => {
      readAll = true;
      return Promise.resolve(bytes.slice());
    },
  };
  const streamed = await CopcDataset.open(source);
  assert.equal((await streamed.read({ kind: "points" }, 1)).kind, "points");
  assert.equal(readAll, false);
  assert.ok(reads.some(([offset, length]) => offset > 0 && length < bytes.length));
  streamed.close();
  copc.close();
  laz.close();
  las.close();
  shapes.close();
});

void test("local input validation and cancellation occur before decoding", async () => {
  await assert.rejects(openField({ bytes: new ArrayBuffer(MAX_LOCAL_FILE_BYTES + 1), kind: "file", name: "too-large.nc" }),
    /100 MB/u);
  const abort = new AbortController();
  abort.abort(new Error("cancelled"));
  await assert.rejects(openField({ bytes: new ArrayBuffer(4), kind: "file", name: "cancel.geojson" }, abort.signal),
    /cancelled/u);
});

void test("local decoders consume the transferred file buffer without another full-file copy", async () => {
  const bytes = new ArrayBuffer(16);
  const source = await openByteSource({ bytes, kind: "file", name: "local.nc" });
  assert.equal((await source.readAll()).buffer, bytes);
});

void test("remote byte sources fall back to one bounded full fetch", async () => {
  const originalFetch = globalThis.fetch;
  const methods: string[] = [];
  const bytes = new TextEncoder().encode("bounded scientific data");
  globalThis.fetch = (_input, init) => {
    methods.push(init?.method ?? "GET");
    return Promise.resolve(init?.method === "HEAD"
      ? new Response(null, { headers: { "content-length": String(bytes.byteLength) } })
      : new Response(bytes, { headers: { "content-length": String(bytes.byteLength) } }));
  };
  try {
    const source = await openByteSource({ kind: "url", url: "https://example.test/field.nc" });
    assert.deepEqual(Array.from(await source.read(8, 10)), Array.from(bytes.slice(8, 18)));
    assert.equal((await source.readAll()).byteLength, bytes.byteLength);
    assert.deepEqual(methods, ["HEAD", "GET"]);
    await assert.rejects(readBoundedResponse(new Response(Uint8Array.of(1, 2, 3)), 2, "Fixture"), /2 bytes/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

void test("scientific views depend on shared batches, not format decoders, and data is never persisted", async () => {
  const views = ["flat-map.ts", "globe.ts", "cross-section.ts"];
  for (const file of views) {
    const source = await readFile(new URL(`../src/views/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /fieldglass|shpjs|\bcopc\b|from "geotiff"/u);
    assert.doesNotMatch(source, /\.nc\b|\.zarr\b|\.tiff?\b|\.la[sz]\b|\.shp\b/u);
    assert.doesNotMatch(source, /setSnow|SnowDataset|CoverageFrame/u);
    assert.match(source, /FieldLayer/u);
  }
  const controller = await readFile(new URL("../src/ui/scientific-layer.ts", import.meta.url), "utf8");
  assert.doesNotMatch(controller, /metadata\.format|geojson|shapefile|\bcopc\b|\blas\b|\blaz\b|netcdf|zarr|geotiff/u);
  assert.match(controller, /metadata\.defaultKind/u);
  const worker = await readFile(new URL("../src/data/worker.ts", import.meta.url), "utf8");
  assert.match(worker, /ScientificFieldManager/u);
  assert.doesNotMatch(worker, /FieldglassDataset|GeoTiffFieldDataset|LasDataset/u);
  const decoderFiles = ["fieldglass.ts", "features.ts", "geotiff.ts", "points.ts"];
  const decoders = await Promise.all(decoderFiles
    .map(file => readFile(new URL(`../src/fields/${file}`, import.meta.url), "utf8")));
  for (const source of decoders) {
    assert.match(source, /type FieldDataset/u);
    assert.match(source, /implements FieldDataset|Promise<FieldDataset>/u);
    assert.doesNotMatch(source, /src\/views|\.\.\/views|scientific-layer/u);
  }
  const fields = await Promise.all([...decoderFiles, "open.ts", "sources.ts"]
    .map(file => readFile(new URL(`../src/fields/${file}`, import.meta.url), "utf8")));
  assert.doesNotMatch(fields.join("\n"), /indexedDB|localStorage|CacheStorage|caches\./u);
  const serviceWorker = await readFile(new URL("../src/service-worker.ts", import.meta.url), "utf8");
  assert.doesNotMatch(serviceWorker, /DATA_CACHE|rangeCacheKey|partialResponse/u);
});

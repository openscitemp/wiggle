import assert from "node:assert/strict";
import { writeArrayBuffer } from "geotiff";
import { afterEach, test, vi } from "vitest";
import { ImageServiceDataset } from "../src/fields/image-service.ts";
import { FieldError, MAX_LOCAL_FILE_BYTES } from "../src/fields/protocols.ts";

const source = "https://example.test/Science/ImageServer?f=pjson";
const metadata = { multidimensionalInfo: { variables: [{ name: "temperature", unit: "C", attributes: { _FillValue: -999 },
  dimensions: [{ name: "month", unit: "", values: [1, 7, 13] }] }] } };
const requests: URL[] = [];
let shifted = false;
let huge = false;
let fill = -999;
let nativeValue = "7.25";
let projected = false;
let tagged = false;
function setup() {
  requests.length = 0;
  shifted = false;
  huge = false;
  fill = -999;
  nativeValue = "7.25";
  projected = false;
  tagged = false;
  vi.stubGlobal("fetch", vi.fn((value: string | URL, options?: RequestInit) => {
    const url = new URL(String(value));
    requests.push(url);
    assert.equal(options?.cache, "no-store");
    assert.equal(options?.credentials, "omit");
    if (url.pathname.endsWith("multidimensionalInfo")) return Promise.resolve(Response.json({ multidimensionalInfo: { variables:
      metadata.multidimensionalInfo.variables.map(variable => ({ ...variable, attributes: tagged ? {} : { _FillValue: fill } })) } }));
    const rule = JSON.parse(url.searchParams.get("mosaicRule")!) as { multidimensionalDefinition: { values: number[] }[] };
    assert.equal(rule.multidimensionalDefinition[0].values[0], 7);
    if (url.pathname.endsWith("getSamples")) return Promise.resolve(Response.json({ samples: [{ value: nativeValue }] }));
    assert.equal(url.searchParams.get("adjustAspectRatio"), "false");
    if (huge) return Promise.resolve(new Response(new Uint8Array(), { headers: { "content-length": String(MAX_LOCAL_FILE_BYTES + 1) } }));
    const bytes = writeArrayBuffer(Float32Array.of(1, 2, fill, 4), { width: 2, height: 2,
      GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326, ModelPixelScale: [1, 1, 0],
      ...(projected ? { GTModelTypeGeoKey: 1, ProjectedCSTypeGeoKey: 3857 } : {}),
      ...(tagged ? { GDAL_NODATA: String(fill) } : {}),
      ModelTiepoint: [0, 0, 0, shifted ? 1 : 0, 2, 0] });
    return Promise.resolve(new Response(bytes, { headers: { "content-type": "image/tiff" } }));
  }));
}
afterEach(() => vi.unstubAllGlobals());

void test("scientific image service preserves declared slices, native values, units, geometry and missing values", async () => {
  setup();
  const dataset = await ImageServiceDataset.open(source);
  assert.equal(requests[0].pathname, "/Science/ImageServer/multidimensionalInfo");
  assert.deepEqual(dataset.metadata.variables[0].axes[0].coordinates, [1, 7, 13]);
  const selection = { variableId: "temperature", indices: { month: 1 } };
  assert.deepEqual(await dataset.probe({ ...selection, longitude: 0.5, latitude: 1.5 }), { value: 7.25, units: "C" });
  const result = await dataset.read({ ...selection, bounds: [0, 0, 2, 2], width: 2, height: 2 }, 9);
  assert.ok(result.kind === "scalar");
  assert.deepEqual([...result.mask], [1, 1, 0, 1]);
  assert.ok(Number.isNaN(result.values[2]));
  assert.equal(result.min, 1);
  assert.equal(result.max, 4);
  assert.equal(result.units, "C");
  assert.deepEqual(result.topology, { affine: [0.5, 1.5, 1, -1], crs: "EPSG:4326", height: 2, kind: "regular", width: 2 });
  assert.equal(result.generation, 9);
  const contour = await dataset.read({ ...selection, bounds: [0, 0, 2, 2], width: 2, height: 2, kind: "contours", contourLevels: [2] }, 10);
  assert.equal(contour.kind, "lines");
  const before = requests.length;
  await assert.rejects(dataset.read({ ...selection, indices: { month: 0.5 } }, 11), /Invalid image service month/u);
  await assert.rejects(dataset.read({ ...selection, indices: { other: 0 } }, 11), /Unknown image service slice/u);
  await assert.rejects(dataset.read({ ...selection, width: 4096, height: 4096 }, 11), /4,194,304/u);
  assert.equal(requests.length, before);
  dataset.close();
});

void test("image service Float32 missing markers stay masked and blank native samples are rejected", async () => {
  for (const useTag of [false, true]) {
    setup();
    fill = 9.96921e36;
    tagged = useTag;
    const dataset = await ImageServiceDataset.open(source);
    try {
      const result = await dataset.read({ bounds: [0, 0, 2, 2], width: 2, height: 2, indices: { month: 1 } }, 1);
      assert.ok(result.kind === "scalar");
      assert.deepEqual([...result.mask], [1, 1, 0, 1]);
      assert.ok(Number.isNaN(result.values[2]));
      assert.equal(result.max, 4);
      nativeValue = "   ";
      await assert.rejects(dataset.probe({ longitude: 0.5, latitude: 1.5, indices: { month: 1 } }), /invalid native value/u);
    } finally { dataset.close(); }
  }
});

void test("an image export with a projected CRS cannot masquerade as the requested degree grid", async () => {
  setup();
  projected = true;
  const dataset = await ImageServiceDataset.open(source);
  try {
    await assert.rejects(dataset.read({ bounds: [0, 0, 2, 2], width: 2, height: 2, indices: { month: 1 } }, 1),
      /does not match its requested geographic sample grid/u);
  } finally { dataset.close(); }
});

void test("an image service cannot substitute integer samples for its requested Float32 export", async () => {
  setup();
  const dataset = await ImageServiceDataset.open(source);
  const bytes = writeArrayBuffer(Uint32Array.of(1, 2, 4294967294, 4294967295), { width: 2, height: 2,
    SampleFormat: [1], BitsPerSample: [32], GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326,
    ModelPixelScale: [1, 1, 0], ModelTiepoint: [0, 0, 0, 0, 2, 0], GDAL_NODATA: "4294967295" });
  vi.stubGlobal("fetch", () => Promise.resolve(new Response(bytes)));
  try {
    await assert.rejects(dataset.read({ bounds: [0, 0, 2, 2], width: 2, height: 2, indices: { month: 1 } }, 1), /requested Float32/u);
  } finally { dataset.close(); }
});

void test("image services reject altered grids and oversized responses before publishing data", async () => {
  setup();
  const dataset = await ImageServiceDataset.open(source);
  const request = { bounds: [0, 0, 2, 2] as [number, number, number, number], width: 2, height: 2, indices: { month: 1 } };
  shifted = true;
  await assert.rejects(dataset.read(request, 1), /does not match its requested geographic sample grid/u);
  huge = true;
  await assert.rejects(dataset.read(request, 2), (error: unknown) => error instanceof FieldError && error.code === "size-limit");
  dataset.close();
});

void test("image service metadata rejects malformed or ambiguous source contracts", async () => {
  for (const doc of [null, {}, { multidimensionalInfo: { variables: [null] } },
    { multidimensionalInfo: { variables: [{ ...metadata.multidimensionalInfo.variables[0], unit: 4 }] } },
    { multidimensionalInfo: { variables: [...metadata.multidimensionalInfo.variables, ...metadata.multidimensionalInfo.variables] } }]) {
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json(doc)));
    await assert.rejects(ImageServiceDataset.open(source), (error: unknown) => error instanceof FieldError && error.code === "invalid-metadata");
  }
});

void test("closing an image service cancels pending requests and prevents later reads", async () => {
  setup();
  const dataset = await ImageServiceDataset.open(source);
  const gate = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", () => gate.promise);
  const pending = dataset.probe({ longitude: 0, latitude: 0 });
  dataset.close();
  gate.resolve(Response.json({ samples: [{ value: "10" }] }));
  await assert.rejects(pending);
  await assert.rejects(dataset.read({}, 1));
});

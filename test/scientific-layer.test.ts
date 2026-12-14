import assert from "node:assert/strict";
import { test } from "vitest";
import type { FieldMetadata, FieldVariable, ScientificFieldService, ScalarTile } from "../src/fields/protocols.ts";
import { axisText, fieldReading, fieldRequest, nativeSize, openLayer, sharedScalarRange } from "../src/ui/scientific-layer.ts";

const variable: FieldVariable = {
  name: "Temperature", kind: "scalar", id: "T",
  axes: [
    { name: "time", role: "time", length: 2 },
    { name: "depth", role: "vertical", length: 2, coordinates: [10, 20], units: "m" },
    { name: "lat", role: "y", length: 20 },
    { name: "lon", role: "x", length: 40 },
  ],
};
const metadata: FieldMetadata = {
  id: "1", name: "Example", defaultKind: "scalar", format: "netcdf", provenance: [],
  variables: [variable], topology: { kind: "mesh", crs: "EPSG:4326" },
};

void test("layer requests preserve shared axes, omit unrelated dimensions and use only supplied coordinates", () => {
  const controls = { variable, indices: { time: 1, depth: 3, member: 2 }, contours: true };
  const request = fieldRequest(metadata, "flat", controls);
  assert.deepEqual(request.indices, { time: 1, depth: 1 });
  assert.equal(request.kind, "contours");
  assert.equal(fieldRequest(metadata, "section", controls).kind, "section");
  assert.deepEqual(fieldRequest(metadata, "globe", controls).indices, request.indices);
  assert.equal(controls.indices.depth, 3);
  assert.equal(axisText(variable.axes[0], 1), "Index 1");
  assert.equal(axisText(variable.axes[1], 1), "20 m");
  assert.match(nativeSize(metadata, variable), /40×20 native/u);
  assert.equal(fieldRequest({ ...metadata, defaultKind: "points" }, "flat", controls).kind, "points");
  assert.equal(fieldRequest({ ...metadata, defaultKind: "features" }, "globe", controls).kind, "features");
});

void test("native readings preserve small scientific values and missing data", () => {
  assert.equal(fieldReading({ value: 0.0000123456789, units: "m" }), "0.000012345679 m");
  assert.equal(fieldReading({ value: null }), "No data at this location");
});

void test("date-line raster parts share one scientific color range without no-data changing it", () => {
  const tile: ScalarTile = { bounds: [170, -1, 180, 1], generation: 1, width: 2, height: 1, kind: "scalar",
    topology: metadata.topology, min: 10, max: 20, values: Float32Array.of(10, 20), mask: Uint8Array.of(1, 1) };
  const second = { ...tile, min: 100, max: 200, values: Float32Array.of(100, 200) };
  const empty = { ...tile, min: 0, max: 0, mask: Uint8Array.of(0, 0) };
  const result = sharedScalarRange([tile, second, empty]);
  assert.ok(result.every(batch => batch.kind === "scalar" && batch.min === 10 && batch.max === 200));
  assert.equal(tile.max, 20);
  assert.equal(result[0].kind === "scalar" ? result[0].values : undefined, tile.values);
});

void test("late open results are closed on cancellation", async () => {
  const abort = new AbortController();
  const closed: number[] = [];
  const service: ScientificFieldService = {
    open: () => {
      abort.abort();
      return Promise.resolve({ fieldId: 7, metadata });
    },
    close: id => { closed.push(id); return Promise.resolve(); },
    read: () => Promise.reject(new Error("Unexpected read")),
    probe: () => Promise.reject(new Error("Unexpected probe")),
  };
  await assert.rejects(openLayer(service, new File(["example"], "local"), "", abort.signal), { name: "AbortError" });
  assert.deepEqual(closed, [7]);
});

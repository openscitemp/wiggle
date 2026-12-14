import assert from "node:assert/strict";
import { test } from "vitest";
import type { FieldLayer, FieldMetadata, FieldVariable, ScientificFieldService } from "../src/fields/protocols.ts";
import { axisText, fieldReading, fieldRequest, nativeSize, openLayer } from "../src/ui/scientific-layer.ts";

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

void test("field readings distinguish rendered resolution and missing values", () => {
  const layer: FieldLayer = { id: "1", metadata, batch: {
    kind: "scalar", width: 2, height: 1, min: 10, max: 10, units: "K", generation: 1, bounds: [0, 0, 2, 1],
    topology: { kind: "regular", width: 2, height: 1, affine: [0, 0, 1, 1], crs: "EPSG:4326" },
    values: Float32Array.of(10, 10), mask: Uint8Array.of(1, 0),
  } };
  assert.deepEqual(fieldReading(layer, { longitude: 0, latitude: 0 }), { name: "Example · 2×1 overview", value: "10 K" });
  assert.equal(fieldReading(layer, { longitude: 1, latitude: 0 })?.value, "No data at this location");
  assert.equal(fieldReading({ id: "1" }, { longitude: 0, latitude: 0 }), undefined);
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
  };
  await assert.rejects(openLayer(service, new File(["example"], "local"), "", abort.signal), { name: "AbortError" });
  assert.deepEqual(closed, [7]);
});

import assert from "node:assert/strict";
import { test } from "vitest";
import { writeArrayBuffer } from "geotiff";
import { createDataLoader } from "../src/data/index.ts";

void test("the public data API opens, reads and probes a raster without terrain, workers, DOM or a renderer", async () => {
  assert.equal(typeof document, "undefined");
  assert.equal(typeof Worker, "undefined");
  const loader = createDataLoader();
  const bytes = writeArrayBuffer(Float32Array.of(10, 20, 30, 40), {
    width: 2, height: 2, GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326,
    ModelPixelScale: [1, 1, 0], ModelTiepoint: [0, 0, 0, 0, 2, 0],
  });
  try {
    const { fieldId, metadata } = await loader.fields.open({ kind: "file", name: "analysis.tif", bytes });
    assert.equal(metadata.format, "geotiff");
    const result = await loader.fields.read(fieldId, { width: 2, height: 2 });
    assert.ok(result.kind === "scalar");
    assert.deepEqual([...result.values], [10, 20, 30, 40]);
    assert.equal((await loader.fields.probe(fieldId, { longitude: 0.5, latitude: 1.5 })).value, 10);
  } finally { await loader.dispose(); }
  await assert.rejects(loader.fields.read(1, {}), /disposed/u);
  await loader.dispose();
});

import assert from "node:assert/strict";
import { test } from "vitest";
import { createRasterAdapterFactory } from "../src/data/geotiff-adapter.ts";
import { axis } from "../src/domain/geo.ts";
import { terrainPyramid } from "./geotiff-pyramid-fixture.ts";

void test("a coarse terrain read uses the COG overview instead of downloading native raster blocks", async () => {
  const bytes = terrainPyramid();
  let downloaded = 0;
  let requests = 0;
  const adapter = createRasterAdapterFactory((_url, options) => {
    const range = new Headers(options?.headers).get("range");
    const match = /^bytes=(\d+)-(\d+)$/u.exec(range ?? "");
    assert.ok(match);
    const start = Number(match[1]);
    const end = Math.min(bytes.byteLength, Number(match[2]) + 1);
    downloaded += end - start;
    requests++;
    return Promise.resolve(new Response(bytes.slice(start, end), {
      status: 206, headers: { "content-range": `bytes ${start}-${end - 1}/${bytes.byteLength}` },
    }));
  })({ type: "geotiff" });
  const asset = { href: "https://example.test/pyramid.tif" };
  const result = await adapter.sampleGrid!(asset,
    Float64Array.from(axis(0, 1, 32, false)), Float64Array.from(axis(1, 0, 32, false)));
  assert.ok(downloaded < 512 * 1024,
    `32×32 terrain read downloaded ${downloaded} bytes in ${requests} range requests`);
  assert.ok(result.every(value => value === 5000), "coarse output must come from the reduced raster");
  assert.equal((await adapter.sampleGrid!(asset, Float64Array.of(0.5), Float64Array.of(0.5)))[0], 9000,
    "point inspection must retain native source values");
});

void test("one cancelled consumer cannot abort shared raster metadata or poison a subsequent read", async () => {
  const bytes = terrainPyramid();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let metadataReads = 0;
  let sharedSignal: AbortSignal | null | undefined;
  const adapter = createRasterAdapterFactory(async (_url, options) => {
    const match = /^bytes=(\d+)-(\d+)$/u.exec(new Headers(options?.headers).get("range") ?? "");
    assert.ok(match);
    const start = Number(match[1]);
    const end = Math.min(bytes.byteLength, Number(match[2]) + 1);
    if (start === 0) {
      metadataReads++;
      sharedSignal = options?.signal;
      entered.resolve();
      await release.promise;
    }
    return new Response(bytes.slice(start, end), {
      status: 206, headers: { "content-range": `bytes ${start}-${end - 1}/${bytes.byteLength}` },
    });
  })({ type: "geotiff" });
  const asset = { href: "https://example.test/shared.tif" };
  const x = Float64Array.from(axis(0, 1, 32, false));
  const y = Float64Array.from(axis(1, 0, 32, false));
  const controller = new AbortController();
  const first = adapter.sampleGrid!(asset, x, y, controller.signal);
  const second = adapter.sampleGrid!(asset, x, y);
  await entered.promise;
  const rejected = assert.rejects(first, /superseded/u);
  controller.abort(new Error("superseded"));
  await rejected;
  assert.equal(sharedSignal?.aborted, false);
  release.resolve();
  assert.ok((await second).every(value => value === 5000));
  assert.equal(metadataReads, 1);
  adapter.close?.();
  await assert.rejects(adapter.sampleGrid!(asset, x, y), { name: "AbortError" });
});

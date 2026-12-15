import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import type { ElevationGridQuery, ElevationQuery } from "../src/data/protocols.ts";
import { sampleCoverageGrid } from "../src/data/queries.ts";

afterEach(() => vi.useRealTimers());
const grid: ElevationGridQuery = { bounds: [0, 0, 0.01, 0.01], width: 130, height: 130, edges: false };

void test("coverage grids allow coarse data to fill gaps in a fine source", async () => {
  const source = (arcSeconds: number) => ({ arcSeconds, name: "Fixture", citationUrl: "https://example.test/" });
  const sample = vi.fn((query: ElevationQuery) => Promise.resolve({
    values: Float32Array.of(query.spacingArcSeconds), provenance: Uint16Array.of(1),
  }));
  const terrain = { sample, sources: [source(600), source(1), source(15)] };
  await sampleCoverageGrid(terrain, grid);
  assert.ok(sample.mock.calls[0][0].spacingArcSeconds > 0, "coverage must preserve requested resolution, including coarse gap filling");
  assert.equal(sample.mock.calls[0][0].allowCoarser, true);
  assert.ok(((await sampleCoverageGrid(terrain, { ...grid, bounds: [0, 0, 1, 1] })).values[0] ?? 0) > 15);
});

void test("coverage grids recover from a transient failure", async () => {
  vi.useFakeTimers();
  const sample = vi.fn<() => Promise<{ values: Float32Array; provenance: Uint16Array }>>()
    .mockRejectedValueOnce(new Error("Temporary source failure"))
    .mockResolvedValue({ values: Float32Array.of(42), provenance: Uint16Array.of(0) });
  const result = sampleCoverageGrid({ sample, sources: [] }, grid);
  await vi.runAllTimersAsync();
  assert.equal((await result).values[0], 42);
  assert.equal(sample.mock.calls.length, 2);
});

void test("a cancelled coverage grid does not retry", async () => {
  vi.useFakeTimers();
  const read = vi.fn<() => Promise<never>>().mockRejectedValue(new Error("Temporary source failure"));
  const controller = new AbortController();
  const result = sampleCoverageGrid({ sample: read, sources: [] }, grid, controller.signal);
  const rejected = assert.rejects(result, /Disposed tile/u);
  await Promise.resolve();
  controller.abort(new Error("Disposed tile"));
  await vi.runAllTimersAsync();
  await rejected;
  assert.equal(read.mock.calls.length, 1);
});

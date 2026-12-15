import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import type { ElevationFrame, ElevationGridQuery, TerrainModel } from "../src/data/protocols.ts";
import { TerrainViewport, type TerrainViewState } from "../src/views/terrain-viewport.ts";

afterEach(() => vi.useRealTimers());
const grid: ElevationGridQuery = { bounds: [0, 0, 1, 1], width: 32, height: 32, edges: false };
const frame: ElevationFrame = { values: Float32Array.of(42), provenance: Uint16Array.of(1) };

void test("a rapid zoom issues one settled read, discards stale results and waits for pixels before Ready", async () => {
  vi.useFakeTimers();
  const reads: { signal?: AbortSignal; resolve: (frame: ElevationFrame) => void }[] = [];
  const sampleGrid = vi.fn<TerrainModel["sampleGrid"]>((_query, signal) => new Promise(resolve => reads.push({ signal, resolve })));
  const render = vi.fn();
  const states: TerrainViewState[] = [];
  const view = new TerrainViewport({ sampleGrid }, render, state => states.push(state));
  for (let zoom = 0; zoom < 20; zoom++) {
    view.moving();
    view.settled({ ...grid, width: 32 + zoom });
    await vi.advanceTimersByTimeAsync(30);
  }
  await vi.advanceTimersByTimeAsync(150);
  assert.equal(reads.length, 1);
  assert.equal(view.state.phase, "loading");
  view.moving();
  assert.equal(reads[0].signal?.aborted, true);
  view.settled(grid);
  await vi.advanceTimersByTimeAsync(150);
  reads[0].resolve(frame);
  await Promise.resolve();
  assert.equal(render.mock.calls.length, 0);
  reads[1].resolve(frame);
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(render.mock.calls.length, 1);
  assert.equal((view.state as TerrainViewState).phase, "rendering");
  view.presented();
  assert.equal((view.state as TerrainViewState).phase, "ready");
  view.settled(grid);
  await vi.advanceTimersByTimeAsync(200);
  assert.equal(reads.length, 2);
  view.dispose();
  view.settled({ ...grid, width: 64 });
  await vi.runAllTimersAsync();
  assert.equal(reads.length, 2);
  assert.equal(states.filter(state => state.phase === "loading").length, 2);
});

void test("a failed viewport reports error and can retry the same bounds", async () => {
  vi.useFakeTimers();
  const sampleGrid = vi.fn<TerrainModel["sampleGrid"]>().mockRejectedValueOnce(new Error("source unavailable")).mockResolvedValue(frame);
  const view = new TerrainViewport({ sampleGrid }, () => undefined, () => undefined);
  view.settled(grid);
  await vi.runAllTimersAsync();
  assert.equal(view.state.phase, "error");
  view.presented();
  assert.equal(view.state.phase, "error");
  view.settled(grid);
  await vi.runAllTimersAsync();
  assert.equal(view.state.phase, "rendering");
});

void test("usable fallback data reports degraded availability instead of Ready and remains retryable", async () => {
  vi.useFakeTimers();
  const sampleGrid = vi.fn<TerrainModel["sampleGrid"]>().mockResolvedValue({ ...frame,
    issues: [{ sourceIndex: 1, message: "Native source temporarily unavailable" }] });
  const render = vi.fn();
  const view = new TerrainViewport({ sampleGrid }, render, () => undefined);
  view.settled(grid);
  await vi.runAllTimersAsync();
  assert.equal(render.mock.calls.length, 1);
  assert.equal(view.state.phase, "error");
  view.presented();
  assert.equal(view.state.phase, "error");
  view.settled(grid);
  await vi.runAllTimersAsync();
  assert.equal(sampleGrid.mock.calls.length, 2);
});

void test("zoom constraints and raster presentation share the same cancelled viewport generation", async () => {
  vi.useFakeTimers();
  const constraint = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  const render = vi.fn();
  const view = new TerrainViewport({ sampleGrid: () => Promise.resolve(frame) }, render, () => undefined, 150,
    current => { signal = current; return constraint.promise; });
  view.settled(grid);
  await vi.advanceTimersByTimeAsync(150);
  assert.equal(view.state.phase, "loading");
  assert.equal(render.mock.calls.length, 0);
  view.moving();
  assert.equal(signal?.aborted, true);
  constraint.resolve();
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(render.mock.calls.length, 0);
  assert.equal(view.state.phase, "moving");
  view.dispose();
});

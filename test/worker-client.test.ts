import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { connectData } from "../src/data/worker-client.ts";
import type { TerrainBootstrap, WorkerRequest, WorkerResponse } from "../src/data/worker-protocol.ts";
import type { FieldMetadata } from "../src/fields/protocols.ts";

class FakeWorker extends EventTarget {
  static latest: FakeWorker;
  readonly requests: WorkerRequest[] = [];
  constructor() { super(); FakeWorker.latest = this; }
  postMessage(request: WorkerRequest): void { this.requests.push(request); }
  terminate(): void { /* No resources in this transport fixture. */ }
  respond(response: WorkerResponse): void { this.dispatchEvent(new MessageEvent("message", { data: response })); }
}

const metadata: FieldMetadata = { id: "fixture", name: "fixture", defaultKind: "scalar", format: "derived",
  provenance: [], topology: { crs: "EPSG:4326", kind: "mesh" }, variables: [] };
const bootstrap: TerrainBootstrap = {
  info: { width: 2, height: 2, horizontalCrs: "EPSG:4326", units: "m", verticalDatum: "EGM2008" },
  heights: Float32Array.of(-10, 10, -10, 10), minWaterLevel: -10, maxWaterLevel: 10,
  overview: { name: "fixture", arcSeconds: 1, citationUrl: "https://example.test/" }, sources: [],
};

afterEach(() => vi.unstubAllGlobals());

void test("the data client loads and samples without a display or a progress consumer", async () => {
  vi.stubGlobal("Worker", FakeWorker);
  const loading = connectData(new URL("https://example.test/manifest.json"));
  const worker = FakeWorker.latest;
  const load = worker.requests[0].id;
  worker.respond({ id: load, progress: 33 });
  worker.respond({ id: load, ok: true, result: bootstrap });
  const { terrain } = await loading;
  const result = terrain.sample({ longitudes: Float64Array.of(0), latitudes: Float64Array.of(0), spacingArcSeconds: 0 });
  const sample = worker.requests.at(-1)!.id;
  worker.respond({ id: sample, progress: 50 });
  worker.respond({ id: sample, ok: true, result: { values: Float32Array.of(42), provenance: Uint16Array.of(0) } });
  assert.equal((await result).values[0], 42);
  const grid = terrain.sampleGrid({ bounds: [0, 0, 1, 1], width: 1, height: 1, edges: false });
  const gridRequest = worker.requests.at(-1)!;
  assert.equal(gridRequest.operation, "sampleGrid");
  worker.respond({ id: gridRequest.id, ok: true, result: { values: Float32Array.of(43), provenance: Uint16Array.of(1) } });
  assert.equal((await grid).values[0], 43);
});

void test("cancelled opens reject promptly and close handles returned after cancellation", async () => {
  vi.stubGlobal("Worker", FakeWorker);
  const progress: number[] = [];
  const loading = connectData(new URL("https://example.test/manifest.json"), operation => operation(value => progress.push(value)));
  const worker = FakeWorker.latest;
  worker.respond({ id: worker.requests[0].id, ok: true, result: bootstrap });
  const { fields, scenarios } = await loading;
  for (const kind of ["field", "scenario"] as const) {
    const abort = new AbortController();
    const pending = kind === "field"
      ? fields.open({ kind: "url", url: "https://example.test/large.nc" }, abort.signal)
      : scenarios.open({ grid: { bounds: [0, 0, 1, 1], width: 2, height: 2 }, model: "fixture", inputs: {}, parameters: {} }, abort.signal);
    const opening = worker.requests.at(-1)!;
    abort.abort(new Error("cancelled open"));
    await assert.rejects(pending, /cancelled open/u);
    assert.equal(worker.requests.at(-1)?.operation, "cancel");
    worker.respond({ id: opening.id, progress: 90 });
    assert.deepEqual(progress, []);
    worker.respond({ id: opening.id, ok: true, result: kind === "field" ? { fieldId: 7, metadata } : { scenarioId: 8, metadata } });
    const release = worker.requests.at(-1)!;
    assert.equal(release.operation, kind === "field" ? "closeField" : "closeScenario");
    if (release.operation === "closeField" || release.operation === "closeScenario") assert.deepEqual(release.arguments, [kind === "field" ? 7 : 8]);
    worker.respond({ id: release.id, ok: true, result: undefined });
  }
  const abort = new AbortController();
  const opening = fields.open({ kind: "url", url: "https://example.test/cancel.nc" }, abort.signal);
  const id = worker.requests.at(-1)!.id;
  abort.abort(new Error("cancelled before allocation"));
  await assert.rejects(opening, /cancelled before allocation/u);
  const count = worker.requests.length;
  worker.respond({ id, ok: false, error: { code: "cancelled", message: "Worker request cancelled." } });
  assert.equal(worker.requests.length, count);
  for (const committed of [true, false]) {
    const abort = new AbortController();
    const step = { date: "2026-01-01T00:00:00Z", hours: 24 };
    const advance = scenarios.advance(20, step, abort.signal);
    const id = worker.requests.at(-1)!.id;
    let settled = false;
    void advance.then(() => { settled = true; }, () => { settled = true; });
    abort.abort(new Error("cancelled advance"));
    await Promise.resolve();
    assert.equal(settled, false, "The worker must confirm whether the simulation state committed.");
    if (committed) {
      worker.respond({ id, ok: true, result: { date: "2026-01-02T00:00:00Z", outputs: {} } });
      assert.equal((await advance).date, "2026-01-02T00:00:00Z");
    } else {
      worker.respond({ id, ok: false, error: { code: "cancelled", message: "Worker request cancelled." } });
      await assert.rejects(advance, /cancelled advance/u);
    }
  }
  const probe = fields.probe(9, { latitude: 0, longitude: 0 });
  worker.respond({ id: worker.requests.at(-1)!.id, ok: true, result: { value: 42 } });
  assert.equal((await probe).value, 42);
});

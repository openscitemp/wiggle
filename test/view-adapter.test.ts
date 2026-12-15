import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import type { TerrainModel } from "../src/data/protocols.ts";
import type { FieldLayer } from "../src/fields/protocols.ts";
import { mountViews, type ViewCallbacks, type ViewSurfaces } from "../src/ui/view-adapter.ts";
import { readUiState } from "../src/ui/ui-url.ts";
import type { RendererContext, ViewFactories } from "../src/views/protocols.ts";

function harness() {
  let draw: FrameRequestCallback | undefined;
  const disconnect = vi.fn();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { draw = callback; return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => { draw = undefined; });
  vi.stubGlobal("ResizeObserver", class {
    observe = vi.fn();
    disconnect = disconnect;
  });
  const map = () => ({ draw: vi.fn(), setField: vi.fn(), dispose: vi.fn(), focus: vi.fn(), reset: vi.fn(),
    setActive: vi.fn(), sourcesChanged: vi.fn(), viewport: vi.fn(() => ({ bounds: [], width: 10, height: 20 })), zoom: vi.fn() });
  const flat = { ...map(), setProjection: vi.fn() };
  const globe = map();
  const section = { draw: vi.fn(), setSamples: vi.fn(), setField: vi.fn(), dispose: vi.fn() };
  const contexts: RendererContext[] = [];
  const factories: ViewFactories = {
    flat: (_target, context) => { contexts.push(context); return flat; },
    globe: (_target, _marker, context) => { contexts.push(context); return globe; },
    section: (_target, context) => { contexts.push(context); return section; },
  };
  const callbacks: ViewCallbacks = { select: vi.fn(), detailLimit: vi.fn(), reportError: vi.fn(),
    refreshSources: vi.fn(), viewportChanged: vi.fn() };
  const surfaces = { flat: {}, globe: { surface: {}, marker: {} }, section: {}, stage: {} } as ViewSurfaces;
  const terrain = Object.freeze({}) as TerrainModel;
  return { callbacks, contexts, disconnect, factories, flat, globe, section, surfaces, terrain,
    flush: () => { const pending = draw; draw = undefined; pending?.(0); } };
}

afterEach(() => vi.unstubAllGlobals());

test("healthy renderer recovery uses a separate callback and disposed mounts cannot clear newer errors", () => {
  const h = harness();
  const clearError = vi.fn();
  const views = mountViews(h.surfaces, h.terrain, { ...h.callbacks, clearError }, h.factories);
  h.contexts[0].clearError();
  assert.deepEqual(clearError.mock.calls, [["flat"]]);
  assert.equal(vi.mocked(h.callbacks.reportError).mock.calls.length, 0);
  views.dispose();
  h.contexts[0].clearError();
  assert.equal(clearError.mock.calls.length, 1);
});

test("registered factories receive the same model and route water, projections, navigation and shared layers", () => {
  const h = harness();
  const views = mountViews(h.surfaces, h.terrain, h.callbacks, h.factories);
  assert.ok(h.contexts.every(context => context.terrain === h.terrain));
  const first = readUiState("");
  views.update(first, 125);
  views.update({ ...first, point: { longitude: 10, latitude: 20 } }, 130);
  h.flush();
  assert.equal(h.flat.draw.mock.calls.length, 1);
  assert.deepEqual(h.flat.draw.mock.calls[0], [undefined, { longitude: 10, latitude: 20 }]);
  const layers: FieldLayer[] = [
    { id: "one", batch: { generation: 1, kind: "points", positions: Float32Array.of(1, 2, 3) } },
    { id: "two", batch: { generation: 2, kind: "lines", positions: Float32Array.of(1, 2, 3, 4) } },
    { id: "one" },
  ];
  for (const layer of layers) views.setField(layer);
  assert.deepEqual(h.flat.setField.mock.calls, layers.map(layer => [layer]));
  assert.equal(h.flat.setField.mock.calls[0]?.[0], layers[0]);
  views.update({ ...first, view: "globe", widgets: ["water"], water: 32, projection: "equal-earth" }, 125);
  h.flush();
  assert.deepEqual(h.globe.draw.mock.calls[0], [32, first.point]);
  assert.deepEqual(h.flat.setActive.mock.calls.at(-1), [false]);
  assert.deepEqual(h.flat.setProjection.mock.calls[0], ["equal-earth"]);
  views.setField(layers[1]);
  assert.equal(h.globe.setField.mock.calls[0]?.[0], layers[1]);
  assert.equal(views.viewport("globe")?.width, 10);
  views.navigate("globe", 2);
  views.navigate("flat");
  assert.deepEqual(h.globe.zoom.mock.calls[0], [2]);
  assert.equal(h.flat.reset.mock.calls.length, 1);
  views.update({ ...first, view: "section" }, 125);
  const x = Float64Array.of(1, 2), heights = Float32Array.of(3, 4);
  views.setSamples(x, heights);
  views.setField(layers[0]);
  h.flush();
  assert.deepEqual(h.section.draw.mock.calls[0], [undefined, first.point.longitude, 125]);
  assert.equal(h.section.setSamples.mock.calls[0]?.[0], x);
  assert.equal(h.section.setSamples.mock.calls[0]?.[1], heights);
  assert.equal(h.section.setField.mock.calls[0]?.[0], layers[0]);
  assert.equal(views.viewport("section"), undefined);
  h.contexts[0].detailLimit(true, 15);
  h.contexts[1].viewportChanged(true);
  h.contexts[2].select(first.point);
  assert.deepEqual(vi.mocked(h.callbacks.detailLimit).mock.calls[0], ["flat", true, 15]);
  assert.deepEqual(vi.mocked(h.callbacks.viewportChanged).mock.calls[0], ["globe", true]);
  assert.deepEqual(vi.mocked(h.callbacks.select).mock.calls[0], [first.point]);
  views.sourcesChanged();
  assert.equal(h.flat.sourcesChanged.mock.calls.length, 1);
  assert.equal(h.globe.sourcesChanged.mock.calls.length, 1);
  views.dispose();
  h.flush();
  assert.ok([h.flat, h.globe, h.section].every(renderer => renderer.dispose.mock.calls.length === 1));
  assert.equal(h.disconnect.mock.calls.length, 1);
});

test("a replacement renderer can use async focus and errors keep their view attribution", async () => {
  const h = harness();
  const error = new Error("focus failed");
  const replacement = { ...h.flat, focus: () => Promise.reject(error) };
  const views = mountViews(h.surfaces, h.terrain, h.callbacks, { ...h.factories, flat: () => replacement });
  views.focus(readUiState("").point);
  await Promise.resolve();
  assert.deepEqual(vi.mocked(h.callbacks.reportError).mock.calls[0], ["flat", error]);
  views.dispose();
  assert.equal(replacement.dispose.mock.calls.length, 1);
});

test("a failing provider releases renderers mounted before it", () => {
  const h = harness();
  const error = new Error("renderer unavailable");
  assert.throws(() => mountViews(h.surfaces, h.terrain, h.callbacks,
    { ...h.factories, globe: () => { throw error; } }), error);
  assert.equal(h.flat.dispose.mock.calls.length, 1);
  assert.equal(h.globe.dispose.mock.calls.length, 0);
});

test.each(["flat", "globe"] as const)("disposed %s focus rejection cannot report into a new mount", async view => {
  const h = harness();
  const pending = Promise.withResolvers<void>();
  const previous = mountViews(h.surfaces, h.terrain, h.callbacks, {
    ...h.factories, [view]: () => ({ ...h.flat, focus: () => pending.promise }),
  });
  const state = readUiState("");
  previous.update(state, 125);
  previous.focus(state.point);
  previous.dispose();
  const liveError = new Error("Live focus failed");
  const current = mountViews(h.surfaces, h.terrain, h.callbacks, {
    ...h.factories, [view]: () => ({ ...h.flat, focus: () => Promise.reject(liveError) }),
  });
  current.update(state, 125);
  pending.reject(new Error("Old focus disposed"));
  await Promise.resolve();
  assert.deepEqual(vi.mocked(h.callbacks.reportError).mock.calls, []);
  current.focus(state.point);
  await Promise.resolve();
  assert.deepEqual(vi.mocked(h.callbacks.reportError).mock.calls, [[view, liveError]]);
  current.dispose();
});

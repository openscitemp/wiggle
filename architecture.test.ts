import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve, sep } from "node:path";
import { test } from "node:test";
import { writeArrayBuffer } from "geotiff";
import { chromium } from "playwright";
import { parseCatalog } from "./catalog.ts";
import { ScenarioSession, type Batch } from "./data.ts";
import { LayerTree, type Layer } from "./layer-tree.ts";
import { Scene, type Frame } from "./scene.ts";
import type * as Data from "./data.ts";
import type * as Visualization from "./visualization.ts";
import type * as MapRenderer from "./map-renderer.ts";

const catalog = parseCatalog(JSON.parse(await readFile(new URL("./catalog.json", import.meta.url), "utf8")));
const emptyBatch = { kind: "features", crs: "EPSG:4326", features: [], provenance: [] } satisfies Batch;

void test("catalog links model inputs to published datasets and serializes model intervals", async () => {
  const snow = catalog.get("pdd-snow");
  assert.equal(snow?.kind, "model");
  assert.equal(snow.profiles[0].bindings.precipitation.dataset, "power-climatology");
  assert.equal(catalog.get("etopo-2022-600s")?.kind, "dataset");
  assert.equal(catalog.get("snow17")?.kind, "model");
  let calls = 0;
  const scenario = new ScenarioSession(snow, {
    async advance() { calls++; return {}; },
    async reset() {},
    async close() {},
  });
  const forcing = Object.fromEntries(snow.inputs.map(input => [input.id, emptyBatch]));
  const signal = new AbortController().signal;
  await Promise.all([
    scenario.advance({ start: "2025-01-01", end: "2025-02-01", forcing }, signal),
    scenario.advance({ start: "2025-02-01", end: "2025-03-01", forcing }, signal),
  ]);
  await assert.rejects(scenario.advance({ start: "2025-04-01", end: "2025-05-01", forcing }, signal), /contiguous/u);
  assert.equal(calls, 2);
  await scenario.close();
});

void test("scene drops superseded work and preserves layer order and independent failures", async () => {
  const layer = (id: string, surfaces?: Layer["surfaces"]): Layer =>
    ({ kind: "layer", id, surfaces, source: { kind: "dataset", id, variable: "features" } });
  const tree = new LayerTree([
    { kind: "group", id: "base", children: [layer("first"), layer("section", ["section"])] },
    { kind: "group", id: "hidden", visible: false, children: [layer("hidden-child")] },
    layer("second"),
  ]);
  const frames: Frame[] = [];
  let started!: () => void;
  const firstRead = new Promise<void>(resolve => { started = resolve; });
  const scene = new Scene(async (layer, selection, signal) => {
    if (selection.coordinates?.time === 1) {
      started();
      await new Promise<void>(resolve => { signal.addEventListener("abort", () => resolve(), { once: true }); });
    }
    if (layer.id === "second") throw new Error("provider offline");
    return emptyBatch;
  }, frame => frames.push(frame));
  const outdated = scene.update("map", "wide", tree, { coordinates: { time: 1 } });
  await firstRead;
  await scene.update("map", "compact", tree, { coordinates: { time: 2 } });
  await outdated;
  assert.equal(frames.length, 1);
  assert.equal(frames[0].layout, "compact");
  assert.deepEqual(frames[0].layers.map(layer => [layer.layer.id, layer.status]), [["first", "ready"], ["second", "failed"]]);
});

void test("built Pages container stays empty until connected and reads a real TIFF in its worker", async t => {
  const dist = resolve("dist");
  const host = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = resolve(dist, url.pathname.slice("/wiggle/".length) || "index.html");
    if (!url.pathname.startsWith("/wiggle/") || !path.startsWith(dist + sep)) {
      response.writeHead(404).end();
      return;
    }
    const type = path.endsWith(".js") ? "text/javascript" : path.endsWith(".json") ? "application/json" : "text/html";
    void readFile(path).then(content => response.writeHead(200, { "Content-Type": type }).end(content),
      () => response.writeHead(404).end());
  });
  await new Promise<void>(resolve => host.listen(0, "127.0.0.1", resolve));
  t.after(() => host.close());
  const address = host.address();
  assert.ok(address && typeof address !== "string");
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROME_PATH, args: ["--enable-unsafe-swiftshader"],
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1200, height: 720 } });
  const image = writeArrayBuffer([1, 2, 3, 4], {
    width: 2, height: 2, BitsPerSample: [8], ModelTiepoint: [0, 0, 0, 0, 2, 0],
    ModelPixelScale: [1, 1, 0], GeographicTypeGeoKey: 4326, GTRasterTypeGeoKey: 1,
  });
  let ranged = 0;
  await context.route("https://data.example.test/test.tiff", route => {
    const range = /^bytes=(\d+)-(\d+)$/u.exec(route.request().headers().range ?? "");
    const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "Content-Range" };
    if (!range) return route.fulfill({ body: Buffer.from(image), contentType: "image/tiff", headers });
    ranged++;
    const first = Number(range[1]);
    const last = Math.min(Number(range[2]), image.byteLength - 1);
    return route.fulfill({ status: 206, body: Buffer.from(image).subarray(first, last + 1), contentType: "image/tiff",
      headers: { ...headers, "Content-Range": `bytes ${first}-${last}/${image.byteLength}` } });
  });
  const page = await context.newPage();
  const requests: string[] = [];
  page.on("request", request => requests.push(new URL(request.url()).pathname));
  await page.goto(`http://127.0.0.1:${address.port}/wiggle/`);
  await page.evaluate(() => customElements.whenDefined("wiggle-visualization"));
  const root = page.locator("wiggle-visualization");
  const viewport = root.locator("main");
  assert.equal(await viewport.getAttribute("data-layout"), "wide");
  assert.equal(await viewport.textContent(), "");
  assert.equal(await root.locator("style, canvas, button, input, [style]").count(), 0);
  assert.ok(requests.every(url => url === "/wiggle/" || url.endsWith(".js")));
  assert.ok(!requests.some(url => url.includes("worker") || url.endsWith("/data.js")));

  const output = await page.evaluate(async () => {
    const dataUrl = "./data.js";
    const visUrl = "./visualization.js";
    const mapUrl = "./map-renderer.js";
    const { parseCatalog, createWorkerDriver, DataRuntime }: typeof Data = await import(dataUrl);
    const { LayerTree }: typeof Visualization = await import(visUrl);
    const { createMapRenderer }: typeof MapRenderer = await import(mapUrl);
    const container = document.querySelector("wiggle-visualization") as Visualization.VisualizationContainer;
    const catalog = parseCatalog({ version: 2, entries: [{
      kind: "dataset", id: "fixture", name: "Fixture", categories: [["test"]], resources: [{
        kind: "file", url: "https://data.example.test/test.tiff", provider: "fixture",
        references: [], formats: ["geotiff"],
      }],
    }] });
    const worker = createWorkerDriver();
    const runtime = new DataRuntime(catalog, [worker]);
    const frame = new Promise<Visualization.Frame>(resolve => {
      container.layerTree = new LayerTree([{ kind: "layer", id: "fixture",
        source: { kind: "dataset", id: "fixture", variable: "height" } }]);
      container.setViewport({ shape: [2, 2] });
      container.connect((layer, selection, signal) => runtime.read(layer.source.id, selection, signal), new Map([
        ["map", target => {
          target.dataset.attached = "yes";
          target.style.cssText = "width:320px;height:180px";
          const map = createMapRenderer(target);
          return { present(frame) { map.present(frame); resolve(frame); },
            dispose() { map.dispose(); delete target.dataset.attached; target.removeAttribute("style"); } };
        }],
      ]));
    });
    try {
      const result = (await frame).layers[0];
      if (result.status !== "ready") throw result.error;
      if (result.data.kind !== "grid") throw Error("Expected the raster worker to return a grid.");
      return { values: [...result.data.values], mask: [...result.data.mask], source: result.data.provenance[0].id };
    } finally { runtime.close(); worker.close(); }
  });
  assert.ok(ranged > 0, "The fixture was opened through HTTP byte ranges.");
  assert.deepEqual(output, { values: [1, 2, 3, 4], mask: [1, 1, 1, 1], source: "fixture" });
  await root.locator("[data-surface=map] canvas").first().waitFor({ state: "attached" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.querySelector("wiggle-visualization")?.shadowRoot?.querySelector("main")
    ?.getAttribute("data-layout") === "compact");
  assert.equal(await root.locator("[data-surface=map][data-attached=yes]").count(), 1);
  assert.deepEqual(await viewport.locator("[data-surface]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-surface"))),
    ["map", "globe", "section"]);
  await page.evaluate(() => {
    const node = document.querySelector("wiggle-visualization") as Visualization.VisualizationContainer;
    node.surface = "globe";
  });
  assert.equal(await root.locator("[data-surface=map] canvas").count(), 0);
});

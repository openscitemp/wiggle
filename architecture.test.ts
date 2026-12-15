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

void test("the release supports an empty shell, targeted workers, and offline app assets", async t => {
  const dist = resolve("dist");
  const host = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname === "/wiggle/seed.html") {
      response.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html>");
      return;
    }
    if (url.pathname === "/wiggle/raw-fixture.csv") {
      response.writeHead(200, { "Content-Type": "text/csv" }).end("name,value\nA,2\n");
      return;
    }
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
  const context = await browser.newContext({ viewport: { width: 1200, height: 720 }, serviceWorkers: "block" });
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
  // A CDF-1 fixture has two time steps, each a constant 2 by 2 geographic field.
  const netcdf = Buffer.from("Q0RGAQAAAAAAAAAKAAAAAwAAAAR0aW1lAAAAAgAAAANsYXQAAAAAAgAAAANsb24AAAAAAgAAAAAAAAAAAAAACwAAAAQAAAAEdGltZQAAAAEAAAAAAAAADAAAAAIAAAAEYXhpcwAAAAIAAAABVAAAAAAAAAV1bml0cwAAAAAAAAIAAAAVZGF5cyBzaW5jZSAyMDAwLTAxLTAxAAAAAAAABQAAAAgAAAGgAAAAA2xhdAAAAAABAAAAAQAAAAwAAAACAAAABGF4aXMAAAACAAAAAVkAAAAAAAAFdW5pdHMAAAAAAAACAAAADWRlZ3JlZXNfbm9ydGgAAAAAAAAFAAAACAAAAagAAAADbG9uAAAAAAEAAAACAAAADAAAAAIAAAAEYXhpcwAAAAIAAAABWAAAAAAAAAV1bml0cwAAAAAAAAIAAAAMZGVncmVlc19lYXN0AAAABQAAAAgAAAGwAAAABGhlYXQAAAADAAAAAAAAAAEAAAACAAAADAAAAAEAAAAFdW5pdHMAAAAAAAACAAAAAUMAAAAAAAAFAAAAIAAAAbgAAAAAP4AAAEJIAABCTAAAAAAAAD+AAABAAAAAQAAAAEAAAABAAAAAQMAAAEDAAABAwAAAQMAAAA==", "base64");
  await context.route("https://data.example.test/heat.nc", route => route.fulfill({
    body: netcdf, headers: { "Access-Control-Allow-Origin": "*" },
  }));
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
  assert.ok(!requests.some(url => url.includes("dataset-worker") || url.endsWith("/data.js")));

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
    }, {
      kind: "dataset", id: "heat", name: "Heat", categories: [["test"]], resources: [{
        kind: "file", url: "https://data.example.test/heat.nc", provider: "fixture",
        references: [], formats: ["netcdf"],
      }],
    }] });
    const worker = createWorkerDriver();
    const runtime = new DataRuntime(catalog, [worker]);
    container.addEventListener("fixture-done", () => { runtime.close(); worker.close(); }, { once: true });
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
    const result = (await frame).layers[0];
    if (result.status !== "ready") throw result.error;
    if (result.data.kind !== "grid") throw Error("Expected the raster worker to return a grid.");
    const heat = await runtime.read("heat", {
      variable: "heat", bounds: [-0.5, 49.5, 1.5, 51.5], shape: [2, 2], coordinates: { time: 1 },
    }, new AbortController().signal);
    if (heat.kind !== "grid") throw Error("Expected a warped NetCDF grid.");
    return { values: [...result.data.values], mask: [...result.data.mask], source: result.data.provenance[0].id,
      heat: [...heat.values], units: heat.units };
  });
  assert.ok(ranged > 0, "The fixture was opened through HTTP byte ranges.");
  assert.deepEqual(output, { values: [1, 2, 3, 4], mask: [1, 1, 1, 1], source: "fixture", heat: [6, 6, 6, 6], units: "C" });
  await root.locator("[data-surface=map] canvas").first().waitFor({ state: "attached" });
  const duration = Number(process.env.WIGGLE_ANIMATION_MS ?? 0);
  if (duration > 0) {
    const report = await page.evaluate(async ({ duration }) => {
      const visUrl = "./visualization.js";
      const mapUrl = "./map-renderer.js";
      const { LayerTree }: typeof Visualization = await import(visUrl);
      const { createMapRenderer }: typeof MapRenderer = await import(mapUrl);
      const element = document.querySelector("wiggle-visualization") as Visualization.VisualizationContainer;
      const frames: number[] = [];
      const updates: number[] = [];
      const longTasks: number[] = [];
      const observer = new PerformanceObserver(entries => {
        for (const entry of entries.getEntries()) longTasks.push(entry.duration);
      });
      observer.observe({ entryTypes: ["longtask"] });
      const clock = performance.now();
      let last = clock;
      element.connect(async (_layer, selection) => {
        const phase = Number(selection.coordinates?.time ?? 0);
        const values = Float32Array.from({ length: 128 * 128 }, (_, index) => Math.sin(index / 256 + phase));
        return { kind: "grid", crs: "EPSG:4326", bounds: [-180, -90, 180, 90],
          shape: [128, 128], values, mask: new Uint8Array(values.length).fill(1), provenance: [] };
      }, new Map([["map", target => {
        target.style.cssText = "width:320px;height:180px";
        const renderer = createMapRenderer(target);
        return { present(frame) { renderer.present(frame); updates.push(performance.now() - clock); },
          dispose() { renderer.dispose(); target.removeAttribute("style"); } };
      }]]));
      element.layerTree = new LayerTree([{ kind: "layer", id: "animated",
        source: { kind: "dataset", id: "test", variable: "temperature" } }]);
      await new Promise<void>(resolve => {
        const tick = (now: DOMHighResTimeStamp) => {
          frames.push(now - last);
          last = now;
          if (now - clock >= duration) resolve();
          else {
            if (updates.length < Math.floor((now - clock) / 125)) element.setViewport({ coordinates: { time: now / 125 } });
            requestAnimationFrame(tick);
          }
        };
        requestAnimationFrame(tick);
      });
      observer.disconnect();
      const sorted = [...frames].sort((a, b) => a - b);
      return { p95: sorted[Math.ceil(sorted.length * 0.95) - 1], p99: sorted[Math.ceil(sorted.length * 0.99) - 1],
        frames: frames.length, updates: updates.length, longTasks: longTasks.length,
        firstHalf: updates.some(value => value < duration / 2), secondHalf: updates.some(value => value >= duration / 2) };
    }, { duration });
    console.log(JSON.stringify({ duration, chromium: browser.version(), ...report }));
    assert.ok(report.firstHalf && report.secondHalf, "Expected field updates in both halves of the animation run.");
    if (duration >= 60_000) assert.ok(report.p95 <= 35, "Expected a p95 frame interval within Astra's 35 ms budget.");
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.querySelector("wiggle-visualization")?.shadowRoot?.querySelector("main")
    ?.getAttribute("data-layout") === "compact");
  if (!duration) assert.equal(await root.locator("[data-surface=map][data-attached=yes]").count(), 1);
  assert.deepEqual(await viewport.locator("[data-surface]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-surface"))),
    ["map", "globe", "section"]);
  await page.evaluate(() => {
    const node = document.querySelector("wiggle-visualization") as Visualization.VisualizationContainer;
    node.surface = "globe";
    node.dispatchEvent(new Event("fixture-done"));
  });
  assert.equal(await root.locator("[data-surface=map] canvas").count(), 0);

  const listingUrl = "https://data.example.test/public/";
  await context.route("**/wiggle/catalog.json", route => route.fulfill({
    json: { version: 2, entries: [{
      kind: "dataset", id: "ocean", name: "Ocean readings", categories: [["ocean"]],
      resources: [{ kind: "directory", url: listingUrl, provider: "fixture", references: [], formats: ["csv"] }],
    }] },
  }));
  await context.route(listingUrl, route => route.fulfill({
    contentType: "text/html", body: '<title>Index of /public/</title><a href="sample.csv">sample</a><a href="../">parent</a>',
    headers: { "Access-Control-Allow-Origin": "*" },
  }));
  let previewRange: string | undefined;
  await context.route(listingUrl + "sample.csv", route => {
    previewRange = route.request().headers().range;
    return route.fulfill({
      contentType: "text/csv", body: "name,value\nA,2\n".repeat(10_000), headers: { "Access-Control-Allow-Origin": "*" },
    });
  });
  await page.goto(`http://127.0.0.1:${address.port}/wiggle/picker.html`);
  const query = page.getByRole("searchbox", { name: "Find a dataset" });
  await query.fill("missing");
  assert.equal(await page.getByRole("status").textContent(), "No matching datasets.");
  await query.fill("ocean");
  assert.equal(await page.getByLabel("Dataset", { exact: true }).inputValue(), "ocean");
  const load = page.getByRole("button", { name: "Preview selected resource" });
  await load.click();
  await page.getByText("1 resource in this directory.", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Resource", { exact: true }).locator("option").count(), 1);
  await load.click();
  await page.getByText("Loaded 65,536 preview bytes.", { exact: true }).waitFor();
  assert.equal(previewRange, "bytes=0-65535");
  await page.getByRole("button", { name: "Back to resources" }).click();
  assert.match(await page.getByLabel("Resource", { exact: true }).locator("option").innerText(), /public/u);

  const offline = await browser.newContext();
  const offlinePage = await offline.newPage();
  await offlinePage.goto(`http://127.0.0.1:${address.port}/wiggle/seed.html`);
  await offlinePage.evaluate(async () => {
    await Promise.all(["wiggle-data-v1", "wiggle-application-v23", "unrelated-app"].map(key => caches.open(key)));
  });
  await offlinePage.goto(`http://127.0.0.1:${address.port}/wiggle/`);
  await offlinePage.waitForFunction(() => !!navigator.serviceWorker.controller);
  const entries = await offlinePage.evaluate(async () => {
    const scope = new URL("./", location.href);
    const raw = await fetch(new URL("raw-fixture.csv", scope));
    if (!(await raw.text()).includes("A,2")) throw new Error("Data fixture was not served.");
    const bytes = await fetch(new URL("catalog.json", scope));
    if (!bytes.ok) throw new Error("Catalog metadata was not served.");
    const cachesForApp = (await caches.keys()).filter(key => key.startsWith("wiggle-v2-shell-"));
    return (await Promise.all(cachesForApp.map(async key => (await caches.open(key)).keys())))
      .flat().map(request => new URL(request.url).pathname);
  });
  assert.ok(entries.includes("/wiggle/catalog.json"));
  assert.ok(!entries.includes("/wiggle/raw-fixture.csv"));
  const cacheNames = await offlinePage.evaluate(() => caches.keys());
  assert.ok(cacheNames.includes("unrelated-app"));
  assert.ok(!cacheNames.includes("wiggle-data-v1") && !cacheNames.includes("wiggle-application-v23"));
  await offline.setOffline(true);
  await offlinePage.reload();
  assert.equal(await offlinePage.locator("wiggle-visualization").locator("main").getAttribute("data-layout"), "wide");
  await offlinePage.goto(`http://127.0.0.1:${address.port}/wiggle/picker.html`);
  await offlinePage.getByRole("searchbox", { name: "Find a dataset" }).fill("elevation");
});

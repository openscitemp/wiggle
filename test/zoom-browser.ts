import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve } from "node:path";
import { writeArrayBuffer } from "geotiff";
import { chromium, type Page } from "playwright";
import type * as DataApi from "../src/data/index.ts";
import type { WorkerRequest } from "../src/data/worker-protocol.ts";

const root = new URL("../dist/", import.meta.url).pathname;
const mime: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".wasm": "application/wasm" };
function raster(value: number): Buffer {
  const values = new Float32Array(8).fill(value);
  if (value < 0) values[7] = 1000;
  return Buffer.from(writeArrayBuffer(values, { width: 4, height: 2, GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326,
    ModelPixelScale: [90, 90, 0], ModelTiepoint: [0, 0, 0, -180, 90, 0] }));
}
const overview = raster(-1000);
const detail = raster(5000);
// Deliberately distinct pixels measure presentation, not scientific resolution accuracy.
const manifest = {
  overview: { name: "Overview control", citationUrl: "https://example.test/overview", arcSeconds: 324000,
    probe: [0, 0], horizontalCrs: "EPSG:4326", verticalDatum: "EGM2008", units: "m",
    resolutionArcMinutes: 5400, width: 4, height: 2,
    client: { type: "url", url: "../overview.tif" }, adapter: { type: "geotiff" } },
  sources: [{ name: "Detail control", citationUrl: "https://example.test/detail", arcSeconds: 1, probe: [0, 0],
    client: { type: "url", url: "../detail.tif" }, adapter: { type: "geotiff" } }],
};

async function centerPixel(page: Page): Promise<number[]> {
  const png = await page.screenshot({ clip: { x: 672, y: 432, width: 1, height: 1 } });
  return page.evaluate(async base64 => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const context = new OffscreenCanvas(1, 1).getContext("2d")!;
    context.drawImage(image, 0, 0);
    return [...context.getImageData(0, 0, 1, 1).data];
  }, png.toString("base64"));
}

const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROME_PATH
  ? { executablePath: process.env.PLAYWRIGHT_CHROME_PATH } : undefined);
try {
  for (const transientFailure of [false, true]) {
    let available = !transientFailure;
    let detailRequests = 0;
    let manifests = 0;
    const server = createServer((request, response) => {
      void (async () => {
        const url = new URL(request.url!, "http://localhost");
        let body: Buffer;
        if (url.pathname === "/wiggle/manifests/terrain.json") {
          manifests++;
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify(manifest));
          return;
        }
        if (url.pathname === "/wiggle/overview.tif" || url.pathname === "/wiggle/detail.tif") {
          body = url.pathname.endsWith("/detail.tif") ? detail : overview;
          if (body === detail) {
            detailRequests++;
            if (!available) { response.writeHead(503).end(); return; }
            await new Promise(resolveDelay => setTimeout(resolveDelay, 200));
          }
          response.setHeader("content-type", "image/tiff");
        } else {
          const path = resolve(root, url.pathname === "/wiggle/" ? "index.html" : url.pathname.replace(/^\/wiggle\//u, ""));
          if (!path.startsWith(root)) { response.writeHead(404).end(); return; }
          try { body = await readFile(path); } catch { response.writeHead(404).end(); return; }
          response.setHeader("content-type", mime[extname(path)] ?? "application/octet-stream");
        }
        const match = /^bytes=(\d+)-(\d*)$/u.exec(request.headers.range ?? "");
        if (match) {
          const start = Number(match[1]);
          const end = Math.min(body.length - 1, match[2] ? Number(match[2]) : body.length - 1);
          response.writeHead(206, { "content-range": `bytes ${start}-${end}/${body.length}`, "accept-ranges": "bytes" })
            .end(body.subarray(start, end + 1));
        } else response.writeHead(200).end(body);
      })().catch(() => { response.writeHead(500).end(); });
    });
    await new Promise<void>(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.addInitScript(() => {
        const host = window as unknown as { gridReads: number };
        host.gridReads = 0;
        const post = Object.getOwnPropertyDescriptor(Worker.prototype, "postMessage")?.value as typeof Worker.prototype.postMessage;
        Worker.prototype.postMessage = function (request: WorkerRequest, transfer?: Transferable[] | StructuredSerializeOptions): void {
          if (request.operation === "sampleGrid") host.gridReads++;
          Reflect.apply(post, this, [request, transfer]);
        };
      });
      await page.goto(`http://127.0.0.1:${address.port}/wiggle/?widgets=navigation`);
      const zoomIn = page.getByRole("button", { name: "Zoom in", exact: true });
      await zoomIn.waitFor();
      if (transientFailure) {
        await page.locator("#error").waitFor({ state: "visible" });
        assert.equal(await page.locator("#loading-percent").innerText(), "View unavailable");
        assert.equal(await page.locator("#detail-limit").isHidden(), true);
        const failedRequests = detailRequests;
        assert.ok(failedRequests > 0, "The fixture must fail a real detail request.");
        available = true;
        await page.locator("#error").waitFor({ state: "hidden" });
        assert.ok(detailRequests > failedRequests, "Recovery must retry the failed source before clearing the error.");
      }
      await page.waitForFunction(() => document.querySelector("#loading-percent")?.textContent === "Ready");
      const before = await centerPixel(page);
      const readsBefore = await page.evaluate(() => (window as unknown as { gridReads: number }).gridReads);
      // Keep the input rapid even when Playwright's round trips are delayed.
      await zoomIn.evaluate(element => {
        if (!(element instanceof HTMLButtonElement)) throw new Error("Expected a zoom button.");
        for (let zoom = 0; zoom < 9; zoom++) element.click();
      });
      await page.waitForFunction(count => (window as unknown as { gridReads: number }).gridReads > count, readsBefore);
      if (!transientFailure) await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "visible" });
      await page.waitForFunction(() => document.querySelector("#loading-percent")?.textContent === "Ready", {}, { timeout: 15000 });
      await page.evaluate(() => new Promise(resolveFrame => requestAnimationFrame(() => requestAnimationFrame(resolveFrame))));
      const after = await centerPixel(page);
      assert.ok(after.slice(0, 3).every(value => value > 180), `Ready displayed coarse pixels: ${after.join(",")}`);
      assert.ok(before.slice(0, 3).every(value => value < 180));
      const reads = await page.evaluate(() => (window as unknown as { gridReads: number }).gridReads);
      assert.ok(reads >= 1 && reads <= 2, `one settled zoom created ${reads} grid reads`);
      assert.ok(detailRequests <= 4, `one settled zoom created ${detailRequests} raster requests`);
      assert.equal(await page.locator("#error").isHidden(), true);
      if (!transientFailure) {
        await page.evaluate(async () => {
          const sdk = await import(new URL("data/data.js", location.href).href) as typeof DataApi;
          const loader = sdk.createWorkerDataLoader();
          try {
            const opened = await loader.fields.open({ kind: "url", url: new URL("detail.tif", location.href).href });
            const batch = await loader.fields.read(opened.fieldId, { width: 4, height: 2 });
            if (batch.kind !== "scalar" || !batch.values.every(value => value === 5000)) throw new Error("Standalone data worker read failed.");
          } finally { await loader.dispose(); }
        });
        assert.equal(manifests, 1, "standalone field access must not bootstrap terrain");
      }
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ test: "zoom-presentation", transientFailure, reads, detailRequests, before, after }));
    } finally {
      await page.close();
      await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
    }
  }
} finally { await browser.close(); }

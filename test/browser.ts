import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { writeArrayBuffer } from "geotiff";
import { chromium, type Page } from "playwright";
import { atmosphereOceanFixture } from "./scientific-fixtures.ts";

const root = resolve(fileURLToPath(new URL("../dist/", import.meta.url)));
const terrain = Buffer.from(writeArrayBuffer(Float32Array.of(-4_000, -500, 500, 4_000, -3_000, -250, 250, 3_000), {
  width: 4,
  height: 2,
  GTRasterTypeGeoKey: 1,
  GeographicTypeGeoKey: 4326,
  ModelPixelScale: [90, 90, 0],
  ModelTiepoint: [0, 0, 0, -180, 90, 0],
}));
const manifest = {
  overview: {
    name: "Test global terrain",
    citationUrl: "https://example.test/terrain",
    surface: "Global land and seafloor",
    arcSeconds: 324_000,
    probe: [0, 0],
    horizontalCrs: "EPSG:4326",
    verticalDatum: "EGM2008",
    units: "m",
    resolutionArcMinutes: 5_400,
    width: 4,
    height: 2,
    client: { type: "url", url: "../overview.tif" },
    adapter: { type: "geotiff" },
  },
  sources: [{
    name: "Test global terrain",
    citationUrl: "https://example.test/terrain",
    surface: "Global land and seafloor",
    arcSeconds: 15,
    probe: [0, 0],
    client: { type: "url", url: "../overview.tif" },
    adapter: { type: "geotiff" },
  }],
};
const littleEndianFloats = (values: number[]): Buffer => {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
  return bytes;
};
const zarrMetadata = Buffer.from(JSON.stringify({
  zarr_consolidated_format: 1,
  metadata: {
    ".zgroup": { zarr_format: 2 },
    ".zattrs": {},
    "time/.zarray": { chunks: [2], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2], zarr_format: 2 },
    "time/.zattrs": { _ARRAY_DIMENSIONS: ["time"], axis: "T", standard_name: "time", units: "hours since 2000-01-01" },
    "pressure/.zarray": { chunks: [2], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2], zarr_format: 2 },
    "pressure/.zattrs": { _ARRAY_DIMENSIONS: ["pressure"], axis: "Z", positive: "down", standard_name: "air_pressure", units: "hPa" },
    "lat/.zarray": { chunks: [2], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2], zarr_format: 2 },
    "lat/.zattrs": { _ARRAY_DIMENSIONS: ["lat"], axis: "Y", standard_name: "latitude", units: "degrees_north" },
    "lon/.zarray": { chunks: [3], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [3], zarr_format: 2 },
    "lon/.zattrs": { _ARRAY_DIMENSIONS: ["lon"], axis: "X", standard_name: "longitude", units: "degrees_east" },
    "air_temperature/.zarray": { chunks: [1, 1, 2, 3], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2, 2, 2, 3], zarr_format: 2 },
    "air_temperature/.zattrs": { _ARRAY_DIMENSIONS: ["time", "pressure", "lat", "lon"], standard_name: "air_temperature", units: "K" },
    "eastward_wind/.zarray": { chunks: [1, 2, 3], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2, 2, 3], zarr_format: 2 },
    "eastward_wind/.zattrs": { _ARRAY_DIMENSIONS: ["time", "lat", "lon"], standard_name: "eastward_wind", units: "m s-1" },
    "northward_wind/.zarray": { chunks: [1, 2, 3], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2, 2, 3], zarr_format: 2 },
    "northward_wind/.zattrs": { _ARRAY_DIMENSIONS: ["time", "lat", "lon"], standard_name: "northward_wind", units: "m s-1" },
    "eastward_sea_water_velocity/.zarray": { chunks: [1, 2, 3], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2, 2, 3], zarr_format: 2 },
    "eastward_sea_water_velocity/.zattrs": { _ARRAY_DIMENSIONS: ["time", "lat", "lon"], standard_name: "eastward_sea_water_velocity", units: "m s-1" },
    "northward_sea_water_velocity/.zarray": { chunks: [1, 2, 3], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2, 2, 3], zarr_format: 2 },
    "northward_sea_water_velocity/.zattrs": { _ARRAY_DIMENSIONS: ["time", "lat", "lon"], standard_name: "northward_sea_water_velocity", units: "m s-1" },
  },
}));
const zarrObjects = new Map<string, Buffer>([
  [".zmetadata", zarrMetadata],
  ["time/0", littleEndianFloats([0, 6])],
  ["pressure/0", littleEndianFloats([1000, 500])],
  ["lat/0", littleEndianFloats([34.5, 35.5])],
  ["lon/0", littleEndianFloats([-120, -40, 0])],
  ["air_temperature/0.0.0.0", littleEndianFloats([280, 281, 282, 283, 284, 285])],
  ["air_temperature/0.1.0.0", littleEndianFloats([270, 271, 272, 273, 274, 275])],
  ["air_temperature/1.0.0.0", littleEndianFloats([286, 287, 288, 289, 290, 291])],
  ["air_temperature/1.1.0.0", littleEndianFloats([276, 277, 278, 279, 280, 281])],
  ["eastward_wind/0.0.0", littleEndianFloats([-8, -8, -8, 12, 12, 12])],
  ["eastward_wind/1.0.0", littleEndianFloats([-9, -9, -9, 13, 13, 13])],
  ["northward_wind/0.0.0", littleEndianFloats([4, 4, 4, -4, -4, -4])],
  ["northward_wind/1.0.0", littleEndianFloats([5, 5, 5, -3, -3, -3])],
  ["eastward_sea_water_velocity/0.0.0", littleEndianFloats([0, 0.2, 0, 0, 1.5, 0])],
  ["eastward_sea_water_velocity/1.0.0", littleEndianFloats([0, 0.3, 0, 0, 1.6, 0])],
  ["northward_sea_water_velocity/0.0.0", littleEndianFloats([0, 0.05, 0, 0, 0.4, 0])],
  ["northward_sea_water_velocity/1.0.0", littleEndianFloats([0, 0.08, 0, 0, 0.5, 0])],
]);

const mime: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
};
let documentRequests = 0;
const missingMetadata = Promise.withResolvers<void>();
const benchmarkDurationMs = Number(process.env.WIGGLE_BENCHMARK_DURATION_MS ?? 60_000);
if (!Number.isFinite(benchmarkDurationMs) || benchmarkDurationMs < 1_000) throw new Error("Invalid browser benchmark duration.");

function sendRange(response: ServerResponse, body: Buffer, range: string | undefined, contentType: string): void {
  const match = /^bytes=(\d+)-(\d*)$/u.exec(range ?? "");
  if (!match) {
    response.writeHead(200, { "content-type": contentType, "accept-ranges": "bytes" }).end(body);
    return;
  }
  const start = Number(match[1]);
  const end = match[2] === "" ? body.length - 1 : Math.min(Number(match[2]), body.length - 1);
  response.writeHead(206, {
    "content-type": contentType,
    "content-range": `bytes ${start}-${end}/${body.length}`,
    "content-length": end - start + 1,
    "accept-ranges": "bytes",
  }).end(body.subarray(start, end + 1));
}

async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
  if (pathname === "/wiggle/") documentRequests++;
  if (pathname === "/wiggle/manifests/terrain.json") {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(manifest));
    return;
  }
  if (pathname === "/wiggle/overview.tif") {
    sendRange(response, terrain, request.headers.range, "image/tiff");
    return;
  }
  if (pathname.startsWith("/wiggle/missing.zarr/")) {
    await missingMetadata.promise;
    response.writeHead(404).end();
    return;
  }
  if (pathname.startsWith("/wiggle/test.zarr/")) {
    const body = zarrObjects.get(pathname.slice("/wiggle/test.zarr/".length));
    if (!body) response.writeHead(404).end();
    else response.writeHead(200, { "content-length": body.length, "content-type": "application/octet-stream" }).end(body);
    return;
  }
  const relative = pathname === "/wiggle/" ? "index.html" : pathname.replace(/^\/wiggle\//u, "");
  const file = resolve(root, relative);
  if (!pathname.startsWith("/wiggle/") || !file.startsWith(root + sep)) {
    response.writeHead(404).end();
    return;
  }
  try {
    const body = await readFile(file);
    sendRange(response, body, request.headers.range, mime[extname(file)] ?? "application/octet-stream");
  } catch {
    response.writeHead(404).end();
  }
}

const server = createServer((request, response) => void respond(request, response));

function settled(page: Page): Promise<unknown> {
  return page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function chooseView(page: Page, name: string): Promise<void> {
  const button = page.getByRole("button", { name, exact: true });
  await button.click();
  await settled(page);
  assert.equal(await button.getAttribute("aria-pressed"), "true");
}

await new Promise<void>((resolveListen, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolveListen);
});
const address = server.address() as AddressInfo;
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROME_PATH
  ? { executablePath: process.env.PLAYWRIGHT_CHROME_PATH }
  : undefined);
const page = await browser.newPage({ viewport: { width: 1_280, height: 800 } });
const errors: string[] = [];
let expectedOfflineFailure = false;
page.on("pageerror", error => errors.push(error.message));
page.on("requestfailed", request => {
  const failure = request.failure()?.errorText;
  if (!expectedOfflineFailure && failure !== "net::ERR_ABORTED") errors.push(`${request.method()} ${request.url()} ${failure ?? "failed"}`);
});
page.on("console", message => {
  if (message.type() === "error" && !expectedOfflineFailure) errors.push(`${message.text()} ${message.location().url}`);
});

try {
  await page.goto(`http://127.0.0.1:${address.port}/wiggle/`);
  await page.waitForFunction(() => document.querySelector("#status-bar")?.hasAttribute("data-loading") === true
    && (document.querySelector<HTMLProgressElement>("#loading-progress")?.value ?? 0) > 0
    && /^Loading data · \d+%$/u.test(document.querySelector("#loading-percent")?.textContent ?? ""));
  await page.waitForFunction(() => document.querySelector<HTMLProgressElement>("#loading-progress")?.hidden === true
    && document.querySelector("#loading-percent")?.textContent === "Ready");
  assert.equal(await page.getByRole("button", { name: "Tools", exact: true }).isEnabled(), true,
    [...errors, await page.locator("#error").innerText()].filter(Boolean).join("\n"));
  assert.deepEqual(await page.locator("#flat-map").boundingBox(), { x: 0, y: 0, width: 1_280, height: 800 });

  await page.getByRole("button", { name: "Tools", exact: true }).click();
  const menu = page.locator("#widget-menu");
  const inspect = menu.getByRole("checkbox", { name: "Inspect a location", exact: true });
  await inspect.press("Space");
  assert.equal(await inspect.isChecked(), true);
  assert.equal(await page.locator("#water-coverage-row").count(), 0);
  await menu.getByRole("checkbox", { name: "Water level", exact: true }).check();
  await menu.getByRole("checkbox", { name: "Map navigation", exact: true }).check();
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.locator("#widget-stack .widget:not([hidden])").evaluateAll(
    widgets => widgets.map(widget => widget.id),
  ), ["inspect-widget", "water-widget", "navigation-widget"]);
  const sourceToggle = page.locator("#source-controls").getByRole("checkbox", { name: /Test global terrain/u });
  await page.locator("#source-controls").getByText("Enabled", { exact: true }).waitFor();
  await sourceToggle.click();
  await page.locator("#source-controls").getByText("Disabled", { exact: true }).waitFor();
  assert.equal(await sourceToggle.isChecked(), false);
  await sourceToggle.click();
  await page.locator("#source-controls").getByText("Enabled", { exact: true }).waitFor();
  assert.equal(await sourceToggle.isChecked(), true);
  assert.equal(await page.locator("#sample-source").innerText(), "Test global terrain");
  await page.getByLabel("Water level in metres").fill("9000");
  await page.getByLabel("Water level in metres").press("Tab");
  await page.locator("#sample-status").filter({ hasText: /^Submerged$/u }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("water"), "9000");

  const zoomIn = page.getByRole("button", { name: "Zoom in" });
  const loading = page.getByRole("progressbar", { name: "Loading data" });
  await loading.waitFor({ state: "hidden" });
  const zoomLoading = page.waitForFunction(() => document.querySelector("#status-bar")?.hasAttribute("data-loading") === true
    && /^Loading data · \d+%$/u.test(document.querySelector("#loading-percent")?.textContent ?? ""), undefined, { timeout: 5_000 });
  for (let index = 0; index < 30; index++) {
    await zoomIn.click();
    await settled(page);
  }
  await zoomLoading;
  const detailLimit = page.locator("#detail-limit");
  await detailLimit.waitFor({ state: "visible" });
  assert.equal(await detailLimit.innerText(), "Maximum detail reached · 15″");
  await page.getByRole("button", { name: "Zoom out" }).click();
  await detailLimit.waitFor({ state: "hidden" });

  await page.getByRole("button", { name: "Tools", exact: true }).click();
  await menu.getByRole("checkbox", { name: "Scientific layer", exact: true }).check();
  await page.keyboard.press("Escape");
  await page.locator("#field-file").setInputFiles({ name: "atmosphere-ocean.nc", mimeType: "application/x-netcdf", buffer: atmosphereOceanFixture() });
  await page.getByRole("button", { name: "Open layer", exact: true }).click();
  await page.locator("#field-status").getByText(/scalar/u).waitFor();
  assert.equal(await page.locator("#field-axes input[name=time]").count(), 1);
  assert.equal(await page.locator("#field-vector").isHidden(), true);
  assert.equal(await page.locator('label[for="field-vector"]').isHidden(), true);
  await page.locator("#field-variable").selectOption({ label: "air_temperature" });
  await page.locator("#field-status").getByText(/scalar/u).waitFor();
  await page.locator("#field-reading-row").waitFor({ state: "visible" });
  assert.match(await page.locator("#field-reading-name").innerText(), /720×360 overview/u);
  assert.match(await page.locator("#field-reading").innerText(), /K$/u);
  await page.getByLabel("Opacity", { exact: true }).fill("0.45");
  await page.getByLabel("Visible", { exact: true }).uncheck();
  await page.locator("#field-reading-row").waitFor({ state: "hidden" });
  await page.getByLabel("Visible", { exact: true }).check();
  await page.locator("#field-status").getByText(/scalar/u).waitFor();
  const timeControl = page.locator("#field-axes input[name=time]");
  assert.equal(await page.getByLabel("Opacity", { exact: true }).inputValue(), "0.45");
  const firstTime = await timeControl.inputValue();
  await page.getByLabel("Animate time", { exact: true }).check();
  await page.waitForFunction(initial => document.querySelector<HTMLInputElement>("#field-axes input[name=time]")?.value !== initial, firstTime);
  assert.notEqual(await timeControl.inputValue(), firstTime);
  const animation = await page.evaluate(durationMs => new Promise<{ frames: number; p95Ms: number }>(resolveAnimation => {
    const samples: number[] = [];
    const started = performance.now();
    let previous = started;
    const frame = (now: number): void => {
      samples.push(now - previous);
      previous = now;
      if (now - started < durationMs) requestAnimationFrame(frame);
      else {
        samples.sort((first, second) => first - second);
        resolveAnimation({ frames: samples.length, p95Ms: samples[Math.ceil(samples.length * 0.95) - 1] ?? Number.NaN });
      }
    };
    requestAnimationFrame(frame);
  }), benchmarkDurationMs);
  process.stdout.write(`${JSON.stringify({ benchmark: "animated-field-frame", durationSeconds: benchmarkDurationMs / 1_000, ...animation })}\n`);
  if (benchmarkDurationMs >= 60_000) {
    assert.ok(animation.p95Ms <= 33, `animated field p95 frame time was ${animation.p95Ms} ms`);
  }
  await page.getByLabel("Animate time", { exact: true }).uncheck();
  await timeControl.fill("1");
  await page.locator("#field-variable").selectOption({ label: "eastward_sea_water_velocity" });
  assert.equal(await timeControl.inputValue(), "1");
  await page.locator("#field-status").getByText(/scalar/u).waitFor();
  await page.locator("#field-variable").selectOption({ label: "air_temperature" });
  await page.getByLabel("Contours", { exact: true }).check();
  await page.locator("#field-status").getByText(/lines/u).waitFor();
  await page.getByLabel("Contours", { exact: true }).uncheck();
  await chooseView(page, "Cross-section");
  await page.locator("#field-status").getByText(/section/u).waitFor();
  await page.locator("#profile").waitFor({ state: "visible" });
  await chooseView(page, "Flat map");
  assert.equal(await timeControl.inputValue(), "1");
  await page.locator("#field-file").setInputFiles([]);
  await page.locator("#field-url").fill(`http://127.0.0.1:${address.port}/wiggle/missing.zarr/`);
  await page.getByRole("button", { name: "Open layer", exact: true }).click();
  await page.locator("#field-status").getByText(/Opening field/u).waitFor();
  await chooseView(page, "Cross-section");
  await page.locator("#profile").waitFor({ state: "visible" });
  assert.equal(await page.locator("#field-axes input").count(), 0);
  assert.equal(await page.locator("#field-provenance").isHidden(), true);
  missingMetadata.resolve();
  await page.locator("#field-status").getByText(/Expected Zarr/u).waitFor();
  assert.equal(await page.locator("#field-status").getAttribute("role"), "alert");
  await chooseView(page, "Flat map");
  assert.equal(await page.locator("#error").isHidden(), true);
  assert.match(await page.locator("#field-status").innerText(), /Expected Zarr/u);
  await page.locator("#field-url").fill(`http://127.0.0.1:${address.port}/wiggle/test.zarr/`);
  await page.getByRole("button", { name: "Open layer", exact: true }).click();
  await page.locator("#field-status").getByText(/test\.zarr\/ · scalar/u).waitFor();
  assert.equal(await page.locator("#field-source").getAttribute("href"),
    `http://127.0.0.1:${address.port}/wiggle/test.zarr/`);
  assert.equal(await page.locator("#field-vector").isHidden(), true);
  await page.locator("#field-variable").selectOption({ label: "air_temperature" });
  assert.equal(await page.locator('#field-axes input[name="pressure"]').count(), 1);
  await page.getByLabel("Animate time", { exact: true }).check();
  await page.waitForTimeout(900);
  await page.getByLabel("Animate time", { exact: true }).uncheck();
  await page.locator("#field-variable").selectOption({ label: "eastward_sea_water_velocity" });
  await page.locator("#field-status").getByText(/scalar/u).waitFor();
  await chooseView(page, "Cross-section");
  await page.locator("#field-status").getByText(/axis-only decode/u).waitFor();
  await chooseView(page, "Flat map");
  const browserStorage = await page.evaluate(async () => {
    const requests: string[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      requests.push(...(await cache.keys()).map(request => request.url));
    }
    const opfs: string[] = [];
    if (navigator.storage.getDirectory) {
      const root = await navigator.storage.getDirectory();
      for await (const name of root.keys()) opfs.push(name);
    }
    return { databases: await indexedDB.databases(), localStorage: localStorage.length, opfs, requests };
  });
  assert.ok(browserStorage.requests.every(url => !/overview\.tif|test\.zarr/u.test(url)));
  assert.equal(browserStorage.localStorage, 0);
  assert.deepEqual(browserStorage.databases, []);
  assert.deepEqual(browserStorage.opfs, []);

  await chooseView(page, "Globe");
  await page.locator("#globe-surface canvas").first().waitFor();
  await page.locator("#field-status").getByText(/scalar/u).waitFor();
  await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });
  await chooseView(page, "Flat map");
  await chooseView(page, "Globe");

  await page.goBack();
  await page.locator("#flat-map").waitFor();
  assert.equal(new URL(page.url()).searchParams.has("view"), false);
  await page.goForward();
  await page.locator("#globe-surface canvas").first().waitFor();
  assert.equal(await page.locator("#globe-surface canvas").count(), 1);
  assert.equal(await page.locator("#flat-map .ol-viewport").count(), 1);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Tools", exact: true }).click();
  assert.equal(await menu.getByRole("button", { name: "Clear app cache" }).count(), 1);
  await page.keyboard.press("Escape");
  const dock = await page.locator("#terrain-widgets").boundingBox();
  const statusBar = await page.locator("#status-bar").boundingBox();
  assert.equal(dock?.width, 390);
  assert.equal(dock === null ? 0 : dock.y + dock.height, statusBar?.y);

  const drawer = page.getByRole("button", { name: "Expand widgets" });
  await page.waitForFunction(() => document.querySelector<HTMLElement>("#widget-stack")?.inert === true);
  await drawer.press("Enter");
  await page.getByRole("button", { name: "Collapse widgets" }).waitFor();
  await page.getByRole("spinbutton", { name: "Water level in metres" }).waitFor();

  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });
  await page.locator("#globe-surface canvas").first().waitFor();
  assert.equal(await page.getByRole("button", { name: "Globe", exact: true }).getAttribute("aria-pressed"), "true");
  assert.ok(documentRequests >= 3, "Online navigation did not revalidate the cached application entry point.");
  expectedOfflineFailure = true;
  await page.context().setOffline(true);
  await page.reload();
  await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });
  await page.locator("#error").waitFor({ state: "visible" });
  await page.context().setOffline(false);
  expectedOfflineFailure = false;
  await page.reload();
  await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });

  const navigation = page.waitForEvent("framenavigated");
  await page.getByRole("button", { name: "Tools", exact: true }).click();
  await menu.getByRole("button", { name: "Clear app cache" }).click();
  await navigation;
  await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
}

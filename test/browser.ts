import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { writeArrayBuffer } from "geotiff";
import { chromium, type Page } from "playwright";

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
    "time/.zattrs": { _ARRAY_DIMENSIONS: ["time"], units: "hours since 2000-01-01" },
    "lat/.zarray": { chunks: [2], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2], zarr_format: 2 },
    "lat/.zattrs": { _ARRAY_DIMENSIONS: ["lat"], units: "degrees_north" },
    "lon/.zarray": { chunks: [3], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [3], zarr_format: 2 },
    "lon/.zattrs": { _ARRAY_DIMENSIONS: ["lon"], units: "degrees_east" },
    "temperature/.zarray": { chunks: [1, 2, 3], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2, 2, 3], zarr_format: 2 },
    "temperature/.zattrs": { _ARRAY_DIMENSIONS: ["time", "lat", "lon"], units: "K" },
  },
}));
const zarrObjects = new Map<string, Buffer>([
  [".zmetadata", zarrMetadata],
  ["time/0", littleEndianFloats([0, 6])],
  ["lat/0", littleEndianFloats([-45, 45])],
  ["lon/0", littleEndianFloats([-120, 0, 120])],
  ["temperature/0.0.0", littleEndianFloats([280, 281, 282, 283, 284, 285])],
  ["temperature/1.0.0", littleEndianFloats([286, 287, 288, 289, 290, 291])],
]);

function netcdfFixture(): Buffer {
  const floats = (values: number[]): Buffer => {
    const bytes = Buffer.alloc(values.length * 4);
    values.forEach((value, index) => bytes.writeFloatBE(value, index * 4));
    return bytes;
  };
  const data = [floats([0, 6]), floats([-45, 45]), floats([-120, 0, 120]),
    floats([280, 281, 282, 283, 284, 285, 286, 287, 288, 289, 290, 291]),
    floats([0.2, 0.25, 0.3, 0.2, 0.25, 0.3, 0.3, 0.35, 0.4, 0.3, 0.35, 0.4]),
    floats([0.1, 0.1, 0.1, 0.15, 0.15, 0.15, 0.1, 0.1, 0.1, 0.15, 0.15, 0.15])];
  const header = (begins: number[]): Buffer => {
    const bytes: number[] = [];
    const u32 = (value: number): void => { bytes.push(value >>> 24, value >>> 16 & 255, value >>> 8 & 255, value & 255); };
    const name = (value: string): void => {
      const encoded = Buffer.from(value);
      u32(encoded.length);
      bytes.push(...encoded);
      while (bytes.length % 4) bytes.push(0);
    };
    const absent = (): void => { u32(0); u32(0); };
    const attributes = (entries: [string, string][]): void => {
      if (entries.length === 0) return absent();
      u32(12);
      u32(entries.length);
      for (const [key, value] of entries) {
        name(key);
        u32(2);
        const encoded = Buffer.from(value);
        u32(encoded.length);
        bytes.push(...encoded);
        while (bytes.length % 4) bytes.push(0);
      }
    };
    const variable = (variableName: string, dimensions: number[], attrs: [string, string][], size: number, begin: number): void => {
      name(variableName);
      u32(dimensions.length);
      dimensions.forEach(u32);
      attributes(attrs);
      u32(5);
      u32(size);
      u32(begin);
    };
    bytes.push(0x43, 0x44, 0x46, 1);
    u32(0);
    u32(10);
    u32(3);
    for (const [dimension, length] of [["time", 2], ["lat", 2], ["lon", 3]] as const) { name(dimension); u32(length); }
    absent();
    u32(11);
    u32(6);
    variable("time", [0], [["units", "hours since 2000-01-01"], ["calendar", "standard"]], data[0]?.length ?? 0, begins[0] ?? 0);
    variable("lat", [1], [["units", "degrees_north"]], data[1]?.length ?? 0, begins[1] ?? 0);
    variable("lon", [2], [["units", "degrees_east"]], data[2]?.length ?? 0, begins[2] ?? 0);
    variable("temperature", [0, 1, 2], [["units", "K"]], data[3]?.length ?? 0, begins[3] ?? 0);
    variable("eastward_wind", [0, 1, 2], [["units", "m s-1"]], data[4]?.length ?? 0, begins[4] ?? 0);
    variable("northward_wind", [0, 1, 2], [["units", "m s-1"]], data[5]?.length ?? 0, begins[5] ?? 0);
    return Buffer.from(bytes);
  };
  const empty = header([]);
  let offset = empty.length;
  const begins = data.map(buffer => {
    const begin = offset;
    offset += buffer.length;
    return begin;
  });
  return Buffer.concat([header(begins), ...data]);
}
const mime: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
};
let documentRequests = 0;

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
  if (!expectedOfflineFailure) errors.push(`${request.method()} ${request.url()} ${request.failure()?.errorText ?? "failed"}`);
});
page.on("console", message => {
  if (message.type() === "error" && !expectedOfflineFailure) errors.push(`${message.text()} ${message.location().url}`);
});

try {
  await page.goto(`http://127.0.0.1:${address.port}/wiggle/`);
  const loading = page.getByRole("progressbar", { name: "Loading terrain" });
  assert.match(await page.locator("#loading-percent").innerText(), /^\d+%$/u);
  await loading.waitFor({ state: "hidden" });
  assert.equal(await page.locator("#loading-percent").innerText(), "100%");
  assert.equal(await page.getByRole("button", { name: "Tools", exact: true }).isEnabled(), true,
    [...errors, await page.locator("#error").innerText()].filter(Boolean).join("\n"));
  assert.deepEqual(await page.locator("#flat-map").boundingBox(), { x: 0, y: 0, width: 1_280, height: 800 });

  await page.getByRole("button", { name: "Tools", exact: true }).click();
  const menu = page.locator("#widget-menu");
  await menu.getByRole("checkbox", { name: "Inspect a location", exact: true }).check();
  await menu.getByRole("checkbox", { name: "Water level", exact: true }).check();
  await menu.getByRole("checkbox", { name: "Map navigation", exact: true }).check();
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.locator("#widget-stack .widget:not([hidden])").evaluateAll(
    widgets => widgets.map(widget => widget.id),
  ), ["inspect-widget", "water-widget", "navigation-widget"]);
  const sourceToggle = page.locator("#source-controls").getByRole("checkbox", { name: /Test global terrain/u });
  await sourceToggle.uncheck();
  await page.locator("#source-controls").getByText("Disabled", { exact: true }).waitFor();
  await sourceToggle.check();
  await page.locator("#source-controls").getByText("Enabled", { exact: true }).waitFor();
  assert.equal(await page.locator("#sample-source").innerText(), "Test global terrain");
  await page.getByLabel("Water level in metres").fill("9000");
  await page.getByLabel("Water level in metres").press("Tab");
  assert.equal(await page.locator("#sample-status").innerText(), "Submerged");

  const zoomIn = page.getByRole("button", { name: "Zoom in" });
  for (let index = 0; index < 30; index++) {
    await zoomIn.click();
    await settled(page);
  }
  const detailLimit = page.locator("#detail-limit");
  await detailLimit.waitFor({ state: "visible" });
  assert.equal(await detailLimit.innerText(), "Maximum detail reached · 15″");
  await page.getByRole("button", { name: "Zoom out" }).click();
  await detailLimit.waitFor({ state: "hidden" });

  await page.getByRole("button", { name: "Tools", exact: true }).click();
  await menu.getByRole("checkbox", { name: "Scientific layer", exact: true }).check();
  await page.keyboard.press("Escape");
  await page.locator("#field-file").setInputFiles({ name: "atmosphere.nc", mimeType: "application/x-netcdf", buffer: netcdfFixture() });
  await page.getByRole("button", { name: "Open layer", exact: true }).click();
  await page.locator("#field-status").getByText(/scalar/u).waitFor();
  assert.equal(await page.locator("#field-axes input[name=time]").count(), 1);
  await page.locator("#field-variable").selectOption({ label: "eastward_wind" });
  await page.locator("#field-vector").selectOption({ label: "northward_wind" });
  await page.locator("#field-status").getByText(/vector/u).waitFor();
  const animation = await page.evaluate(() => new Promise<{ frames: number; p95Ms: number }>(resolveAnimation => {
    const samples: number[] = [];
    const started = performance.now();
    let previous = started;
    const frame = (now: number): void => {
      samples.push(now - previous);
      previous = now;
      if (now - started < 60_000) requestAnimationFrame(frame);
      else {
        samples.sort((first, second) => first - second);
        resolveAnimation({ frames: samples.length, p95Ms: samples[Math.ceil(samples.length * 0.95) - 1] ?? Number.NaN });
      }
    };
    requestAnimationFrame(frame);
  }));
  process.stdout.write(`${JSON.stringify({ benchmark: "animated-field-frame", durationSeconds: 60, ...animation })}\n`);
  assert.ok(animation.p95Ms <= 33, `animated field p95 frame time was ${animation.p95Ms} ms`);
  await page.locator("#field-vector").selectOption("");
  await page.locator("#field-variable").selectOption({ label: "temperature" });
  await page.getByLabel("Contours", { exact: true }).check();
  await page.locator("#field-status").getByText(/lines/u).waitFor();
  await page.getByLabel("Contours", { exact: true }).uncheck();
  await page.locator("#field-file").setInputFiles([]);
  await page.locator("#field-url").fill(`http://127.0.0.1:${address.port}/wiggle/test.zarr/`);
  await page.getByRole("button", { name: "Open layer", exact: true }).click();
  await page.locator("#field-status").getByText(/scalar/u).waitFor();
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

  await chooseView(page, "Cross-section");
  await page.locator("#profile").waitFor({ state: "visible" });
  await chooseView(page, "Globe");
  await page.locator("#globe-surface canvas").first().waitFor();
  await page.getByRole("progressbar", { name: "Loading terrain" }).waitFor({ state: "hidden" });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Tools", exact: true }).click();
  assert.equal(await menu.getByRole("button", { name: "Clear app cache" }).count(), 1);
  await page.keyboard.press("Escape");
  const dock = await page.locator("#terrain-widgets").boundingBox();
  assert.equal(dock?.width, 390);
  assert.equal(dock === null ? 0 : dock.y + dock.height, 844);

  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await page.getByRole("progressbar", { name: "Loading terrain" }).waitFor({ state: "hidden" });
  assert.ok(documentRequests >= 3, "Online navigation did not revalidate the cached application entry point.");
  expectedOfflineFailure = true;
  await page.context().setOffline(true);
  await page.reload();
  await page.getByRole("progressbar", { name: "Loading terrain" }).waitFor({ state: "hidden" });
  await page.locator("#error").waitFor({ state: "visible" });
  await page.context().setOffline(false);
  expectedOfflineFailure = false;
  await page.reload();
  await page.getByRole("progressbar", { name: "Loading terrain" }).waitFor({ state: "hidden" });

  const navigation = page.waitForEvent("framenavigated");
  await page.getByRole("button", { name: "Tools", exact: true }).click();
  await menu.getByRole("button", { name: "Clear app cache" }).click();
  await navigation;
  await page.getByRole("progressbar", { name: "Loading terrain" }).waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
}

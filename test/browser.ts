import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { writeArrayBuffer } from "geotiff";
import { chromium, type Page } from "playwright";
import { snowCatalog, snowFixture, snowJanuaryAsset, snowJulyAsset, snowManifest } from "./snow-fixture.ts";

const root = resolve(fileURLToPath(new URL("../dist/", import.meta.url)));
const terrain = Buffer.from(writeArrayBuffer(Float32Array.of(-4_000, -500, 500, 4_000, -3_000, -250, 250, 3_000), {
  width: 4,
  height: 2,
  GTRasterTypeGeoKey: 1,
  GeographicTypeGeoKey: 4326,
  ModelPixelScale: [90, 90, 0],
  ModelTiepoint: [0, 0, 0, -180, 90, 0],
}));
const januarySnow = await snowFixture(Uint8Array.of(0, 1, 2, 100, 3, 1, 1, 110));
const julySnow = await snowFixture(Uint8Array.of(0, 1, 1, 100, 3, 1, 2, 110));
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
const mime: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
};
let documentRequests = 0;
let observationManifestAvailable = true;
let holdObservationManifest = false;
let releaseObservationManifest: (() => void) | undefined;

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
  if (pathname === "/wiggle/manifests/snow-observations.json") {
    if (holdObservationManifest) await new Promise<void>(resolve => { releaseObservationManifest = resolve; });
    if (observationManifestAvailable) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(snowManifest));
    } else {
      response.writeHead(503).end();
    }
    return;
  }
  if (pathname === "/wiggle/snow/") {
    response.writeHead(200, { "content-type": "text/html" }).end(snowCatalog);
    return;
  }
  if (pathname === `/wiggle/snow/${snowJanuaryAsset}` || pathname === `/wiggle/snow/${snowJulyAsset}`) {
    const raster = pathname.endsWith(snowJanuaryAsset) ? januarySnow : julySnow;
    sendRange(response, raster, request.headers.range, "application/x-netcdf");
    return;
  }
  if (pathname === "/wiggle/overview.tif") {
    sendRange(response, terrain, request.headers.range, "image/tiff");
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

async function snowPixel(page: Page): Promise<number[]> {
  const screenshot = await page.screenshot({ clip: { x: 797, y: 243, width: 1, height: 1 } });
  return page.evaluate(async encoded => {
    const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const context = new OffscreenCanvas(1, 1).getContext("2d");
    if (!context) throw new Error("Unable to sample map screenshot.");
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    return Array.from(context.getImageData(0, 0, 1, 1).data);
  }, screenshot.toString("base64"));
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
page.on("pageerror", error => errors.push(error.message));
page.on("requestfailed", request => errors.push(
  `${request.method()} ${request.url()} ${request.failure()?.errorText ?? "failed"}`,
));
page.on("console", message => {
  if (message.type() === "error") errors.push(`${message.text()} ${message.location().url}`);
});

try {
  await page.goto(`http://127.0.0.1:${address.port}/wiggle/`);
  await page.waitForFunction(() => document.querySelector("#loading-percent")?.textContent !== "0%");
  assert.match(await page.locator("#loading-percent").innerText(), /^\d+%$/u);
  await page.waitForFunction(() => {
    const indicator = document.querySelector<HTMLElement>("#loading");
    return indicator?.hidden === true && document.querySelector("#loading-percent")?.textContent === "100%";
  });
  assert.equal(await page.getByRole("button", { name: "Tools", exact: true }).isEnabled(), true,
    [...errors, await page.locator("#error").innerText()].filter(Boolean).join("\n"));
  assert.deepEqual(await page.locator("#flat-map").boundingBox(), { x: 0, y: 0, width: 1_280, height: 800 });

  await page.getByRole("button", { name: "Tools", exact: true }).click();
  const menu = page.locator("#widget-menu");
  await menu.getByRole("checkbox", { name: "Inspect a location", exact: true }).check();
  await menu.getByRole("checkbox", { name: "Water level", exact: true }).check();
  await menu.getByRole("checkbox", { name: "Map navigation", exact: true }).check();
  await menu.getByRole("checkbox", { name: "Satellite snow observations", exact: true }).check();
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.locator("#widget-stack .widget:not([hidden])").evaluateAll(
    widgets => widgets.map(widget => widget.id),
  ), ["inspect-widget", "water-widget", "navigation-widget", "snow-observation-widget"]);
  try {
    await page.locator("#snow-observation-status").filter({ hasText: /Ready/u }).waitFor({ timeout: 10_000 });
  } catch (error) {
    throw new Error(`Snow observation did not become ready: ${await page.locator("#snow-observation-status").innerText()}\n`
      + errors.join("\n"), { cause: error });
  }
  await page.locator("#place").selectOption({ label: "Swiss Alps" });
  await page.getByText("Snow-free land", { exact: true }).waitFor();
  await page.locator("#snow-observation-time").fill("1");
  await page.getByText("Snow or ice on land", { exact: true }).waitFor();
  assert.match(await page.locator("#snow-observation-date").innerText(), /January 15, 2025/u);
  const januaryPixel = await snowPixel(page);
  assert.ok((januaryPixel[0] ?? 0) > 200, `Expected January snow color, got ${januaryPixel.join(", ")}.`);
  await page.locator("#snow-observation-time").fill("2");
  await page.getByText("Snow-free land", { exact: true }).waitFor();
  assert.match(await page.locator("#snow-observation-date").innerText(), /July 21, 2025/u);
  const julyPixel = await snowPixel(page);
  assert.ok((julyPixel[0] ?? 255) < (januaryPixel[0] ?? 0) - 40,
    `July map kept its January snow color. July pixel: ${julyPixel.join(", ")}.`);
  assert.equal(await page.locator("#snow-observation-asset").getAttribute("href"),
    `http://127.0.0.1:${address.port}/wiggle/snow/${snowJulyAsset}`);
  assert.equal(await page.locator("#source-controls").getByRole("checkbox", {
    name: /Test AutoSnow/u,
  }).isChecked(), true);
  const sourceToggle = page.locator("#source-controls").getByRole("checkbox", { name: /Test global terrain/u });
  await sourceToggle.uncheck();
  await page.locator("#source-controls").getByText("Disabled", { exact: true }).waitFor();
  await sourceToggle.check();
  await page.locator("#source-controls").getByText("Enabled", { exact: true }).waitFor();
  assert.equal(await page.locator("#sample-source").innerText(), "Test global terrain");
  await page.getByLabel("Water level in metres").fill("9000");
  await page.getByLabel("Water level in metres").press("Tab");
  await page.locator("#sample-status").getByText("Submerged", { exact: true }).waitFor();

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

  await chooseView(page, "Cross-section");
  await page.locator("#profile").waitFor({ state: "visible" });
  await chooseView(page, "Globe");
  await page.locator("#globe-surface canvas").first().waitFor();
  await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Tools", exact: true }).click();
  assert.equal(await menu.getByRole("button", { name: "Clear cached app and data" }).count(), 1);
  await page.keyboard.press("Escape");
  const dock = await page.locator("#terrain-widgets").boundingBox();
  assert.equal(dock?.width, 390);
  assert.equal(dock === null ? 0 : dock.y + dock.height, 844);

  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });
  assert.ok(documentRequests >= 3, "Online navigation did not revalidate the cached application entry point.");
  await page.context().setOffline(true);
  await page.reload();
  await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("button", { name: "Tools", exact: true }).isEnabled(), true);
  await chooseView(page, "Globe");
  await page.locator("#globe-surface canvas").first().waitFor();
  await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });
  await page.context().setOffline(false);

  const navigation = page.waitForEvent("framenavigated");
  await page.getByRole("button", { name: "Tools", exact: true }).click();
  await menu.getByRole("button", { name: "Clear cached app and data" }).click();
  await navigation;
  await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);

  holdObservationManifest = true;
  const slowContext = await browser.newContext({ viewport: { width: 1_280, height: 800 } });
  try {
    const slowPage = await slowContext.newPage();
    await slowPage.goto(`http://127.0.0.1:${address.port}/wiggle/`);
    await slowPage.getByRole("button", { name: "Tools", exact: true }).waitFor({ state: "visible" });
    await slowPage.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });
    assert.equal(await slowPage.getByRole("button", { name: "Globe" }).isEnabled(), true);
    assert.equal(await slowPage.locator("#snow-observation-time").isDisabled(), true);
    assert.match(await slowPage.locator("#snow-observation-status").innerText(), /Loading sources/u);
    releaseObservationManifest?.();
    holdObservationManifest = false;
    await slowPage.waitForFunction(() => {
      const input = document.querySelector<HTMLInputElement>("#snow-observation-time");
      return input !== null && !input.disabled;
    });
    assert.equal(await slowPage.locator("#snow-observation-date").innerText(), "July 21, 2025");
  } finally {
    releaseObservationManifest?.();
    holdObservationManifest = false;
    await slowContext.close();
  }

  observationManifestAvailable = false;
  const degradedContext = await browser.newContext({ viewport: { width: 1_280, height: 800 } });
  const degradedPage = await degradedContext.newPage();
  const degradedErrors: string[] = [];
  degradedPage.on("pageerror", error => degradedErrors.push(error.message));
  try {
    await degradedPage.goto(`http://127.0.0.1:${address.port}/wiggle/`);
    await degradedPage.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });
    assert.equal(await degradedPage.getByRole("button", { name: "Tools", exact: true }).isEnabled(), true);
    assert.equal(await degradedPage.locator("#error").isHidden(), true);
    await degradedPage.getByRole("button", { name: "Tools", exact: true }).click();
    await degradedPage.getByRole("checkbox", { name: "Satellite snow observations", exact: true }).check();
    await degradedPage.locator("#snow-observation-status").filter({ hasText: "Unavailable" }).waitFor();
    assert.equal(await degradedPage.locator("#snow-observation-time").isDisabled(), true);
    assert.deepEqual(degradedErrors, []);
  } finally {
    await degradedContext.close();
  }
} finally {
  await browser.close();
  await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
}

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
const mime: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
};
let documentRequests = 0;
let observationRequests = 0;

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
  if (pathname === "/wiggle/observations.json") {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(++observationRequests));
    return;
  }
  if (pathname === "/wiggle/manifests/terrain.json") {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(manifest));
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
  await page.getByRole("progressbar", { name: "Loading terrain" }).waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("button", { name: "Tools", exact: true }).isEnabled(), true,
    [...errors, await page.locator("#error").innerText()].filter(Boolean).join("\n"));
  assert.deepEqual(await page.locator("#flat-map").boundingBox(), { x: 0, y: 0, width: 1_280, height: 800 });

  await page.getByRole("button", { name: "Tools", exact: true }).click();
  const menu = page.locator("#widget-menu");
  await menu.getByRole("checkbox", { name: "Inspect a location", exact: true }).check();
  await menu.getByRole("checkbox", { name: "Water level", exact: true }).check();
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.locator("#widget-stack .widget:not([hidden])").evaluateAll(
    widgets => widgets.map(widget => widget.id),
  ), ["inspect-widget", "water-widget"]);
  const sourceToggle = page.locator("#source-controls").getByRole("checkbox", { name: /Test global terrain/u });
  await sourceToggle.uncheck();
  await page.locator("#source-controls").getByText("Disabled", { exact: true }).waitFor();
  await sourceToggle.check();
  await page.locator("#source-controls").getByText("Enabled", { exact: true }).waitFor();
  assert.equal(await page.locator("#sample-source").innerText(), "Test global terrain");
  await page.getByLabel("Water level in metres").fill("9000");
  await page.getByLabel("Water level in metres").press("Tab");
  assert.equal(await page.locator("#sample-status").innerText(), "Submerged");

  await page.locator("#zoom-in").evaluate((button: HTMLButtonElement) => {
    for (let index = 0; index < 30; index++) button.click();
  });
  await settled(page);
  await page.locator("#zoom-out").evaluate((button: HTMLButtonElement) => {
    for (let index = 0; index < 30; index++) button.click();
  });
  await settled(page);

  await chooseView(page, "Cross-section");
  await page.locator("#profile").waitFor({ state: "visible" });
  await chooseView(page, "Globe");
  await page.locator("#globe-surface canvas").first().waitFor();
  await page.getByRole("progressbar", { name: "Loading terrain" }).waitFor({ state: "hidden" });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Tools", exact: true }).click();
  assert.equal(await menu.getByRole("button", { name: "Clear cached app and data" }).count(), 1);
  await page.keyboard.press("Escape");
  const dock = await page.locator("#terrain-widgets").boundingBox();
  assert.equal(dock?.width, 390);
  assert.equal(dock === null ? 0 : dock.y + dock.height, 844);

  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await page.getByRole("progressbar", { name: "Loading terrain" }).waitFor({ state: "hidden" });
  assert.ok(documentRequests >= 3, "Online navigation did not revalidate the cached application entry point.");
  assert.deepEqual(await page.evaluate(async () => {
    const first: unknown = await (await fetch("./observations.json", { cache: "no-store" })).json();
    const second: unknown = await (await fetch("./observations.json", { cache: "no-store" })).json();
    return [first, second];
  }), [1, 2], "Observation requests must bypass the service worker's persistent cache.");
  await page.context().setOffline(true);
  await page.reload();
  await page.getByRole("progressbar", { name: "Loading terrain" }).waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("button", { name: "Tools", exact: true }).isEnabled(), true);
  await chooseView(page, "Globe");
  await page.locator("#globe-surface canvas").first().waitFor();
  await page.getByRole("progressbar", { name: "Loading terrain" }).waitFor({ state: "hidden" });
  await page.context().setOffline(false);

  const navigation = page.waitForEvent("framenavigated");
  await page.getByRole("button", { name: "Tools", exact: true }).click();
  await menu.getByRole("button", { name: "Clear cached app and data" }).click();
  await navigation;
  await page.getByRole("progressbar", { name: "Loading terrain" }).waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
}

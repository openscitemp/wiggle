import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { writeArrayBuffer } from "geotiff";
import { chromium, type Locator, type Page } from "playwright";
import { checkAnimation } from "./animation-benchmark.ts";
import { atmosphereOceanFixture, pddForcingFixture, scenarioConstantsFixture, scenarioForcingFixture } from "./scientific-fixtures.ts";
import { POWER_CLIMATOLOGY } from "../src/data/scientific-catalog.ts";
import { zarrObjects } from "./zarr-fixture.ts";
import reference from "./snow17-reference.json" with { type: "json" };
import type { WorkerOperations, WorkerRequest, WorkerResponse } from "../src/data/worker-protocol.ts";

const root = resolve(fileURLToPath(new URL("../dist/", import.meta.url)));
const forcingFiles = new Map([["/wiggle/forcing-first.nc", scenarioForcingFixture([10, 90])],
  ["/wiggle/forcing-second.nc", scenarioForcingFixture([80, 20])], ["/wiggle/forcing-climate.nc", pddForcingFixture()]]);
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
const missingMetadata = Promise.withResolvers<void>();
const visibleFieldChunks = Promise.withResolvers<void>();
const browserMode = process.env.WIGGLE_BROWSER_MODE ?? "all";
if (!["all", "animation", "functional", "app", "shell", "terrain", "scenarios"].includes(browserMode)) {
  throw new Error("Invalid browser test mode.");
}
const benchmarkDurationMs = Number(process.env.WIGGLE_BENCHMARK_DURATION_MS ?? 60_000);
if (!Number.isFinite(benchmarkDurationMs) || benchmarkDurationMs < 1_000) throw new Error("Invalid browser benchmark duration.");
if (browserMode === "animation" && benchmarkDurationMs < 60_000) throw new Error("The animation check requires at least 60 seconds.");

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
  const forcing = forcingFiles.get(pathname);
  if (forcing) {
    sendRange(response, forcing, request.headers.range, "application/octet-stream");
    return;
  }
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
  if (pathname.startsWith("/wiggle/missing.zarr/")) {
    await missingMetadata.promise;
    response.writeHead(404).end();
    return;
  }
  if (pathname.startsWith("/wiggle/test.zarr/")) {
    const body = zarrObjects.get(pathname.slice("/wiggle/test.zarr/".length));
    if (body && /\/\d+\.\d/u.test(pathname)) await visibleFieldChunks.promise;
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

async function scenarioWorker(page: Page): Promise<void> {
  const workerFile = (await readdir(resolve(root, "assets"))).find(name => /^worker-.*\.js$/u.test(name));
  assert.ok(workerFile);
  const names = ["scf", "mfmax", "mfmin", "uadj", "si", "nmf", "tipm", "mbase", "pxtemp", "plwhc", "daygm",
    ...Array.from({ length: 11 }, (_, index) => `adc${index + 1}`)];
  const result = await page.evaluate(async ({ url, bytes, parameters }) => {
    const worker = new Worker(url, { type: "module" });
    let nextId = 0;
    const pending = new Map<number, (error: Error | null, result?: unknown) => void>();
    worker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
      const response = event.data;
      if ("progress" in response) return;
      pending.get(response.id)?.(response.ok ? null : new Error(response.error.message), response.ok ? response.result : undefined);
    });
    worker.addEventListener("error", event => {
      for (const finish of pending.values()) finish(new Error(event.message));
    });
    function request<Operation extends keyof WorkerOperations>(operation: Operation,
      args: WorkerOperations[Operation]["arguments"]): Promise<WorkerOperations[Operation]["result"]> {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => pending.get(id)?.(new Error("Scenario worker timeout")), 10_000);
        pending.set(id, (error, result) => {
          clearTimeout(timer);
          pending.delete(id);
          if (error) reject(error);
          else resolve(result as WorkerOperations[Operation]["result"]);
        });
        worker.postMessage({ id, operation, arguments: args });
      });
    }
    try {
      const field = await request("openField", [{ kind: "file", name: "forcing.nc", bytes: Uint8Array.from(bytes).buffer }]);
      const scenario = await request("openScenario", [{ model: "snow17", parameters,
        grid: { bounds: [-0.5, 49.5, 1.5, 51.5], width: 2, height: 2 }, inputs: Object.fromEntries(field.metadata.variables.map(variable =>
          [variable.name, { field, selection: { variableId: variable.id }, resampling: variable.name === "land_mask" ? "nearest" : "linear" }])) }]);
      const first = await request("advanceScenario", [scenario.scenarioId, { date: "2026-01-01T00:00:00Z", hours: 24 }]);
      const second = await request("advanceScenario", [scenario.scenarioId, { date: "2026-01-02T00:00:00Z", hours: 24,
        selections: { temperature: { variableId: field.metadata.variables.find(variable => variable.name === "temperature")?.id, indices: { time: 1 } },
          precipitation: { variableId: field.metadata.variables.find(variable => variable.name === "precipitation")?.id, indices: { time: 1 } } } }]);
      await request("resetScenario", [scenario.scenarioId]);
      const reset = await request("advanceScenario", [scenario.scenarioId, { date: "2026-01-01T00:00:00Z", hours: 24 }]);
      await request("resetScenario", [scenario.scenarioId]);
      const short = await request("advanceScenario", [scenario.scenarioId, { date: "2026-01-01T00:00:00Z", hours: 3 }]);
      await request("closeScenario", [scenario.scenarioId]);
      const dates = ["2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z", "2026-01-03T00:00:00Z"];
      const managed = await request("openScenario", [{ model: "snow17", parameters,
        grid: { bounds: [-0.5, 49.5, 1.5, 51.5], width: 2, height: 2 },
        inputs: Object.fromEntries(field.metadata.variables.map(variable => [variable.name,
          ["temperature", "precipitation"].includes(variable.name) ? { forcing: { calendar: "gregorian", kind: "dated",
            frames: ["first", "second"].map((name, index) => ({ start: dates[index], end: dates[index + 1],
              source: { kind: "url", url: new URL(`../forcing-${name}.nc`, url).href },
              selection: { variableId: variable.id, indices: { time: index } } })) } }
            : { field, selection: { variableId: variable.id }, resampling: "nearest" }])) }]);
      const managedFirst = await request("advanceScenario", [managed.scenarioId, { date: dates[0], hours: 24 }]);
      const managedSecond = await request("advanceScenario", [managed.scenarioId, { date: dates[1], hours: 24 }]);
      await request("resetScenario", [managed.scenarioId]);
      const managedReset = await request("advanceScenario", [managed.scenarioId, { date: dates[0], hours: 24 }]);
      await request("closeScenario", [managed.scenarioId]);
      const borrowed = await request("probeField", [field.fieldId, { latitude: 50, longitude: 0,
        variableId: field.metadata.variables.find(variable => variable.name === "elevation")?.id }]);
      await request("closeField", [field.fieldId]);
      const climateUrl = new URL("../forcing-climate.nc", url).href;
      const climate = await request("openField", [{ kind: "url", url: climateUrl }]);
      const monthly = await request("openScenario", [{ model: "pdd-snow", grid: { bounds: [-0.5, 49.5, 1.5, 51.5], width: 2, height: 2 },
        parameters: { melt_factor_snow: 3, temperature_stddev: 0, snow_temperature: 0, rain_temperature: 2, lapse_rate: 6.5 },
        inputs: Object.fromEntries(climate.metadata.variables.map(variable => [variable.name,
          ["temperature", "precipitation"].includes(variable.name) ? { forcing: { calendar: "gregorian", kind: "climatology",
            period: [2001, 2025], frames: Array.from({ length: 12 }, (_, index) => ({ month: index + 1,
              source: { kind: "url", url: climateUrl }, selection: { variableId: variable.id, indices: { time: index } } })) } }
            : { field: climate, selection: { variableId: variable.id }, resampling: "nearest" }])) }]);
      const seasonal = [];
      for (let month = 1; month <= 7; month++) {
        const frame = await request("advanceScenario", [monthly.scenarioId,
          { date: `2026-${String(month).padStart(2, "0")}-01T00:00:00Z`, months: 1 }]);
        if (frame.outputs.swe.kind !== "scalar") throw new Error("Expected monthly snow raster.");
        seasonal.push({ date: frame.date, swe: frame.outputs.swe.values[0], valid: [...frame.outputs.swe.mask],
          month: frame.forcing?.temperature.selection.indices?.time, period: frame.forcing?.temperature.period,
          source: frame.forcing?.temperature.provenance[0]?.id });
      }
      await request("resetScenario", [monthly.scenarioId]);
      const leap = await request("advanceScenario", [monthly.scenarioId, { date: "2024-02-01T00:00:00Z", months: 1 }]);
      await request("closeScenario", [monthly.scenarioId]);
      await request("closeField", [climate.fieldId]);
      const values = [first, second, reset, short].map(frame => frame.outputs.swe.kind === "scalar" ? frame.outputs.swe.values[0] : null);
      return { values, seasonal, leap: leap.outputs.swe.kind === "scalar" ? leap.outputs.swe.values[0] : null,
        dates: [first.date, second.date, reset.date, short.date],
        managed: [managedFirst, managedSecond, managedReset].map(frame => frame.outputs.swe.kind === "scalar" ? frame.outputs.swe.values[0] : null),
        forcingSource: managedSecond.forcing?.precipitation.provenance[0]?.id,
        forcingTime: managedSecond.forcing?.precipitation.selection.indices?.time, borrowedValue: borrowed.value,
        mask: first.outputs.swe.kind === "scalar" ? [...first.outputs.swe.mask] : [], provenance: scenario.metadata.provenance.length };
    } finally { worker.terminate(); }
  }, { url: `http://127.0.0.1:${address.port}/wiggle/assets/${workerFile}`,
    bytes: [...scenarioForcingFixture()], parameters: Object.fromEntries(names.map((name, index) => [name, reference.parameters[index]])) });
  assert.deepEqual(result.values, [10, 20, 10, 1.25]);
  assert.deepEqual(result.managed, [10, 30, 10]);
  assert.ok(result.forcingSource?.endsWith("/wiggle/forcing-second.nc"));
  assert.equal(result.forcingTime, 1);
  assert.equal(result.borrowedValue, 0);
  assert.deepEqual(result.seasonal.map(frame => frame.swe), [62, 118, 180, 0, 0, 0, 0]);
  assert.deepEqual(result.seasonal.map(frame => frame.month), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(result.seasonal[0].period, [2001, 2025]);
  assert.ok(result.seasonal.every(frame => frame.source?.endsWith("/wiggle/forcing-climate.nc") && frame.valid.filter(value => value === 1).length === 3));
  assert.equal(result.seasonal[6].date, "2026-08-01T00:00:00Z");
  assert.equal(result.leap, 58);
  assert.deepEqual(result.dates, ["2026-01-02T00:00:00Z", "2026-01-03T00:00:00Z", "2026-01-02T00:00:00Z", "2026-01-01T03:00:00Z"]);
  assert.equal(result.mask.filter(value => value === 1).length, 3);
  assert.ok(result.provenance > 0);
}

async function chooseView(page: Page, name: string): Promise<void> {
  const button = page.getByRole("button", { name, exact: true });
  await button.click();
  await settled(page);
  assert.equal(await button.getAttribute("aria-pressed"), "true");
}

async function installScenarioFixtures(page: Page) {
  const context = page.context();
  const climateMonths: number[] = [];
  const climateRasters = new Map<string, Buffer>();
  const releaseClimate = Promise.withResolvers<void>();
  const constants = scenarioConstantsFixture();
  await context.route("https://geos-chem.s3.amazonaws.com/**/MERRA2.20150101.CN.05x0625.nc4", route => route.fulfill({
    headers: { "access-control-allow-origin": "*", "content-length": String(constants.length), "content-type": "application/x-netcdf" },
    body: constants,
  }));
  await context.route(POWER_CLIMATOLOGY.catalogUrl, route => route.fulfill({ json: { access: "public", url: POWER_CLIMATOLOGY.serviceUrl,
    description: "Time Extent: 2001/01/01 to 2025/12/31 (monthly and annual averages)" }, headers: { "access-control-allow-origin": "*" } }));
  await context.route(`${POWER_CLIMATOLOGY.serviceUrl}/**`, async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("multidimensionalInfo")) {
      await releaseClimate.promise;
      await route.fulfill({ json: { multidimensionalInfo: { variables: [
        { name: "T2M", unit: "C" }, { name: "PRECTOTCORR_SUM", unit: "mm" },
      ].map(variable => ({ ...variable, attributes: { _FillValue: -999 },
        dimensions: [{ name: "month", values: Array.from({ length: 13 }, (_, index) => index + 1) }] })) } },
      headers: { "access-control-allow-origin": "*" } });
      return;
    }
    const rule = JSON.parse(url.searchParams.get("mosaicRule")!) as { multidimensionalDefinition: { variableName: string; values: number[] }[] };
    const { variableName, values: [month] } = rule.multidimensionalDefinition[0];
    climateMonths.push(month);
    const bbox = url.searchParams.get("bbox")!;
    const size = url.searchParams.get("size")!;
    const temperature = variableName === "T2M";
    const northCold = month <= 3 || month >= 10;
    const southCold = month >= 4 && month <= 9;
    const key = JSON.stringify([bbox, size, temperature ? [northCold, southCold] : null]);
    let raster = climateRasters.get(key);
    if (!raster) {
      const [west, south, east, north] = bbox.split(",").map(Number);
      const [width, height] = size.split(",").map(Number);
      const data = Float32Array.from({ length: width * height }, (_, index) => {
        if (!temperature) return 10;
        const latitude = north + (south - north) * (Math.floor(index / width) + 0.5) / height;
        if (Math.abs(latitude) < 20) return 25;
        return (latitude > 0 ? northCold : southCold) ? -10 : 20;
      });
      raster = Buffer.from(writeArrayBuffer(data, { width, height, GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326,
        ModelPixelScale: [(east - west) / width, (north - south) / height, 0], ModelTiepoint: [0, 0, 0, west, north, 0] }));
      climateRasters.set(key, raster);
    }
    await route.fulfill({ body: raster, contentType: "image/tiff", headers: { "access-control-allow-origin": "*" } });
  });
  await page.getByRole("form", { name: "Seasonal land snow", exact: true }).getByLabel(/^Target month/u).fill("1");
  return { climateMonths, releaseClimate };
}

async function scenarioCommitWithClosePending(page: Page, form: Locator): Promise<void> {
  await page.evaluate(() => window.dispatchEvent(new Event("test-hold-scenario-close")));
  await form.getByRole("button", { name: "Run scenario", exact: true }).click();
  await form.getByRole("status", { name: "Scenario status", exact: true }).getByText(/^Committed through/u).waitFor({ timeout: 60_000 });
  await page.waitForFunction(() => document.documentElement.dataset.testScenarioClose === "waiting");
}

async function scenarioControls(page: Page): Promise<void> {
  const { climateMonths, releaseClimate } = await installScenarioFixtures(page);
  const form = page.getByRole("form", { name: "Seasonal land snow", exact: true });
  const status = form.getByRole("status", { name: "Scenario status", exact: true });
  await form.getByRole("button", { name: "Run scenario", exact: true }).click();
  // Keep initialization pending until Playwright can click Cancel, even with local fixtures.
  try { await form.getByRole("button", { name: "Cancel run", exact: true }).click(); }
  finally { releaseClimate.resolve(); }
  await status.getByText("Stopped before the first committed step.", { exact: true }).waitFor();
  await scenarioCommitWithClosePending(page, form);
  await form.getByRole("button", { name: "Cancel run", exact: true }).click();
  await page.evaluate(() => window.dispatchEvent(new Event("test-release-scenario-close")));
  await status.getByText(/^Stopped · committed through/u).waitFor();
  await form.getByRole("button", { name: "Run scenario", exact: true }).waitFor();
  assert.equal(await form.getByRole("button", { name: "Run scenario", exact: true }).isEnabled(), true);
  const year = new Date().getUTCFullYear();
  assert.match(await status.innerText(), new RegExp(`${year}-02-01T00:00:00Z`, "u"));
  assert.ok(climateMonths.length >= 26 && climateMonths.every(month => month >= 1 && month <= 12));
  await form.getByLabel("Scenario output").selectOption("snowfall");
  await page.getByLabel("Location", { exact: true }).selectOption({ label: "Swiss Alps" });
  await page.locator("#seasonal-land-snow-reading").getByText("10 mm", { exact: true }).waitFor();
  assert.match(await page.locator("#seasonal-land-snow-reading-name").innerText(), /512×256 model · native grid/u);
  await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });
  await settled(page);
  const box = await page.locator("#flat-map").boundingBox();
  assert.ok(box);
  const clip = { x: box.x + box.width / 2 + 16, y: box.y + box.height / 2 + 16, width: 16, height: 16 };
  const visible = await page.screenshot({ clip });
  await form.getByLabel("Show scenario", { exact: true }).uncheck();
  await settled(page);
  assert.ok(!visible.equals(await page.screenshot({ clip })), "Hiding the scenario must remove its visible map pixels.");
  await form.getByLabel("Show scenario", { exact: true }).check();
  await form.getByLabel("Scenario opacity", { exact: true }).fill("0.4");
  assert.equal(await form.getByLabel("Scenario opacity", { exact: true }).inputValue(), "0.4");
  await page.getByLabel("Water level in metres").fill("8000");
  assert.match(await status.innerText(), new RegExp(`${year}-02-01T00:00:00Z`, "u"));
  await form.getByRole("button", { name: "Reset scenario", exact: true }).click();
  await status.getByText("Scenario reset.", { exact: true }).waitFor();
  assert.equal(await form.getByLabel("Scenario output").count(), 0);
}

async function resetScenarioWhileClosing(page: Page): Promise<void> {
  const form = page.getByRole("form", { name: "Seasonal land snow", exact: true });
  const status = form.getByRole("status", { name: "Scenario status", exact: true });
  await scenarioCommitWithClosePending(page, form);
  await form.getByRole("button", { name: "Reset scenario", exact: true }).click();
  await status.getByText("Scenario reset.", { exact: true }).waitFor();
  await form.getByRole("button", { name: "Cancel run", exact: true }).click();
  await page.evaluate(() => window.dispatchEvent(new Event("test-release-scenario-close")));
  await page.waitForFunction(() => ![...document.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent === "Run scenario")?.disabled);
  assert.equal(await status.innerText(), "Scenario reset.");
}

await new Promise<void>((resolveListen, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolveListen);
});
const address = server.address() as AddressInfo;
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROME_PATH
  ? { executablePath: process.env.PLAYWRIGHT_CHROME_PATH }
  : undefined);
function interceptFixtureRequests(): void {
  const post = Object.getOwnPropertyDescriptor(Worker.prototype, "postMessage")?.value as typeof Worker.prototype.postMessage;
  let hold = false;
  let holdScenarioClose = false;
  let tile: { worker: Worker; id: number; bounds: string; cancelled: boolean } | undefined;
  window.addEventListener("test-hold-detail", () => { hold = true; });
  window.addEventListener("test-hold-scenario-close", () => { holdScenarioClose = true; document.documentElement.dataset.testScenarioClose = "armed"; });
  Worker.prototype.postMessage = function (this: Worker, request: WorkerRequest, transfer?: Transferable[] | StructuredSerializeOptions): void {
    if (holdScenarioClose && request.operation === "closeScenario") {
      holdScenarioClose = false;
      document.documentElement.dataset.testScenarioClose = "waiting";
      window.addEventListener("test-release-scenario-close", () => { Reflect.apply(post, this, [request, transfer]); }, { once: true });
      return;
    }
    if (request.operation === "cancel" && this === tile?.worker && request.id === tile.id) {
      tile.cancelled = true;
      document.documentElement.dataset.testDetail = "cancelled";
      this.dispatchEvent(new MessageEvent("message", {
        data: { id: request.id, ok: false, error: { code: "cancelled", message: "Fixture read cancelled." } },
      }));
      return;
    }
    if (hold && request.operation === "sampleGrid" && request.arguments[1].width > 130) {
      hold = false;
      tile = { worker: this, id: request.id, bounds: JSON.stringify(request.arguments[1].bounds), cancelled: false };
      document.documentElement.dataset.testDetail = "waiting";
      this.dispatchEvent(new MessageEvent("message", { data: { id: request.id, progress: 25 } }));
      return;
    }
    const previousTile = tile;
    if (request.operation === "sampleGrid" && this === previousTile?.worker && previousTile.cancelled
      && request.arguments[1].bounds.every((value, index) => Math.abs(value - (JSON.parse(previousTile.bounds) as number[])[index]) < 1e-7)) {
      tile = undefined;
      const receive = ({ data }: MessageEvent<WorkerResponse>): void => {
        if (data.id !== request.id || "progress" in data) return;
        document.documentElement.dataset.testDetail = data.ok ? "loaded" : "failed";
        this.removeEventListener("message", receive);
      };
      this.addEventListener("message", receive);
    }
    Reflect.apply(post, this, [request, transfer]);
  };
}
const errors: string[] = [];
let expectedOfflineFailure = false;
async function createTestPage(): Promise<Page> {
  const testPage = await browser.newPage({ viewport: { width: 1_280, height: 800 } });
  await testPage.addInitScript(interceptFixtureRequests);
  testPage.on("pageerror", error => errors.push(error.message));
  testPage.on("requestfailed", request => {
    const failure = request.failure()?.errorText;
    if (!expectedOfflineFailure && failure !== "net::ERR_ABORTED") errors.push(`${request.method()} ${request.url()} ${failure ?? "failed"}`);
  });
  testPage.on("console", message => {
    if (message.type() === "error" && !expectedOfflineFailure) errors.push(`${message.text()} ${message.location().url}`);
  });
  return testPage;
}
const page = await createTestPage();

async function checkResetInSeparatePage(url: URL): Promise<void> {
  const resetPage = await createTestPage();
  try {
    await resetPage.goto(url.href);
    const { releaseClimate } = await installScenarioFixtures(resetPage);
    releaseClimate.resolve();
    await resetScenarioWhileClosing(resetPage);
  } finally { await resetPage.close(); }
}

async function zoomBurst(button: Locator, count: number): Promise<void> {
  await button.evaluate((element, steps) => {
    if (!(element instanceof HTMLButtonElement)) throw new Error("Expected a zoom button.");
    for (let step = 0; step < steps; step++) element.click();
  }, count);
}

async function terrainControls(): Promise<void> {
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
  await page.evaluate(() => window.dispatchEvent(new Event("test-hold-detail")));
  if (browserMode === "terrain") {
    // The fixture needs a single detail read once the viewport settles.
    await zoomBurst(zoomIn, 9);
  } else {
    const testDetail = page.locator("html");
    for (let step = 0; step < 15 && await testDetail.getAttribute("data-test-detail") === null; step++) {
      await zoomIn.click();
      await page.waitForTimeout(300);
    }
  }
  await page.locator('html[data-test-detail="waiting"]').waitFor();
  await loading.waitFor({ state: "visible" });
  await page.waitForFunction(() => {
    const progress = document.querySelector<HTMLProgressElement>("#loading-progress");
    return progress?.hasAttribute("value") && progress.value > 0 && progress.value < 100;
  });
  const zoomOut = page.getByRole("button", { name: "Zoom out", exact: true });
  for (let step = 0; step < 4; step++) {
    await zoomIn.click();
    await settled(page);
  }
  await page.locator('html[data-test-detail="cancelled"]').waitFor();
  await loading.waitFor({ state: "hidden" });
  for (let step = 0; step < 4; step++) {
    await zoomOut.click();
    await settled(page);
  }
  await page.locator('html[data-test-detail="loaded"]').waitFor();
  await loading.waitFor({ state: "hidden" });
  const detailLimit = page.locator("#detail-limit");
  if (browserMode === "terrain") {
    await zoomBurst(zoomIn, 30);
  } else {
    for (let index = 0; index < 30 && !await detailLimit.isVisible(); index++) {
      await zoomIn.click();
      await settled(page);
    }
  }
  await detailLimit.waitFor({ state: "visible" });
  assert.equal(await detailLimit.innerText(), "Maximum detail reached · 15″");
  await page.getByRole("button", { name: "Zoom out" }).click();
  await detailLimit.waitFor({ state: "hidden" });
}

async function checkAppShell(): Promise<void> {
  const buildLabel = page.locator("#status-bar .status-commit");
  const menu = page.locator("#widget-menu");
  if (browserMode !== "shell") await chooseView(page, "Flat map");
  await chooseView(page, "Globe");

  await page.goBack();
  await page.locator("#flat-map").waitFor();
  assert.equal(new URL(page.url()).searchParams.has("view"), false);
  await page.goForward();
  await page.locator("#globe-surface canvas").first().waitFor();
  assert.equal(await page.locator("#globe-surface canvas").count(), 1);
  assert.equal(await page.locator("#flat-map > .ol-viewport").count(), 1);
  assert.equal(await page.locator("#flat-map > .field-layer-surface").getAttribute("aria-hidden"), "true");

  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await buildLabel.isVisible(), true);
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

  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const documentsBeforeReload = documentRequests;
  await page.reload();
  await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });
  await page.locator("#globe-surface canvas").first().waitFor();
  assert.equal(await page.getByRole("button", { name: "Globe", exact: true }).getAttribute("aria-pressed"), "true");
  assert.ok(documentRequests > documentsBeforeReload, "Online navigation did not revalidate the application entry point.");
  assert.deepEqual(await page.evaluate(async () => {
    const first: unknown = await (await fetch("./observations.json", { cache: "no-store" })).json();
    const second: unknown = await (await fetch("./observations.json", { cache: "no-store" })).json();
    return [first, second];
  }), [1, 2], "Observation requests must bypass the service worker's persistent cache.");
  // The installed worker has already cached the application root.
  const cachedEntry = new URL(".", page.url());
  expectedOfflineFailure = true;
  await page.context().setOffline(true);
  await page.goto(cachedEntry.href);
  await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });
  await page.locator("#error").waitFor({ state: "visible" });
  await page.context().setOffline(false);
  expectedOfflineFailure = false;
  await page.reload();
  await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });
  await page.locator("#flat-map").waitFor();

  await page.evaluate(async () => { await caches.open("wiggle-shell-check"); });
  const navigation = page.waitForEvent("framenavigated");
  await page.getByRole("button", { name: "Tools", exact: true }).click();
  await menu.getByRole("button", { name: "Clear app cache" }).click();
  await navigation;
  await page.getByRole("progressbar", { name: "Loading data" }).waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => caches.has("wiggle-shell-check")), false, "Clearing the app cache must delete existing Wiggle caches.");
  assert.deepEqual(errors, []);
}

async function runBrowserChecks(): Promise<void> {
  const url = new URL(`http://127.0.0.1:${address.port}/wiggle/`);
  if (browserMode === "scenarios") {
    url.searchParams.set("widgets", "inspect,water,field");
    url.searchParams.set("water", "9000");
  } else if (["app", "shell", "animation"].includes(browserMode)) {
    url.searchParams.set("widgets", "inspect,water,navigation,field");
    url.searchParams.set("water", "8000");
  }
  await page.goto(url.href);
  await page.waitForFunction(() => document.querySelector<HTMLProgressElement>("#loading-progress")?.hidden === true
    && document.querySelector("#loading-percent")?.textContent === "Ready");
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: new URL("../", import.meta.url), encoding: "utf8",
  }).trim();
  const buildLabel = page.locator("#status-bar .status-commit");
  assert.equal(await buildLabel.innerText(), commit.slice(0, 12));
  assert.equal(await buildLabel.getAttribute("title"), `Commit ${commit}`);
  assert.equal(await page.getByRole("button", { name: "Tools", exact: true }).isEnabled(), true,
    [...errors, await page.locator("#error").innerText()].filter(Boolean).join("\n"));
  assert.deepEqual(await page.locator("#flat-map").boundingBox(), { x: 0, y: 0, width: 1_280, height: 800 });
  if (browserMode === "shell") {
    await checkAppShell();
    return;
  }
  if (["all", "functional", "scenarios"].includes(browserMode)) await scenarioWorker(page);
  if (browserMode === "scenarios") {
    await Promise.all([scenarioControls(page), checkResetInSeparatePage(url)]);
    assert.deepEqual(errors, []);
    return;
  }

  const menu = page.locator("#widget-menu");
  const loading = page.getByRole("progressbar", { name: "Loading data" });
  if (browserMode === "animation") {
    // Recreate the view used for the benchmark. Terrain and scenario behavior have their own CI jobs.
    const detailLimit = page.locator("#detail-limit");
    await zoomBurst(page.getByRole("button", { name: "Zoom in", exact: true }), 30);
    await detailLimit.waitFor({ state: "visible" });
    assert.equal(await detailLimit.innerText(), "Maximum detail reached · 15″");
    await page.getByRole("button", { name: "Zoom out", exact: true }).click();
    await detailLimit.waitFor({ state: "hidden" });
    await page.getByLabel("Location", { exact: true }).selectOption({ label: "Swiss Alps" });
  } else if (browserMode === "app") {
    // Narrow the view so the partial Zarr window is rejected before Fit map requests it in full.
    const zoomIn = page.getByRole("button", { name: "Zoom in", exact: true });
    for (let step = 0; step < 4; step++) await zoomIn.press("Enter");
    await page.getByLabel("Location", { exact: true }).selectOption({ label: "Swiss Alps" });
  } else {
    await terrainControls();
    if (browserMode === "terrain") {
      assert.deepEqual(errors, []);
      return;
    }
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await menu.getByRole("checkbox", { name: "Scientific layer", exact: true }).check();
    await page.keyboard.press("Escape");
    await scenarioControls(page);
    await resetScenarioWhileClosing(page);
  }
  await page.locator("#field-file").setInputFiles({ name: "atmosphere-ocean.nc", mimeType: "application/x-netcdf", buffer: atmosphereOceanFixture() });
  await page.getByRole("button", { name: "Open layer", exact: true }).click();
  await page.locator("#field-status").getByText(/scalar/u).waitFor();
  const rendered = /(\d+)×(\d+) rendered/u.exec(await page.locator("#field-status").innerText());
  const display = await page.locator("#flat-map").evaluate(element => [element.clientWidth * devicePixelRatio, element.clientHeight * devicePixelRatio]);
  assert.deepEqual(rendered?.slice(1).map(Number), display.map(Math.floor));
  assert.equal(await page.locator("#field-axes input[name=time]").count(), 1);
  assert.equal(await page.locator("#field-vector").isHidden(), true);
  assert.equal(await page.locator('label[for="field-vector"]').isHidden(), true);
  await page.locator("#field-variable").selectOption({ label: "air_temperature" });
  await page.locator("#field-status").getByText(/scalar/u).waitFor();
  await page.locator("#field-reading-row").waitFor({ state: "visible" });
  assert.match(await page.locator("#field-reading-name").innerText(), /native grid/u);
  await page.waitForFunction(() => (document.querySelector("#field-reading")?.textContent ?? "").endsWith("K"));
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
  if (browserMode === "all" || browserMode === "animation") await checkAnimation(page, benchmarkDurationMs);
  if (browserMode === "animation") {
    assert.deepEqual(errors, []);
    return;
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
  await page.locator("#field-status").getByText(/interpolation-aware window/u).waitFor();
  assert.equal(await page.locator("#error").isHidden(), true);
  await Promise.all([
    page.context().waitForEvent("request", request => /\/wiggle\/test\.zarr\/.*\/\d+\.\d/u.test(new URL(request.url()).pathname)),
    page.getByRole("button", { name: "Fit map to view", exact: true }).click(),
  ]);
  await page.waitForFunction(() => {
    const progress = document.querySelector<HTMLProgressElement>("#loading-progress");
    return progress && !progress.hidden && !progress.hasAttribute("value")
      && document.querySelector("#loading-percent")?.textContent === "Loading data…";
  });
  visibleFieldChunks.resolve();
  await page.locator("#field-status").getByText(/test\.zarr\/ · scalar/u).waitFor();
  await loading.waitFor({ state: "hidden" });
  assert.equal(await page.locator("#field-source").getAttribute("href"),
    `http://127.0.0.1:${address.port}/wiggle/test.zarr/`);
  assert.equal(await page.locator("#field-vector").isHidden(), true);
  await page.locator("#field-variable").selectOption({ label: "air_temperature" });
  assert.equal(await page.locator('#field-axes input[name="pressure"]').count(), 1);
  const firstZarrTime = await timeControl.inputValue();
  await page.getByLabel("Animate time", { exact: true }).check();
  await page.waitForFunction(initial => {
    const time = document.querySelector<HTMLInputElement>("#field-axes input[name=time]");
    return time !== null && time.value !== initial;
  }, firstZarrTime);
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
  if (browserMode === "app") {
    assert.deepEqual(errors, []);
    return;
  }
  await checkAppShell();
}

try {
  await runBrowserChecks();
} finally {
  visibleFieldChunks.resolve();
  await browser.close();
  await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
}

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { writeArrayBuffer } from "geotiff";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(await readFile(new URL("../terrain/etopo-2022.json", import.meta.url)));
const overview = { ...manifest, overviewUrl: undefined, sourceUrl: undefined, file: "test-overview.i16", sources: [] };
const publishedUrl = process.env.WIGGLE_URL;
const screenshots = process.env.WIGGLE_SCREENSHOTS;
const modes = ["Flat map", "Globe", "Cross-section"];
const mapWidgets = ["Water level", "Inspect a location", "Map projection", "Map navigation"];
const mime = {
  ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json",
  ".wasm": "application/wasm",
};
const server = createServer(async (request, response) => {
  const prefix = "/wiggle/";
  const pathname = new URL(request.url, "http://localhost").pathname;
  const file = resolve(root, pathname.slice(prefix.length) || "index.html");
  if (!pathname.startsWith(prefix) || !file.startsWith(resolve(root) + sep)) {
    response.writeHead(404).end();
    return;
  }
  try {
    const body = await readFile(file);
    const headers = { "Content-Type": mime[extname(file)] || "application/octet-stream" };
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range);
    if (range) {
      const start = Number(range[1]);
      const end = Math.min(Number(range[2]), body.length - 1);
      if (start > end) return response.writeHead(416).end();
      return response.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${body.length}` })
        .end(body.subarray(start, end + 1));
    }
    response.writeHead(200, headers).end(body);
  } catch {
    response.writeHead(404).end();
  }
});

function settled(page) {
  return page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

async function chooseView(page, mode) {
  const button = page.getByRole("button", { name: mode, exact: true });
  await button.click();
  await settled(page);
  assert.equal(await button.getAttribute("aria-pressed"), "true");
}

async function openWidgetMenu(page) {
  await page.getByRole("button", { name: "Tools", exact: true }).click();
  const menu = page.locator("#widget-menu");
  await menu.waitFor();
  return menu;
}

async function enableWidgets(page, names) {
  const menu = await openWidgetMenu(page);
  for (const name of names) await menu.getByRole("checkbox", { name, exact: true }).check();
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
}

async function verifySample(page, { elevation, coverage, level, coordinates }) {
  assert.equal(await page.locator("#sample-height").innerText(), elevation);
  assert.equal(await page.locator("#sample-status").innerText(), coverage);
  assert.equal(Number(await page.locator("#water-number").inputValue()), parseInt(level, 10));
  assert.equal(await page.locator("#coordinates").innerText(), coordinates);
}

async function markerPixel(page, section = false) {
  const flat = !section && await page.locator("#flat-map").isVisible();
  const surface = section ? "#profile" : flat ? "#flat-map" : "#map-panel";
  const marker = section ? "#profile" : flat ? "#flat-map .flat-annotations canvas" : "#globe-marker";
  const landmark = page.locator(marker);
  await landmark.waitFor();
  const [x, y] = await landmark.evaluate((element, surface) => {
    const container = document.querySelector(surface).getBoundingClientRect();
    const box = element.getBoundingClientRect();
    if (!(element instanceof HTMLCanvasElement)) {
      return [box.x - container.x + box.width / 2, box.y - container.y + box.height / 2 - 3];
    }
    const canvas = element;
    const width = canvas.width;
    const height = canvas.height;
    const { data } = canvas.getContext("2d").getImageData(0, 0, width, height);
    let sumX = 0;
    let sumY = 0;
    let count = 0;
    for (let pixel = 0; pixel < width * height; pixel++) {
      const i = pixel * 4;
      if (data[i] === 255 && data[i + 1] === 239 && data[i + 2] === 172 && data[i + 3] === 255) {
        sumX += pixel % width;
        sumY += Math.floor(pixel / width);
        count++;
      }
    }
    if (!count) throw new Error("The selected point has no rendered marker.");
    return [box.x - container.x + sumX / count * box.width / width,
      box.y - container.y + sumY / count * box.height / height];
  }, surface);
  const image = await page.locator(surface).screenshot({
    scale: "css",
    style: "#globe-marker, .flat-annotations, .toolbar, #terrain-widgets { visibility: hidden !important; }",
  });
  return page.evaluate(async ({ png, x, y }) => {
    const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
    context.drawImage(bitmap, 0, 0);
    return Array.from(context.getImageData(Math.round(x), Math.round(y), 1, 1).data);
  }, { png: image.toString("base64"), x: x - (section ? 4 : 0), y: y - (section ? 10 : 0) });
}

function fixture({ longitude, eastWestRadius, northSouthRadius }) {
  const width = 360;
  const height = 180;
  const data = Buffer.alloc(width * height * 2);
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const dx = (col + 0.5 - 180 - longitude) / eastWestRadius;
      const dy = (90 - row - 0.5 - 35) / northSouthRadius;
      const slope = dx * dx + dy * dy;
      data.writeInt16LE(slope < 1 ? Math.round(900 - 700 * slope) : -1500, (row * width + col) * 2);
    }
  }
  return {
    data,
    info: { ...overview, width, height, resolutionArcMinutes: 60, name: "Test terrain" },
  };
}

const baseline = fixture({ longitude: -92, eastWestRadius: 12, northSouthRadius: 9 });
for (const [longitude, elevation] of [[-76, -16], [-60, -4592]]) {
  for (let y = 51; y < 59; y++) {
    for (let x = longitude + 176; x < longitude + 184; x++) {
      baseline.data.writeInt16LE(elevation, 2 * (y * baseline.info.width + x));
    }
  }
}
baseline.info.name = "Test overview";

let browser;
try {
  if (!publishedUrl) await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const url = publishedUrl || `http://127.0.0.1:${server.address().port}/wiggle/`;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1360, height: 920 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  let replacement = baseline;
  const boot = Promise.withResolvers();
  await page.context().route("**/terrain/etopo-2022.json*", async (route) => {
    await boot.promise;
    await route.fulfill({ json: replacement.info });
  });
  await page.context().route("**/terrain/test-overview.i16", (route) => route.fulfill({ body: replacement.data }));
  const terrainWorker = page.waitForEvent("worker");
  const navigation = page.goto(url);
  await page.getByRole("progressbar", { name: "Loading terrain" }).waitFor();
  boot.resolve();
  await navigation;
  assert.match((await terrainWorker).url(), /terrain-worker\.js/);
  await page.waitForFunction(() => document.querySelector("#loading").hidden);
  assert.deepEqual(await page.locator("#flat-map").boundingBox(), { x: 0, y: 0, width: 1360, height: 920 });
  assert.ok(await page.evaluate(() => document.elementFromPoint(1170, 380).closest("#flat-map")));
  const dock = page.locator("#terrain-widgets");
  assert.equal(await dock.isVisible(), false);
  const widgetIds = () => dock.locator(".widget:not([hidden])").evaluateAll(panels => panels.map(panel => panel.id));
  await enableWidgets(page, ["Inspect a location", "Water level"]);
  assert.deepEqual(await widgetIds(), ["inspect-widget", "water-widget"]);
  const menu = await openWidgetMenu(page);
  assert.equal(await menu.getByRole("checkbox", { name: "Terrain sources" }).count(), 0);
  const inspectToggle = menu.getByRole("checkbox", { name: "Inspect a location" });
  await inspectToggle.uncheck();
  assert.deepEqual(await widgetIds(), ["water-widget"]);
  await inspectToggle.check();
  await menu.getByRole("checkbox", { name: "Map projection" }).check();
  await menu.getByRole("checkbox", { name: "Map navigation" }).check();
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  const enabledOrder = ["water-widget", "inspect-widget", "projection-widget", "navigation-widget"];
  assert.deepEqual(await widgetIds(), enabledOrder);
  assert.equal(await dock.evaluate(element => getComputedStyle(element).backgroundColor), "rgba(0, 0, 0, 0)");
  const location = page.getByLabel("Location", { exact: true });
  const number = page.getByLabel("Water level in metres");

  for (const waterLevel of [300, -350]) {
    await number.fill(String(waterLevel));
    await number.press("Tab");
    const submerged = waterLevel > 0;
    for (const mode of ["Flat map", "Cross-section", "Globe", "Cross-section"]) {
      await chooseView(page, mode);
      await location.selectOption({ label: "Carolina shelf" });
      await settled(page);
      await verifySample(page, {
        coordinates: "35.00° N, 76.00° W",
        elevation: "-16 m",
        coverage: submerged ? "Submerged" : "Exposed",
        level: submerged ? "+300 m" : "-350 m",
      });
      const section = mode === "Cross-section";
      const [red, green, blue] = await markerPixel(page, section);
      if (section) {
        assert.equal(green > 64, submerged, `section shows the shelf's water at ${waterLevel} m`);
      } else {
        assert.equal(blue > red, submerged, `${mode} shows the shelf's water at ${waterLevel} m`);
      }
      if (screenshots) {
        await page.screenshot({ path: `${screenshots}/${mode.toLowerCase().replace(" ", "-")}-${waterLevel}.png` });
      }
      await location.selectOption({ label: "Western Atlantic basin" });
      await settled(page);
      await verifySample(page, {
        coordinates: "35.00° N, 60.00° W",
        elevation: "-4,592 m",
        coverage: "Submerged",
        level: submerged ? "+300 m" : "-350 m",
      });
    }
  }
  console.log("Two water levels agree in all three views at two Atlantic locations.");

  await chooseView(page, "Flat map");
  assert.deepEqual(await widgetIds(), enabledOrder);
  await page.getByLabel("Flat map projection").selectOption("equal-earth");
  await location.selectOption({ label: "Carolina shelf" });
  await settled(page);
  await verifySample(page, {
    coordinates: "35.00° N, 76.00° W", elevation: "-16 m", coverage: "Exposed", level: "-350 m",
  });
  const [red, , blue] = await markerPixel(page);
  assert.ok(red > blue, "Equal Earth renders the same exposed location");
  if (screenshots) await page.screenshot({ path: `${screenshots}/equal-earth.png` });

  await page.setViewportSize({ width: 680, height: 440 });
  const toolbar = await page.locator("#tools-toggle").boundingBox();
  const views = await page.getByRole("navigation", { name: "Terrain view" }).boundingBox();
  assert.ok(views.x + views.width <= toolbar.x, "tools and view switcher share one overlay row");
  const sidebar = await dock.boundingBox();
  assert.ok(sidebar.x >= 340 && sidebar.y > toolbar.y && sidebar.y + sidebar.height < 440);
  await page.mouse.move(sidebar.x + 40, sidebar.y + 50);
  await page.mouse.wheel(0, 250);
  await page.waitForFunction(() => document.querySelector("#terrain-widgets").scrollTop > 0);
  assert.deepEqual(await page.locator("#flat-map").boundingBox(), { x: 0, y: 0, width: 680, height: 440 });

  await page.setViewportSize({ width: 390, height: 844 });
  await chooseView(page, "Globe");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.deepEqual(await page.locator("#map-panel").boundingBox(), { x: 0, y: 0, width: 390, height: 844 });
  assert.equal(await page.locator("#projection-widget").isVisible(), false);
  await chooseView(page, "Cross-section");
  assert.equal(await page.locator("#navigation-widget").isVisible(), false);
  assert.deepEqual(await page.locator("#profile").boundingBox(), { x: 0, y: 0, width: 390, height: 844 });
  assert.equal(await page.locator("footer").count(), 0);
  if (screenshots) await page.screenshot({ path: `${screenshots}/mobile-section.png`, fullPage: true });
  console.log("Widgets retain activation order, scroll in a transparent sidebar, and leave the map full size.");

  const touch = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await touch.context().route("**/terrain/etopo-2022.json*", (route) => route.fulfill({ json: baseline.info }));
  await touch.context().route("**/terrain/test-overview.i16", (route) => route.fulfill({ body: baseline.data }));
  await touch.goto(url);
  await touch.locator("#loading").waitFor({ state: "hidden" });
  await enableWidgets(touch, ["Map navigation"]);
  const input = await touch.context().newCDPSession(touch);
  const gesture = (type, radius) => input.send("Input.dispatchTouchEvent", {
    type,
    touchPoints: type === "touchEnd" ? [] : [
      { x: 195 - radius, y: 420, id: 1 },
      { x: 195 + radius, y: 420, id: 2 },
    ],
  });
  async function pinch(start, end) {
    await gesture("touchStart", start);
    for (let i = 1; i <= 8; i++) {
      await gesture("touchMove", Math.round(start + (end - start) * i / 8));
      await settled(touch);
    }
    await gesture("touchEnd", 0);
  }
  async function inspectAtProbe() {
    await touch.touchscreen.tap(245, 422);
    await settled(touch);
    return touch.locator("#coordinates").textContent();
  }
  async function collapseDrawer() {
    await touch.getByRole("button", { name: "Collapse widgets" }).tap();
    await touch.waitForFunction(() => document.querySelector("#terrain-widgets").scrollTop === 0);
  }
  async function mapControl(name) {
    await touch.getByRole("button", { name: "Expand widgets" }).tap();
    await touch.getByRole("button", { name, exact: true }).tap();
    await collapseDrawer();
    await settled(touch);
  }
  const fitted = await inspectAtProbe();
  await pinch(30, 95);
  const zoomed = await inspectAtProbe();
  assert.notEqual(zoomed, fitted, "OpenLayers pinch zooms the map");
  assert.equal(await touch.evaluate(() => visualViewport.scale), 1);
  await pinch(95, 25);
  assert.notEqual(await inspectAtProbe(), zoomed, "pinching inward zooms the map back out");
  await mapControl("Fit map to view");
  assert.equal(await inspectAtProbe(), fitted);
  await chooseView(touch, "Globe");
  await touch.locator("#globe-surface canvas").first().waitFor();
  await touch.getByRole("progressbar").waitFor({ state: "hidden" });
  const globeFitted = await inspectAtProbe();
  await pinch(30, 95);
  assert.notEqual(await inspectAtProbe(), globeFitted, "Cesium pinch zooms the globe");
  assert.equal(await touch.evaluate(() => visualViewport.scale), 1);
  await input.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1.8 });
  await touch.waitForFunction(
    () => document.querySelector("#stage").classList.contains("browser-zoomed"),
  );
  await pinch(95, 25);
  await touch.waitForFunction(() => Math.abs(visualViewport.scale - 1) < 0.01, null, { timeout: 5000 });
  await chooseView(touch, "Flat map");
  await input.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1.8 });
  await touch.waitForFunction(() => visualViewport.scale > 1.2);
  await pinch(95, 25);
  await touch.waitForFunction(() => Math.abs(visualViewport.scale - 1) < 0.01, null, { timeout: 5000 });
  await mapControl("Zoom in");
  assert.notEqual(await inspectAtProbe(), fitted);
  await mapControl("Fit map to view");
  assert.equal(await inspectAtProbe(), fitted);
  await enableWidgets(touch, ["Water level", "Inspect a location", "Map projection"]);
  const fontSizes = await touch.locator("#water-number, #place, #projection").evaluateAll(
    (fields) => fields.map((field) => Number.parseFloat(getComputedStyle(field).fontSize)),
  );
  assert.ok(fontSizes.every((size) => size >= 16), "phone inputs and selects use at least 16px");
  await touch.setViewportSize({ width: 320, height: 640 });
  const mobileViews = await touch.getByRole("navigation", { name: "Terrain view" }).boundingBox();
  const mobileTools = await touch.locator("#tools-toggle").boundingBox();
  assert.ok(mobileViews.x + mobileViews.width <= mobileTools.x, "the view controls fit on narrow phones");
  const mobileDock = await touch.locator("#terrain-widgets").boundingBox();
  assert.equal(mobileDock.width, 320);
  assert.equal(mobileDock.y + mobileDock.height, 640);
  const firstWidget = await touch.locator("#navigation-widget").boundingBox();
  const secondWidget = await touch.locator("#water-widget").boundingBox();
  assert.ok(firstWidget.y > 570 && firstWidget.y < 640 && secondWidget.y > 640, "only the first widget peeks into view");
  assert.ok(await touch.evaluate(() => document.elementFromPoint(160, 350).closest("#flat-map")));

  async function swipeDrawer(start, end) {
    await input.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 75, y: start }] });
    for (let i = 1; i <= 12; i++) {
      await input.send("Input.dispatchTouchEvent", {
        type: "touchMove", touchPoints: [{ x: 75, y: Math.round(start + (end - start) * i / 12) }],
      });
      await settled(touch);
    }
    await input.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  await swipeDrawer(618, 115);
  await touch.waitForFunction(() => document.querySelector("#terrain-widgets").scrollTop > 450);
  await collapseDrawer();
  await touch.getByRole("button", { name: "Expand widgets" }).tap();
  await touch.waitForFunction(() => {
    const drawer = document.querySelector("#terrain-widgets");
    return Math.abs(drawer.scrollTop - drawer.querySelector(".drawer-spacer").offsetHeight) <= 1;
  });
  assert.ok(await touch.locator("#projection-widget").evaluate(widget => widget.getBoundingClientRect().bottom > innerHeight));
  await swipeDrawer(520, 180);
  await touch.waitForFunction(() => document.querySelector("#projection-widget").getBoundingClientRect().bottom <= innerHeight);
  await collapseDrawer();
  await touch.setViewportSize({ width: 820, height: 1000 });
  assert.equal((await touch.locator("#terrain-widgets").boundingBox()).width, 820, "tablets use the drawer layout");
  assert.equal(await touch.getByRole("button", { name: "Expand widgets" }).isVisible(), true);
  await touch.close();
  console.log("The mobile drawer peeks, swipes and collapses, while both maps retain pinch zoom and page zoom recovery.");

  await page.setViewportSize({ width: 1360, height: 920 });
  replacement = fixture({ longitude: -60, eastWestRadius: 8, northSouthRadius: 8 });

  for (const moved of [false, true]) {
    if (moved) replacement = fixture({ longitude: -35, eastWestRadius: 20, northSouthRadius: 5 });
    await page.reload();
    await page.waitForFunction(() => document.querySelector("#loading").hidden);
    await enableWidgets(page, mapWidgets);
    assert.equal(await page.locator("#sample-source").innerText(), "Test terrain");
    for (const mode of modes) {
      await chooseView(page, mode);
      for (const [label, dry] of [["Western Atlantic basin", !moved], ["Mid-Atlantic Ridge", moved]]) {
        await location.selectOption({ label });
        await settled(page);
        assert.equal(await page.locator("#sample-status").innerText(), dry ? "Exposed" : "Submerged");
        const [r, g, b] = await markerPixel(page, mode === "Cross-section");
        assert.equal(mode === "Cross-section" ? g <= 64 : r > b, dry, `${mode} draws the replacement terrain`);
      }
    }
    if (moved) {
      const profile = page.locator("#profile");
      const { width, height } = await profile.boundingBox();
      await profile.click({ position: { x: 0.75 * width, y: height / 2 } });
      await settled(page);
      assert.equal(await page.locator("#sample-status").innerText(), "Exposed");

      await chooseView(page, "Globe");
      await location.selectOption({ label: "Western Atlantic basin" });
      await page.getByRole("button", { name: "Zoom in", exact: true }).evaluate(button => {
        for (let i = 0; i < 36; i++) button.click();
      });
      await location.selectOption({ label: "Mid-Atlantic Ridge" });
      await settled(page);
      await page.locator("#globe-marker").waitFor();
    }
  }
  console.log("The same loading and view paths render both the displaced and reshaped test terrain.");

  const sourceUrl = new URL("terrain/native-test.tif", url).href;
  const width = 8;
  const height = 8;
  const bounds = [-76 - 4 / 60, 35 - 4 / 60, -76 + 4 / 60, 35 + 4 / 60];
  const native = new Float32Array(width * height).fill(-2000);
  native.set([-600, 200], 3 * width + 3);
  native.set([400, 800], 4 * width + 3);
  const file = Buffer.from(writeArrayBuffer(native, {
    width, height, GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326,
    ModelPixelScale: [1 / 60, 1 / 60, 0],
    ModelTiepoint: [0, 0, 0, bounds[0], bounds[3], 0],
  }));
  const uncork = Promise.withResolvers();
  let ranges = 0;
  await page.context().route(sourceUrl, async (route) => {
    const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(route.request().headers().range);
    const start = Number(first);
    const end = Math.min(Number(last), file.length - 1);
    ranges++;
    await uncork.promise;
    await route.fulfill({
      status: 206,
      headers: { "Content-Range": `bytes ${start}-${end}/${file.length}` },
      body: file.subarray(start, end + 1),
    });
  });
  const citationUrl = "https://example.org/terrain-citation";
  replacement = { data: baseline.data, info: { ...baseline.info, sources: [{
    name: "Test GeoTIFF", citationUrl, url: sourceUrl, bounds, arcSeconds: 60,
    surface: "Coastal ground and seabed", notice: "Test terrain attribution",
  }] } };
  await page.reload();
  await page.locator("#loading").waitFor({ state: "hidden" });
  assert.equal(ranges, 0, "overview startup stays independent of native terrain requests");
  await enableWidgets(page, mapWidgets);
  await location.selectOption({ label: "Carolina shelf" });
  await page.getByRole("progressbar").waitFor();
  uncork.resolve();
  for (const mode of ["Flat map", "Cross-section", "Globe"]) {
    await chooseView(page, mode);
    await location.selectOption({ label: "Carolina shelf" });
    await page.waitForFunction(() => document.querySelector("#sample-height").textContent === "+200 m");
    assert.match(await page.locator("#sample-grid").textContent(), /1′/);
    const citation = page.getByRole("link", { name: "Test GeoTIFF" });
    assert.equal(await citation.getAttribute("href"), citationUrl);
    assert.equal(await page.locator("#sample-surface").innerText(), "Coastal ground and seabed");
    assert.equal(await page.locator("#sample-notice").innerText(), "Test terrain attribution");
    for (const level of [150, 300]) {
      await number.fill(String(level));
      await number.press("Tab");
      await settled(page);
      await verifySample(page, {
        coordinates: "35.00° N, 76.00° W", elevation: "+200 m",
        coverage: level > 200 ? "Submerged" : "Exposed", level: `+${level} m`,
      });
      if (mode === "Cross-section") {
        const [, green] = await markerPixel(page, true);
        assert.equal(green > 64, level > 200, "the section draws the same sampled terrain relative to water");
      }
    }
  }
  assert.ok(ranges > 0, "the source uses HTTP range reads");
  await chooseView(page, "Flat map");
  await location.selectOption({ label: "Western Atlantic basin" });
  const overviewCitation = page.getByRole("link", { name: "Test overview" });
  assert.equal(await overviewCitation.getAttribute("href"), manifest.citationUrl);
  assert.equal(await page.locator("#sample-surface").innerText(), manifest.variant);
  assert.equal(await page.locator("#sample-notice").isVisible(), false);
  await page.getByLabel("Flat map projection").selectOption("equal-earth");
  await page.getByRole("button", { name: "Zoom in", exact: true }).evaluate(button => {
    for (let i = 0; i < 14; i++) button.click();
  });
  await location.selectOption({ label: "Carolina shelf" });
  await number.fill("150");
  await number.press("Tab");
  await settled(page);
  await page.getByRole("progressbar").waitFor({ state: "hidden" });
  const [detailRed, , detailBlue] = await markerPixel(page);
  assert.ok(detailRed > detailBlue, "Equal Earth draws the exposed detail tile over the submerged overview");
  assert.deepEqual(errors, []);
  console.log("Range-loaded GeoTIFF elevations agree in all three views and are drawn in the Atlantic profile.");
} finally {
  if (browser) await browser.close();
  if (server.listening) await new Promise((done) => server.close(done));
}

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve, sep } from "node:path";
import { chromium, type Page } from "playwright";
import { build } from "vite";
import type { visualizationCheck } from "./visualization-fixture.ts";

declare global { interface Window { visualizationCheck: typeof visualizationCheck } }

const mode = process.env.WIGGLE_VISUALIZATION_MODE ?? "all";
if (mode !== "all" && mode !== "map-section" && mode !== "globe") throw new Error("Invalid visualization test mode.");
const views: readonly ("flat" | "globe" | "section")[] = mode === "globe" ? ["globe"]
  : mode === "map-section" ? ["flat", "section"] : ["flat", "globe", "section"];
const viewport = mode === "globe" ? { width: 320, height: 200 } : { width: 640, height: 400 };

const root = new URL("..", import.meta.url).pathname;
const cesiumRoot = resolve(root, "node_modules/cesium/Build/Cesium");
const compiled = await build({ configFile: false, root, base: "./", logLevel: "warn", build: {
  write: false, target: "es2022", rollupOptions: { input: resolve(root, "test/visualization-fixture.ts") },
} });
const files = new Map<string, string | Uint8Array>();
for (const result of Array.isArray(compiled) ? compiled : [compiled]) {
  assert.ok("output" in result);
  for (const output of result.output) files.set(output.fileName, output.type === "chunk" ? output.code : output.source);
}
const entry = [...files.keys()].find(name => /visualization-fixture-.*\.js$/u.test(name));
assert.ok(entry);
const styles = [...files.keys()].filter(name => name.endsWith(".css")).map(name => `<link rel="stylesheet" href="${name}">`).join("");
const html = `<!doctype html><html><head><link rel="icon" href="data:,">${styles}<style>
body{margin:0;background:#101820}#stage{position:relative;width:${viewport.width}px;height:${viewport.height}px}
#flat,#globe,#section{position:absolute;inset:0;width:100%;height:100%}[hidden]{display:none!important}
#marker{position:absolute}.field-vector-canvas{position:absolute;inset:0;pointer-events:none}
</style></head><body><main id="stage"><div id="flat" tabindex="0" aria-label="Map"></div>
<div id="globe" tabindex="0" aria-label="Globe" hidden></div><div id="marker" hidden></div>
<canvas id="section" tabindex="0" aria-label="Section" hidden></canvas></main><script type="module" src="${entry}"></script></body></html>`;
const mime: Record<string, string> = { js: "text/javascript", css: "text/css", json: "application/json", wasm: "application/wasm" };
const server = createServer((request, response) => {
  const path = new URL(request.url ?? "/", "http://localhost").pathname.slice("/wiggle/".length);
  if (!path) { response.writeHead(200, { "content-type": "text/html" }).end(html); return; }
  const type = mime[path.split(".").at(-1) ?? ""] ?? "application/octet-stream";
  const file = files.get(path);
  if (file !== undefined) { response.writeHead(200, { "content-type": type }).end(file); return; }
  const prefix = "vendor/cesium/";
  const asset = resolve(cesiumRoot, path.slice(prefix.length));
  if (!path.startsWith(prefix) || !asset.startsWith(cesiumRoot + sep)) { response.writeHead(404).end(); return; }
  void readFile(asset).then(bytes => response.writeHead(200, { "content-type": type }).end(bytes))
    .catch(() => response.writeHead(404).end());
});
await new Promise<void>(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
const address = server.address();
assert.ok(address && typeof address !== "string");
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROME_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROME_PATH } : undefined);

async function centre(page: Page, screenshot?: Buffer): Promise<number[]> {
  return page.evaluate(async png => {
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d")!;
    const x = Math.floor(image.naturalWidth / 2);
    const y = Math.floor(image.naturalHeight / 2);
    context.drawImage(image, x, y, 1, 1, 0, 0, 1, 1);
    return [...context.getImageData(0, 0, 1, 1).data];
  }, (screenshot ?? await page.screenshot()).toString("base64"));
}

async function expectCentre(page: Page, matches: (pixel: number[]) => boolean, message: string): Promise<void> {
  const deadline = performance.now() + 3_000;
  let pixel = await centre(page);
  while (!matches(pixel) && performance.now() < deadline) pixel = await centre(page);
  assert.ok(matches(pixel), `${message} (sampled RGBA ${pixel.join(", ")})`);
}

try {
  const page = await browser.newPage({ viewport });
  await page.addInitScript(() => {
    const host = window as unknown as { surfaceDraws: { terrain: number; fields: number } };
    host.surfaceDraws = { terrain: 0, fields: 0 };
    const seen = new WeakSet<WebGLRenderingContext>();
    const original = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "getContext")?.value as typeof HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", { configurable: true, writable: true,
      value: function (this: HTMLCanvasElement, ...args: Parameters<typeof original>): RenderingContext | null {
        const context = Reflect.apply(original, this, args);
        if (context && ["webgl", "webgl2", "experimental-webgl", "webkit-3d", "moz-webgl"].includes(args[0])) {
          const gl = context as WebGLRenderingContext;
          if (!seen.has(gl)) {
            seen.add(gl);
            for (const method of ["drawElements", "drawArrays"] as const) {
              const draw = gl[method].bind(gl);
              gl[method] = (...values: number[]): void => {
                if (this.closest("#flat")) host.surfaceDraws[this.closest(".field-layer-surface") ? "fields" : "terrain"]++;
                Reflect.apply(draw, gl, values);
              };
            }
          }
        }
        return context;
      },
    });
  });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(`${message.text()} (${message.location().url})`); });
  page.on("requestfailed", request => errors.push(`${request.url()} ${request.failure()?.errorText ?? "failed"}`));
  await page.goto(`http://127.0.0.1:${address.port}/wiggle/`);
  await page.waitForFunction(() => Boolean(window.visualizationCheck));
  const screenshots = new Map<string, Buffer>();
  for (const alternate of [false, true]) {
    await page.evaluate(alternate => window.visualizationCheck.mount(alternate), alternate);
    if (mode === "globe") await page.evaluate(() => window.visualizationCheck.show("flat"));
    for (const view of views) {
      await page.evaluate(view => window.visualizationCheck.show(view), view);
      const screenshot = await page.screenshot();
      if (view !== "section") {
        const baseline = await centre(page, screenshot);
        const matchesBaseline = (pixel: number[]): boolean => pixel.every((channel, index) => channel === baseline[index]);
        const white = (pixel: number[]): boolean => !matchesBaseline(pixel) && pixel.slice(0, 3).every(channel => channel > 220);
        for (const mode of ["transparent", "masked"] as const) {
          await page.evaluate(mode => window.visualizationCheck.scalar(mode, true), mode);
          assert.deepEqual(await centre(page), baseline, `${view} did not respect ${mode} scalar cells`);
        }
        await page.evaluate(() => window.visualizationCheck.scalar("ranged"));
        await expectCentre(page, white, `${view} did not apply the scalar colour range`);
        if (view === "flat") {
          const before = await page.evaluate(() => (window as unknown as { surfaceDraws: { terrain: number; fields: number } }).surfaceDraws);
          await page.evaluate(() => window.visualizationCheck.scalar("wide", false, false));
          const after = await page.evaluate(() => (window as unknown as { surfaceDraws: { terrain: number; fields: number } }).surfaceDraws);
          assert.equal(after.terrain, before.terrain, "a field-only update redrew static terrain");
          assert.ok(after.fields > before.fields, "the changed field must paint its own surface");
          await page.evaluate(() => window.visualizationCheck.scalar("ranged"));
          await expectCentre(page, white, "field-only update did not retain the scalar colour range");
        }
        for (const mode of ["zero", "masked"] as const) {
          await page.evaluate(mode => window.visualizationCheck.scalar(mode), mode);
          await expectCentre(page, matchesBaseline, `${view} reused stale scalar pixels after a ${mode} batch update`);
          await page.evaluate(() => window.visualizationCheck.scalar("ranged"));
          await expectCentre(page, white, `${view} did not replace the previous scalar batch`);
        }
        await page.evaluate(() => window.visualizationCheck.scalar("wide"));
        // Value 1 in the wide range renders half-opaque white over the terrain.
        await expectCentre(page, pixel => pixel.slice(0, 3).every((channel, index) =>
          Math.abs(channel - (baseline[index] + 255) / 2) <= 3), `${view} did not render the expanded scalar range`);
        await page.evaluate(() => window.visualizationCheck.scalar("ranged"));
        await expectCentre(page, white, `${view} did not restore the scalar range`);
        await page.evaluate(() => window.visualizationCheck.scalar());
        await expectCentre(page, matchesBaseline, `${view} scalar disposal changed terrain`);
      }
      if (!alternate) screenshots.set(view, screenshot);
      else assert.notDeepEqual(screenshot, screenshots.get(view), `${view} did not apply its replacement terrain appearance`);
      if (view === "flat") {
        await page.evaluate(() => window.visualizationCheck.field(true));
        assert.notDeepEqual(await page.screenshot(), screenshot, "The replacement renderer did not render FieldLayer lines");
        await page.evaluate(() => window.visualizationCheck.field(false));
        const removed = await page.screenshot();
        if (!removed.equals(screenshot)) {
          await writeFile("/tmp/wiggle-viz-before-fields.png", screenshot);
          await writeFile("/tmp/wiggle-viz-after-fields.png", removed);
        }
        assert.ok(removed.equals(screenshot), "Removing a FieldLayer changed the terrain appearance; screenshots in /tmp/wiggle-viz-{before,after}-fields.png");
      }
      if (view === "section") {
        await page.getByLabel("Section", { exact: true }).press("ArrowRight");
      }
    }
  }
  const result = await page.evaluate(() => window.visualizationCheck.dispose());
  assert.deepEqual(result.errors, []);
  assert.deepEqual(errors, []);
  assert.equal(result.counts.flat, 1);
  assert.ok(result.counts.draw > 0);
  assert.equal(result.counts.globe, views.includes("globe") ? 1 : 0);
  assert.equal(result.counts.materialUpdates > 0, views.includes("globe"));
  assert.equal(result.counts.disposed, 2);
  assert.equal(result.counts.materialDisposed, views.includes("globe") ? 1 : 0);
  assert.equal(result.counts.selected, views.includes("section") ? 2 : 0);
  assert.equal(result.remainingMaps, 0);
  assert.equal(result.remainingGlobes, 0);
  process.stdout.write(`Production renderer/terrain appearance swaps passed for ${views.join(", ")}.\n`);
} finally {
  await browser.close();
  await new Promise<void>(resolveClose => server.close(() => resolveClose()));
}

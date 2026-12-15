import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { build } from "vite";
import { chromium } from "playwright";
import { parseSourceCatalog } from "../src/data/source-catalog.ts";
import type * as CatalogProbe from "./source-catalog-probe.ts";

const prefix = "https://openscitemp.github.io/wiggle/__source_catalog_probe__/";
const manifest = await readFile(new URL("../manifests/sources.json", import.meta.url), "utf8");
const expected = parseSourceCatalog(JSON.parse(manifest));
const wasm = await readFile(new URL("../node_modules/@fieldglass/wasm/full/fieldglass_wasm_bg.wasm", import.meta.url));
const result = await build({ configFile: false, logLevel: "error", build: {
  write: false, target: "es2022", lib: { entry: new URL("./source-catalog-probe.ts", import.meta.url).pathname, formats: ["es"] },
  rolldownOptions: { output: { codeSplitting: false } },
} });
const outputs = (Array.isArray(result) ? result : [result]).flatMap(result => "output" in result ? result.output : []);
const module = outputs.find(chunk => chunk.type === "chunk" && chunk.isEntry);
assert.ok(module?.type === "chunk");

const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROME_PATH
  ? { executablePath: process.env.PLAYWRIGHT_CHROME_PATH } : undefined);
try {
  const context = await browser.newContext();
  await context.route(`${prefix}**`, async route => {
    const name = new URL(route.request().url()).pathname.split("/").at(-1);
    if (name === "probe.js") await route.fulfill({ contentType: "text/javascript", body: module.code });
    else if (name === "fieldglass.wasm") await route.fulfill({ contentType: "application/wasm", body: wasm });
    else if (name === "sources.json") await route.fulfill({ contentType: "application/json", body: manifest });
    else await route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Public source checks</title>" });
  });
  const page = await context.newPage();
  page.on("requestfailed", request => console.error(`${request.failure()?.errorText ?? "Request failed"}: ${request.url()}`));
  page.on("console", message => { if (message.type() === "error") console.error(message.text()); });
  page.on("console", message => { if (message.type() === "log") console.log(message.text()); });
  await page.goto(prefix);
  const failures = await page.evaluate(async prefix => {
    const { probeSource, loadSourceCatalog } = await import(`${prefix}probe.js`) as typeof CatalogProbe;
    const catalog = await loadSourceCatalog(new URL(`${prefix}sources.json`));
    const failures: string[] = [];
    for (const source of catalog.sources) {
      try { console.log(await probeSource(source, `${prefix}fieldglass.wasm`)); }
      catch (error) { failures.push(`${source.id}: ${String(error)}`); }
    }
    return failures;
  }, prefix);
  assert.deepEqual(failures, [], "Every catalog source must return actual anonymously readable browser data.");
  console.log(`Verified ${expected.sources.length} institution/family examples from the production origin in a fresh browser context.`);
} finally { await browser.close(); }

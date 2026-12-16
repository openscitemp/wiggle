import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import type { CatalogEntry } from "./catalog.ts";

test("selects datasources in the built loader and preserves worker reads and offline metadata under /wiggle/", { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "wiggle-browser-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--outDir", root, "--logLevel", "error"]);

  const cert = join(root, "fixture.crt");
  const key = join(root, "fixture.key");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", key, "-out", cert, "-nodes", "-days", "1", "-subj", "/CN=localhost"],
    { stdio: "ignore" });
  const requests: string[] = [];
  const stalled = Promise.withResolvers<void>();
  const provider = httpsServer({ cert: await readFile(cert), key: await readFile(key) }, (request, response) => {
    const range = request.headers.range;
    requests.push(`${request.url} ${range}`);
    if (request.url === "/selected" && range === "bytes=2-4") {
      response.writeHead(206, { "Content-Range": "bytes 2-4/10", "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "Content-Range" });
      response.end(Uint8Array.of(2, 3, 4));
    } else if (request.url === "/selected" && range === "bytes=5-7") {
      stalled.resolve();
    } else {
      response.writeHead(404).end();
    }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => { provider.close(); provider.closeAllConnections(); });
  const providerOrigin = `https://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  const sourceSha256 = "1".repeat(64);
  const selected = `${providerOrigin}/selected`;
  const canonical = `${providerOrigin}/canonical`;
  const file = { kind: "file", formats: ["binary"], provider: "Local fixture", references: [], verificationGroup: "fixture" };
  const fixtures = Buffer.from(JSON.stringify({ version: 2, sourceSha256, entries: [
    { kind: "dataset", id: "fixture", name: "Fixture", description: "<strong>Catalog description</strong>",
      categories: [["fixture"], ["date", "coverage", "2020 to 2022"], ["institution", "Fixture institution"]], resources: [
      { ...file, url: canonical, canonicalProbe: { kind: "file", url: canonical } },
      { ...file, url: selected, metadata: { collection: "original route" } },
    ] },
    { kind: "dataset", id: "alternate", name: "Other fixture", categories: [["fixture"]], resources: [
      { ...file, url: `${providerOrigin}/other`, provider: "Second repository", verificationGroup: undefined },
    ] },
  ] }));
  let catalog = process.env.WIGGLE_TEST_CATALOG ? await readFile(process.env.WIGGLE_TEST_CATALOG) : fixtures;
  const expected = JSON.parse(catalog.toString("utf8")) as { sourceSha256: string; entries: CatalogEntry[] };
  const files = new Set((await readdir(root, { recursive: true })).filter(path => /\.(?:js|html)$/u.test(path)));
  const app = httpServer((request, response) => {
    const path = request.url?.replace(/^\/wiggle\//u, "") || "index.html";
    if (path === "catalog.json") {
      response.writeHead(200, { "Content-Type": "application/json", "Content-Length": catalog.byteLength }).end(catalog);
    } else if (files.has(path)) {
      void readFile(join(root, path)).then(bytes => response.writeHead(200, {
        "Content-Type": path.endsWith(".js") ? "text/javascript" : "text/html",
      }).end(bytes), () => response.writeHead(500).end());
    } else response.writeHead(404).end();
  });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => { app.close(); app.closeAllConnections(); });
  const appOrigin = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROME_PATH, args: ["--renderer-process-limit=2"] });
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const origins = new Set<string>();
  context.on("request", request => origins.add(new URL(request.url()).origin));
  await page.exposeFunction("fixtureReadStarted", () => stalled.promise);
  const loadStarted = performance.now();
  await page.goto(`${appOrigin}/wiggle/datasources.html`);
  await page.waitForFunction(() => document.querySelector("#status")?.textContent === "Verified catalog loaded.");
  assert.equal(await page.locator("#source-sha256").textContent(), expected.sourceSha256);
  assert.equal(await page.locator("#datasets").textContent(), new Intl.NumberFormat().format(expected.entries.filter(item => item.kind === "dataset").length));
  t.diagnostic(`Loaded ${catalog.byteLength} bytes of catalog metadata in ${Math.round(performance.now() - loadStarted)} ms.`);
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);

  const first = expected.entries.find(entry => entry.kind === "dataset");
  assert(first);
  const query = page.getByRole("searchbox");
  const submit = page.getByRole("button", { name: "Search", exact: true });
  const datasource = page.getByLabel("Datasource", { exact: true });
  const details = page.locator("#datasource-details");
  const resourceFields = page.locator("#resource-fields");
  if (expected.entries.filter(entry => entry.kind === "dataset").length > 50) {
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.waitForFunction(() => document.querySelector("#datasource-results")?.textContent?.startsWith("Showing 51–"));
    assert((await datasource.locator("option").count()) <= 51);
    await page.getByRole("button", { name: "Previous", exact: true }).click();
    await page.waitForFunction(() => document.querySelector("#datasource-results")?.textContent?.startsWith("Showing 1–"));
  }
  await query.fill(first.id);
  await query.press("Enter");
  await datasource.selectOption(first.id);
  await details.waitFor({ state: "visible" });
  assert.equal(await details.getByRole("heading").textContent(), first.name);
  assert((await resourceFields.textContent())?.includes(first.resources[0].url));
  assert.deepEqual([...origins], [appOrigin]);

  catalog = fixtures;
  await page.reload();
  await datasource.selectOption("fixture");
  await details.waitFor({ state: "visible" });
  assert((await details.textContent())?.includes("<strong>Catalog description</strong>"));
  assert.equal(await details.locator("strong").count(), 0);
  await page.getByLabel("Resource", { exact: true }).selectOption("1");
  const resourceInformation = await resourceFields.textContent() ?? "";
  assert(resourceInformation.includes(selected) && resourceInformation.includes("original route"));
  assert(!resourceInformation.includes(canonical));
  await datasource.selectOption("alternate");
  await details.getByRole("heading", { name: "Other fixture", exact: true }).waitFor();
  assert((await resourceFields.textContent())?.includes("Second repository"));
  await page.getByLabel("Subject", { exact: true }).selectOption("fixture");
  await page.getByLabel("Institution", { exact: true }).selectOption("Fixture institution");
  await page.getByLabel("Year", { exact: true }).selectOption("2021");
  await query.fill("fix");
  await submit.click();
  await datasource.locator('option[value="fixture"]').waitFor({ state: "attached" });
  assert.equal(await datasource.locator('option[value="alternate"]').count(), 0);
  await query.fill("no matching source here");
  await submit.click();
  await page.getByText("No matching datasources.", { exact: true }).waitFor();
  assert.equal(await details.isHidden(), true);
  assert.deepEqual(requests, []);

  const read = await page.evaluate(async () => {
    const { createDataLayer } = await import(new URL("data.js", document.baseURI).href) as typeof import("./client.ts");
    const data = createDataLayer(new URL("catalog.json", document.baseURI));
    try {
      const summary = await data.load();
      const selection = { kind: "range", datasetId: "fixture", resourceIndex: 1, first: 2, last: 4 } as const;
      const result = await data.read(selection);
      if (result.kind !== "range") throw new Error("Expected a range reply.");
      const controller = new AbortController();
      const pending = data.read({ ...selection, first: 5, last: 7 }, controller.signal);
      const aborted = pending.then(() => false, (error: unknown) => error instanceof DOMException && error.name === "AbortError");
      await (globalThis as typeof globalThis & { fixtureReadStarted(): Promise<void> }).fixtureReadStarted();
      controller.abort();
      return { summary, url: result.url, bytes: [...result.bytes], aborted: await aborted };
    } finally { data.close(); }
  });
  assert.deepEqual(read, { summary: { sourceSha256, datasets: 2, models: 0, resources: 3 }, url: selected, bytes: [2, 3, 4], aborted: true });
  assert.deepEqual(requests, ["/selected bytes=2-4", "/selected bytes=5-7"]);

  catalog = Buffer.from(JSON.stringify({ version: 2, sourceSha256, entries: [] }));
  await page.reload();
  await page.waitForFunction(() => document.querySelector("#status")?.textContent?.includes("Invalid catalog"));
  assert.equal(await page.locator("#metadata").isHidden(), true);
  await context.setOffline(true);
  await page.reload();
  await page.waitForFunction(() => document.querySelector("#status")?.textContent === "Verified catalog loaded.");
  assert.equal(await page.locator("#source-sha256").textContent(), sourceSha256);
  await datasource.selectOption("alternate");
  await details.getByRole("heading", { name: "Other fixture", exact: true }).waitFor();
  assert.deepEqual(requests, ["/selected bytes=2-4", "/selected bytes=5-7"]);
  const cached = await page.evaluate(async () => {
    const cachesList = await Promise.all((await caches.keys()).map(name => caches.open(name)));
    return (await Promise.all(cachesList.map(cache => cache.keys()))).flat().map(request => request.url);
  });
  assert(cached.includes(`${appOrigin}/wiggle/catalog.json`));
  assert(cached.every(url => url.startsWith(`${appOrigin}/wiggle/`)));
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright";

const root = resolve(import.meta.dirname, "../dist");
const bytes = Buffer.from("year,value\n2000,42\n2001,43\n");
let closedStreams = 0;
let updated = false;
const source = createServer((request, response) => {
  if (request.url !== "/denied.csv") response.setHeader("Access-Control-Allow-Origin", "*");
  if (request.url === "/archive/") {
    response.setHeader("content-type", "text/html");
    response.end('<title>Index of /archive/</title><a href="part.csv">Data</a><a href="nested/">Next</a><a href="../">Parent</a>');
  } else if (request.url === "/slow.csv") {
    response.setHeader("content-type", "text/csv");
    response.write("first\n");
    const timer = setTimeout(() => response.end("late\n"), 15_000);
    request.on("close", () => { clearTimeout(timer); closedStreams++; });
  } else if (request.url === "/login.html") {
    response.setHeader("content-type", "text/html");
    response.end("<html>Sign in</html>");
  } else {
    const range = /^bytes=(\d+)-(\d*)$/u.exec(request.headers.range ?? "");
    if (range && request.url !== "/ignore.csv") {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
      response.writeHead(206, { "content-type": "text/csv",
        "access-control-expose-headers": "Content-Range",
        "content-range": "bytes " + start + "-" + end + "/" + bytes.length });
      response.end(bytes.subarray(start, end + 1));
    } else {
      response.setHeader("content-type", "text/csv");
      response.end(bytes);
    }
  }
});
await new Promise<void>(done => source.listen(0, "127.0.0.1", done));
const sourceOrigin = "http://127.0.0.1:" + (source.address() as AddressInfo).port;
const fixture = (id: string, kind: "file" | "directory") => ({
  id, name: id, description: "Temperature readings", categories: [["ocean"]],
  source_locations: [{
    repository: "Fixture observations", role: "origin", information_urls: [sourceOrigin + "/info"],
    downloads: [{ url: sourceOrigin + (kind === "file" ? "/data.csv" : "/archive/"),
      kind, formats: ["csv"], access: "open", version_match: "source_product" }],
  }],
});
const manifestIndex = { schema_version: "1.0", dataset_count: 2,
  categories: [{ id: "ocean", name: "Ocean", url: "ocean.json", dataset_count: 2 }] };
const moduleSource = [
  'import { DatasetCatalog } from "./data.js";',
  'export async function metadata() { return DatasetCatalog.load(new URL("manifests/datasets/index.json", location.origin + "/wiggle/")); }',
  'export async function exercise() {',
  ' const catalog = await metadata();',
  ' const asset = await catalog.firstAssetFor({ id: "file-source" });',
  ' const contents = await (await catalog.open(asset)).text();',
  ' const header = await (await catalog.open(asset, { range: { start: 0, end: 3 } })).text();',
  ' const directory = await catalog.firstAssetFor({ id: "directory-source" });',
  ' const entries = await catalog.listDirectory(directory);',
  ' const data = entries.find(entry => entry.kind === "file");',
  ' const nestedContents = await (await catalog.open(data)).text();',
  ' const controller = new AbortController();',
  ' const stream = await catalog.open({ ...asset, url: new URL("slow.csv", asset.url).href }, { signal: controller.signal });',
  ' const reader = stream.body.getReader();',
  ' const first = await reader.read(); controller.abort();',
  ' let cancelled = false; try { await reader.read(); } catch (error) { cancelled = error.name === "AbortError"; }',
  ' let denied = false; try { await catalog.open({ ...asset, url: new URL("denied.csv", asset.url).href }); } catch { denied = true; }',
  ' let login = false; try { await catalog.open({ ...asset, url: new URL("login.html", asset.url).href }); } catch { login = true; }',
  ' let ignored = false; try { await catalog.open({ ...asset, url: new URL("ignore.csv", asset.url).href }, { range: { start: 0, end: 3 } }); } catch { ignored = true; }',
  ' return { count: catalog.datasets.length, contents, header, children: entries.length, nestedContents, streamed: first.value.length > 0, cancelled, denied, login, ignored };',
  '}',
].join("\n");

function javascript(response: ServerResponse, value: string): void {
  response.writeHead(200, { "content-type": "text/javascript" }).end(value);
}
const app = createServer((request, response) => {
  void (async () => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/wiggle/") {
      response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Data API test</title>");
    } else if (path === "/wiggle/fixture.js") {
      javascript(response, moduleSource);
    } else if (path === "/wiggle/worker.js") {
      javascript(response, 'import { exercise } from "./fixture.js"; onmessage = () => exercise().then(value => postMessage({value}), error => postMessage({error: String(error)}));');
    } else if (path === "/wiggle/loader-service-worker.js") {
      javascript(response, 'import "./service-worker.js"; import { exercise } from "./fixture.js"; self.addEventListener("message", event => event.waitUntil(exercise().then(value => event.ports[0].postMessage({value}), error => event.ports[0].postMessage({error: String(error)}))));');
    } else if (path === "/wiggle/manifests/datasets/index.json") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(manifestIndex));
    } else if (path === "/wiggle/manifests/datasets/ocean.json") {
      const data = fixture("file-source", "file");
      if (updated) data.description = "Updated temperature readings";
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        schema_version: "1.0", datasets: [data, fixture("directory-source", "directory")],
      }));
    } else {
      const file = resolve(root, path.replace(/^\/wiggle\//u, ""));
      if (!path.startsWith("/wiggle/") || !file.startsWith(root + sep)) {
        response.writeHead(404).end();
        return;
      }
      try {
        const types: Record<string, string> = { ".js": "text/javascript", ".json": "application/json" };
        const contents = await readFile(file);
        response.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(contents);
      } catch {
        response.writeHead(404).end();
      }
    }
  })().catch(() => response.destroy());
});
await new Promise<void>(done => app.listen(0, "127.0.0.1", done));
const origin = "http://127.0.0.1:" + (app.address() as AddressInfo).port;
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROME_PATH
  ? { executablePath: process.env.PLAYWRIGHT_CHROME_PATH } : undefined);
try {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(origin + "/wiggle/");
  const expected = { count: 2, contents: bytes.toString(), header: "year", children: 2,
    nestedContents: bytes.toString(), streamed: true, cancelled: true, denied: true, login: true, ignored: true };
  assert.deepEqual(await page.evaluate(async () => {
    const { exercise } = await import(/* @vite-ignore */ location.origin + "/wiggle/fixture.js") as { exercise: () => Promise<unknown> };
    return exercise();
  }), expected);
  assert.deepEqual(await page.evaluate(() => new Promise((done, reject) => {
    const worker = new Worker("./worker.js", { type: "module" });
    worker.onmessage = (event: MessageEvent<{ value?: unknown; error?: string }>) => {
      worker.terminate();
      if (event.data.error) reject(new Error(event.data.error));
      else done(event.data.value);
    };
    worker.onerror = reject;
    worker.postMessage(null);
  })), expected);
  await page.evaluate(async () => {
    await navigator.serviceWorker.register("./loader-service-worker.js", { type: "module", scope: "./" });
  });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  assert.deepEqual(await page.evaluate(() => new Promise((done, reject) => {
    const controller = navigator.serviceWorker.controller;
    if (!controller) throw new Error("Expected the data API page to have a controlling service worker.");
    const channel = new MessageChannel();
    channel.port1.onmessage = (event: MessageEvent<{ value?: unknown; error?: string }>) => {
      channel.port1.close();
      if (event.data.error) reject(new Error(event.data.error));
      else done(event.data.value);
    };
    controller.postMessage(null, [channel.port2]);
  })), expected);
  // Page requests now pass through the production service worker's fetch handler.
  assert.deepEqual(await page.evaluate(async () => {
    const { exercise } = await import(/* @vite-ignore */ location.origin + "/wiggle/fixture.js") as { exercise: () => Promise<unknown> };
    return exercise();
  }), expected);
  updated = true;
  assert.equal(await page.evaluate(async () => {
    const { metadata } = await import(/* @vite-ignore */ location.origin + "/wiggle/fixture.js") as { metadata: () => Promise<{ search: (query: { text: string }) => unknown[] }> };
    return (await metadata()).search({ text: "updated" }).length;
  }), 1, "Category manifests must revalidate while online.");
  assert.equal(await page.evaluate(async origin => {
    const cache = await caches.open("wiggle-data-v1");
    return (await cache.keys()).some(request => request.url.startsWith(origin));
  }, sourceOrigin), false, "Observation streams must not be buffered into CacheStorage.");
  await page.context().setOffline(true);
  assert.equal(await page.evaluate(async () => {
    const { metadata } = await import(/* @vite-ignore */ location.origin + "/wiggle/fixture.js") as { metadata: () => Promise<{ datasets: unknown[] }> };
    return (await metadata()).datasets.length;
  }), 2, "Previously loaded catalog metadata should remain available offline.");
  assert.ok(closedStreams >= 4, "Aborted streams did not close their source connections.");
  assert.deepEqual(errors, []);
  console.log("Data loading passed in a page, web worker and service worker, with CORS, cancellation, ranges and cache policy.");
} finally {
  await browser.close();
  await Promise.all([new Promise<void>(done => app.close(() => done())), new Promise<void>(done => source.close(() => done()))]);
}

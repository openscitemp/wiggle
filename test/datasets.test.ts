import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "vitest";
import { DatasetCatalog, listDatasetDirectory, openDatasetAsset } from "../src/data/datasets.ts";
import { parseDatasetIndex, parseDatasets, sourceUrl } from "../src/data/dataset-manifest.ts";
import type { DatasetAsset, DatasetDefinition } from "../src/data/dataset-protocols.ts";

const catalogUrl = new URL("https://app.example.test/manifests/datasets/index.json");
const fixture: DatasetDefinition = {
  id: "ocean-example", name: "Ocean example", description: "Temperature observations",
  categories: [["ocean", "hydrography"], ["ocean", "carbon"]],
  selection: { time_start: "1991", time_end: "2020" },
  source_locations: [{
    repository: "Scientific archive", role: "archive", information_urls: ["https://data.example.test/info"],
    notes: ["Current source series; retain the historical selection."],
    downloads: [{
      url: "https://data.example.test/observations.csv", kind: "file", formats: ["csv"],
      access: "open", version_match: "source_series", variable: "temperature",
    }],
  }],
};
const index = { schema_version: "1.0", dataset_count: 1,
  categories: [{ id: "ocean", name: "Ocean", url: "ocean.json", dataset_count: 1 }] };
const manifest = { schema_version: "1.0", datasets: [fixture] };

function asset(directory = false): DatasetAsset {
  return {
    ...fixture.source_locations[0].downloads[0],
    url: "https://data.example.test/data/" + (directory ? "" : "observations.csv"),
    kind: directory ? "directory" : "file", datasetId: fixture.id,
    repository: "Scientific archive", informationUrls: ["https://data.example.test/info"], notes: [],
  };
}

function fakeCatalog(fetcher: typeof fetch): Promise<DatasetCatalog> {
  return DatasetCatalog.load(catalogUrl, { fetcher });
}

function jsonFetch(body: unknown): typeof fetch {
  return input => {
    const url = new URL(input instanceof Request ? input.url : input);
    return Promise.resolve(Response.json(url.pathname.endsWith("index.json") ? index : body));
  };
}

void test("categorized manifests retain all 393 verified entries and their scientific source metadata", async () => {
  const requests: string[] = [];
  const catalog = await fakeCatalog(async input => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push(url.href);
    return new Response(await readFile(new URL("../manifests/datasets/" + url.pathname.split("/").at(-1), import.meta.url)));
  });
  assert.equal(catalog.datasets.length, 393);
  assert.equal(requests.length, 5);
  assert.deepEqual(catalog.categories.map(category => [category.id, category.dataset_count]),
    [["atmosphere", 4], ["ice", 1], ["ocean", 385], ["sediment", 3]]);
  assert.equal(catalog.search({ text: "VOSTOK", category: ["ice"] }).length, 1);
  assert.equal(catalog.search({ text: "glodap carbon", category: ["ocean", "carbon"] }).length, 5);
  assert.equal(catalog.search({ id: "not-a-dataset" }).length, 0);
  assert.equal(catalog.datasets.filter(dataset => dataset.id.startsWith("woa")).length, 357);
  const sources = await catalog.assetsFor({ id: "bats-bottle-data-1988-2023", format: "csv" });
  assert.equal(sources.length, 1);
  assert.equal(sources[0]?.selection?.time_end, "2023-12-31");
  assert.equal(sources[0]?.version_match, "source_series");
  assert.match(sources[0]?.notes.join(" ") ?? "", /revised time series/u);
  assert.equal((await catalog.firstAssetFor({ id: "wocectd" }))?.kind, "directory");
  assert.equal(requests.length, 5, "Search and asset selection must not download observations.");
});

void test("catalog validation rejects malformed, duplicate, miscategorized and escaping manifests", async () => {
  assert.throws(() => parseDatasetIndex({ ...index, dataset_count: 2 }), /counts/u);
  assert.throws(() => parseDatasetIndex({ ...index, categories: [...index.categories, ...index.categories] }), /Duplicate/u);
  assert.throws(() => parseDatasets({ ...manifest, datasets: [fixture, fixture] }), /Duplicate/u);
  assert.throws(() => parseDatasets({ ...manifest, schema_version: "2" }), /version/u);
  assert.throws(() => parseDatasets({ ...manifest, datasets: [{ ...fixture, categories: [] }] }), /category/u);
  for (const url of ["http://remote.example/data", "https://person:password@example.test/file", "https://explore.webodv.awi.de/data"]) {
    assert.throws(() => sourceUrl(url, "Test"), /upstream/u);
  }
  assert.equal(sourceUrl("https://foodvalue.example/data", "Test"), "https://foodvalue.example/data");
  await assert.rejects(fakeCatalog(jsonFetch({ ...manifest, datasets: [{ ...fixture, categories: [["ice"]] }] })), /contents/u);
  await assert.rejects(fakeCatalog(jsonFetch({ ...manifest, datasets: [] })), /contents/u);
  let count = 0;
  await assert.rejects(fakeCatalog(() => {
    count++;
    return Promise.resolve(Response.json({ ...index, categories: [{ ...index.categories[0], url: "../private.json" }] }));
  }), /outside/u);
  assert.equal(count, 1);
  await assert.rejects(fakeCatalog(() => Promise.resolve(new Response("", { status: 503 }))), /503/u);
});

void test("search filters hierarchical paths, multiple terms and asset formats without discarding selections", async () => {
  const catalog = await fakeCatalog(jsonFetch(manifest));
  assert.equal(catalog.search({ text: "SCIENTIFIC temperature", category: ["ocean", "carbon"] }).length, 1);
  assert.equal(catalog.search({ category: ["carbon"] }).length, 0);
  assert.equal(catalog.search({ format: "netcdf" }).length, 0);
  assert.deepEqual(catalog.datasets[0]?.selection, fixture.selection);
  assert.equal((await catalog.assetsFor({ format: "netcdf" })).length, 0);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(catalog.assetsFor({}, abort.signal), /abort/iu);
});

void test("asset reads stream anonymous CORS responses and preserve cancellation and range requests", async () => {
  const abort = new AbortController();
  const response = await openDatasetAsset(asset(), { signal: abort.signal, range: { start: 2, end: 4 } },
    (_input, options) => {
      assert.equal(options?.signal, abort.signal);
      assert.equal(options?.mode, "cors");
      assert.equal(options?.credentials, "omit");
      assert.equal(options?.cache, "no-store");
      assert.equal(new Headers(options?.headers).get("Range"), "bytes=2-4");
      return Promise.resolve(new Response(Uint8Array.of(2, 3, 4), {
        status: 206, headers: { "Content-Range": "bytes 2-4/10" },
      }));
    });
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [2, 3, 4]);
  abort.abort();
  let requested = false;
  await assert.rejects(openDatasetAsset(asset(), { signal: abort.signal }, () => {
    requested = true;
    return Promise.resolve(new Response("unreachable"));
  }), /abort/iu);
  assert.equal(requested, false);
  const during = new AbortController();
  const pending = openDatasetAsset(asset(), { signal: during.signal }, (_input, options) =>
    new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("cancelled")))));
  during.abort();
  await assert.rejects(pending, /cancelled/u);
});

void test("range reads fail instead of silently accepting a whole file or a different byte offset", async () => {
  let cancelled = false;
  await assert.rejects(openDatasetAsset(asset(), { range: { start: 2, end: 4 } }, () =>
    Promise.resolve(new Response(new ReadableStream({ cancel() { cancelled = true; } })))), /honor/u);
  assert.equal(cancelled, true);
  await assert.rejects(openDatasetAsset(asset(), { range: { start: 2, end: 4 } }, () =>
    Promise.resolve(new Response("bytes", { status: 206, headers: { "content-range": "bytes 1-3/10" } }))), /different/u);
  await assert.rejects(openDatasetAsset(asset(), { range: { start: -1 } }), /offsets/u);
  // Content-Range need not be exposed by CORS even when the server returns valid 206 bytes.
  const partial = await openDatasetAsset(asset(), { range: { start: 0, end: 1 } }, () =>
    Promise.resolve(new Response("ok", { status: 206 })));
  assert.equal(await partial.text(), "ok");
});

void test("asset loading rejects login HTML, HTTP errors, incomplete files and directories", async () => {
  await assert.rejects(openDatasetAsset(asset(), {}, () =>
    Promise.resolve(new Response("<html>sign in</html>", { headers: { "content-type": "text/html" } }))), /HTML/u);
  await assert.rejects(openDatasetAsset(asset(), {}, () => Promise.resolve(new Response("", { status: 404 }))), /404/u);
  await assert.rejects(openDatasetAsset(asset(), {}, () => Promise.resolve(new Response("part", { status: 206 }))), /incomplete/u);
  await assert.rejects(openDatasetAsset(asset(true)), /Browse/u);
});

void test("directory discovery is worker-safe, bounded to descendants and retains source provenance", async () => {
  const directory = { ...asset(true), url: "https://data.example.test/data/sub/", directoryRoot: "https://data.example.test/data/" };
  const listing = "<title>Index of /data/sub/</title>"
    + '<a href="../">Parent</a><a href="?C=N;O=D">Sort</a>'
    + '<a href="child/">Child</a><a href="file.nc">File</a><a href="file.nc">Duplicate</a>'
    + '<a href="https://evil.example/file.nc">External</a><a href="../../outside.dat">Escape</a>'
    + '<a href="%252e%252e/secret.dat">Encoded escape</a><a href="javascript:alert(1)">Script</a>'
    + '<a href="picture.png">Map</a>';
  const entries = await listDatasetDirectory(directory, undefined, () => Promise.resolve(new Response(listing)));
  assert.deepEqual(entries.map(entry => entry.url), ["https://data.example.test/data/sub/child/",
    "https://data.example.test/data/sub/file.nc", "https://data.example.test/data/sub/picture.png"]);
  assert.ok(entries.every(entry => entry.directoryRoot === directory.directoryRoot && entry.datasetId === fixture.id));
  assert.equal(entries[1]?.formats[0], "netcdf");
  await assert.rejects(listDatasetDirectory(asset(true), undefined, () => Promise.resolve(new Response("<title>Login</title>"))), /public directory/u);
  await assert.rejects(listDatasetDirectory({ ...directory, url: "https://evil.example/" }), /boundary/u);
});

void test("untrusted catalog metadata and directory listings cannot trigger unbounded buffering", async () => {
  let cancelled = false;
  await assert.rejects(listDatasetDirectory(asset(true), undefined, () => Promise.resolve(new Response(
    new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1)); },
      cancel() { cancelled = true; } }),
  ))), /4 MiB/u);
  assert.equal(cancelled, true);
});

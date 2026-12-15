import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "vitest";
import { loadSourceCatalog, parseSourceCatalog, readCatalogSource, type CatalogSource } from "../src/data/source-catalog.ts";
import { MAX_LOCAL_FILE_BYTES } from "../src/fields/protocols.ts";

const catalog = parseSourceCatalog(JSON.parse(await readFile(new URL("../manifests/sources.json", import.meta.url), "utf8")));
const source = catalog.sources[0];
const manifestUrl = new URL("https://example.test/manifests/sources.json");

function example(overrides: Partial<CatalogSource> = {}): CatalogSource {
  return { ...source, ...overrides };
}

void test("catalog has one representative per institution/family and preserves scientific descriptions", () => {
  assert.deepEqual(catalog.sources.map(source => `${source.institution}/${source.family}`).sort(), [
    "Copernicus Marine/marine-files", "ECCC/geomet-ogc", "EUMETSAT/eumetview",
    "GFZ/fdsn-waveforms", "IMOS/AODN/s3-files", "INPE/big-stac-assets", "NASA/egis", "NASA/gibs", "NASA/power-api",
    "NOAA/coops", "NOAA/gml-direct-files", "NOAA/nowcoast", "NOAA/thredds", "PANGAEA/doi-tabular",
    "USGS/earthquake-feed", "USGS/geomagnetism-api", "USGS/sciencebase-files", "USGS/volcano-api", "USGS/water-ogc",
  ].sort());
  assert.ok(catalog.sources.every(source => source.description.length > 100 && source.categories.length > 0));
  assert.match(catalog.sources.find(source => source.family === "fdsn-waveforms")?.description ?? "", /instrument response/u);
  assert.match(catalog.sources.find(source => source.family === "gibs")?.description ?? "", /not numerical/u);
});

void test("duplicate institutions/families, unsafe URLs and invalid categories fail at the manifest boundary", () => {
  assert.throws(() => parseSourceCatalog({ sources: [source, example({ id: "other" })] }), /unique/u);
  assert.throws(() => parseSourceCatalog({ sources: [source, example({ institution: "Other" })] }), /unique/u);
  for (const overrides of [
    { url: "https://user:secret@example.test/file.nc" }, { url: "http://example.test/file.nc" },
    { url: "javascript:alert(1)" }, { categories: [] }, { categories: [[]] }, { categories: [[""]] },
    { format: "portal" },
  ]) {
    assert.throws(() => parseSourceCatalog({ sources: [{ ...source, ...overrides }] }));
  }
});

void test("catalog loading and reads use detached injected fetch, omit credentials and forward cancellation", async () => {
  const controller = new AbortController();
  const urls: string[] = [];
  const payload = { metadata: { units: "m", datum: "MSL" }, data: [{ value: "", quality: "p" }] };
  const fetcher: typeof fetch = function (this: unknown, input, init) {
    assert.equal(this, undefined);
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.mode, "cors");
    assert.equal(init?.cache, "no-store");
    assert.equal(init.signal, controller.signal);
    urls.push(input instanceof Request ? input.url : input instanceof URL ? input.href : input);
    return Promise.resolve(new Response(JSON.stringify(urls.length === 1 ? catalog : payload)));
  };
  const loaded = await loadSourceCatalog(manifestUrl, fetcher, controller.signal);
  assert.deepEqual(loaded, catalog);
  const bytes = await readCatalogSource(example({ format: "json" }), fetcher, controller.signal);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(bytes)), payload);
  assert.deepEqual(urls, [manifestUrl.href, source.url]);
  controller.abort();
  await assert.rejects(readCatalogSource(source, fetcher, controller.signal), { name: "AbortError" });
  assert.equal(urls.length, 2);
});

void test("HTTP failures, oversized data and HTTP 200 service error bodies never become valid datasets", async () => {
  await assert.rejects(readCatalogSource(source, () => Promise.resolve(new Response("offline", { status: 503 }))), /HTTP 503/u);
  await assert.rejects(loadSourceCatalog(manifestUrl, () => Promise.resolve(new Response("offline", { status: 503 }))), /HTTP 503/u);
  const tooLarge = () => Promise.resolve(new Response("x", { headers: { "content-length": String(MAX_LOCAL_FILE_BYTES + 1) } }));
  await assert.rejects(readCatalogSource(source, tooLarge), /100 MB/u);
  await assert.rejects(loadSourceCatalog(manifestUrl, tooLarge), /100 MB/u);
  const error = () => Promise.resolve(new Response('{"error":{"code":400,"message":"Missing slice"}}', {
    headers: { "content-type": "image/tiff" },
  }));
  await assert.rejects(readCatalogSource(source, error), /declared geotiff/u);
  await assert.rejects(readCatalogSource(example({ format: "json" }), error), /declared json/u);
  await assert.rejects(readCatalogSource(example({ format: "png" }), () => Promise.resolve(new Response("<ServiceException/>"))), /declared png/u);
});

void test("native CSV/TSV rows, metadata and missing values are preserved byte for byte", async () => {
  for (const [format, body] of [
    ["csv", '# citation\ntime,value,quality\n2024-01-01,,"0,1,0"\n'],
    ["tsv", '/* metadata */\nage\tdeuterium\n-0.05\t\n1\t-400\n'],
  ] as const) {
    const bytes = new TextEncoder().encode(body);
    assert.deepEqual(await readCatalogSource(example({ format }), () => Promise.resolve(new Response(bytes))), bytes);
  }
  await assert.rejects(readCatalogSource(example({ format: "csv" }), () => Promise.resolve(new Response("<html>login</html>"))), /declared csv/u);
});

void test("GeoJSON retains native coordinates, times, null values and quality properties", async () => {
  const payload = { type: "FeatureCollection", features: [{ type: "Feature",
    geometry: { type: "Point", coordinates: [8, 47, -12] }, properties: { mag: null, time: "2024-01-01T00:00:00Z", quality: "reviewed" } }] };
  const result = await readCatalogSource(example({ format: "geojson" }), () => Promise.resolve(new Response(JSON.stringify(payload))));
  assert.deepEqual(JSON.parse(new TextDecoder().decode(result)), payload);
  await assert.rejects(readCatalogSource(example({ format: "geojson" }), () => Promise.resolve(new Response('{"features":{}}'))), /declared geojson/u);
});

void test("in-flight aborts propagate and binary/JSON mismatches are rejected", async () => {
  const controller = new AbortController();
  const fetcher: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true });
  });
  const pending = readCatalogSource(source, fetcher, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  for (const format of ["netcdf", "geotiff", "jpeg", "miniseed"] as const) {
    await assert.rejects(readCatalogSource(example({ format }), () => Promise.resolve(new Response("not scientific data"))), /declared/u);
  }
  await assert.rejects(readCatalogSource(example({ format: "json" }), () => Promise.resolve(new Response("not JSON"))), SyntaxError);
});

void test("cross-origin compressed Content-Length does not truncate a decompressed browser response", async () => {
  const payload = new TextEncoder().encode('{"observations":[1,2,3,4,5]}');
  const fetcher: typeof fetch = () => {
    const response = new Response(payload, { headers: { "content-length": "12" } });
    Object.defineProperty(response, "type", { value: "cors" });
    return Promise.resolve(response);
  };
  assert.deepEqual(await readCatalogSource(example({ format: "json" }), fetcher), payload);
});

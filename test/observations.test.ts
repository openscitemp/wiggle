import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "vitest";
import {
  loadObservationManifest, loadObservationSource, parseObservationManifest, type ObservationSource,
} from "../src/data/observations.ts";

const url = new URL("https://example.test/manifests/observations.json");
const manifest = parseObservationManifest(JSON.parse(await readFile(
  new URL("../manifests/observations.json", import.meta.url), "utf8",
)));

function source(id: string): ObservationSource {
  const source = manifest.sources.find(source => source.id === id);
  assert.ok(source);
  return source;
}

function response(body: string): typeof fetch {
  return () => Promise.resolve(new Response(body));
}

const event = {
  type: "Feature",
  id: "earthquake",
  geometry: { type: "Point", coordinates: [7.5, 46.5, 12] },
  properties: { mag: null, time: 1_700_000_000_000, status: "reviewed" },
};

void test("example manifest has unique sources across Earth-system categories and validates adapters", () => {
  assert.equal(manifest.sources.length, 6);
  assert.deepEqual([...new Set(manifest.sources.flatMap(source => source.categories))].sort(),
    ["atmosphere", "cryosphere", "ocean", "paleoclimate", "tectonics"]);
  assert.ok(manifest.sources.every(source => new URL(source.url).protocol === "https:"));
  assert.throws(() => parseObservationManifest({ sources: [manifest.sources[0], manifest.sources[0]] }), /unique/u);
  assert.throws(() => parseObservationManifest({ sources: [{ ...source("usgs-earthquakes-week"), categories: [] }] }), /non-empty/u);
  assert.throws(() => parseObservationManifest({ sources: [{ ...source("usgs-earthquakes-week"), adapter: { type: "unknown" } }] }), /Unsupported/u);
  assert.throws(() => parseObservationManifest({ sources: [{ ...source("noaa-mauna-loa-co2"), adapter: {
    type: "numeric-table", delimiter: "csv", columns: [],
  } }] }), /delimiter/u);
});

void test("NOAA numeric tables retain uncertainties and preamble while mapping column-specific missing values", async () => {
  const result = await loadObservationSource(source("noaa-mauna-loa-co2"), url,
    response("# credit and station notices\r\n1958 3 1958.2027 315.71 314.44 -1 -9.99 -0.99\r\n1958 4 1958.2877 -99.99 315.16 20 0.5 0.1\n"));
  assert.equal(result.type, "numeric-table");
  if (result.type !== "numeric-table") throw new Error("Expected numeric table.");
  assert.deepEqual(result.data.rows, [
    [1958, 3, 1958.2027, 315.71, 314.44, null, null, null],
    [1958, 4, 1958.2877, null, 315.16, 20, 0.5, 0.1],
  ]);
  assert.match(result.data.preamble, /credit/u);
  assert.equal(result.data.columns[3]?.units, "ppm");
});

void test("PANGAEA tables preserve empty cells, age scale, metadata and scientific notation", async () => {
  const epica = source("epica-dome-c-deuterium");
  const result = await loadObservationSource(epica, url,
    response(`/* licence and age model */\n${String(epica.adapter.header)}\n0\t-0.05\t\t\t1\n1\t0.1\t-4e2\t-1.2\t2\n`));
  assert.equal(result.type, "numeric-table");
  if (result.type !== "numeric-table") throw new Error("Expected numeric table.");
  assert.deepEqual(result.data.rows, [[0, -0.05, null, null, 1], [1, 0.1, -400, -1.2, 2]]);
  assert.equal(result.data.columns[1]?.units, "ka BP (EDC3)");
  assert.match(result.data.preamble, /licence and age model/u);
  await assert.rejects(loadObservationSource(epica, url, response("<html>challenge</html>")), /header/u);
  const co2 = source("noaa-mauna-loa-co2");
  for (const row of ["1 2", "1958 3 1958.2 bad 314 -1 -9.99 -0.99", "1958 3 1958.2 1e999 314 -1 -9.99 -0.99", "# only comments"]) {
    await assert.rejects(loadObservationSource(co2, url, response(row)), /column count|Invalid number|finite|no data/u);
  }
});

void test("GeoJSON retains native times, depth conventions, nulls, quality and provider metadata", async () => {
  const collection = { type: "FeatureCollection", metadata: { count: 1 }, features: [event] };
  const result = await loadObservationSource(source("usgs-earthquakes-week"), url, response(JSON.stringify(collection)));
  assert.deepEqual(result, { type: "geojson", data: collection });
  const emsc = { ...event, geometry: { type: "Point", coordinates: [7.5, 46.5, -12] },
    properties: { time: "2024-01-01T00:00:00Z", depth: 12, magtype: "ml", mag: 2.4 } };
  assert.deepEqual(await loadObservationSource(source("emsc-earthquakes-example"), url,
    response(JSON.stringify({ type: "FeatureCollection", features: [emsc] }))),
  { type: "geojson", data: { type: "FeatureCollection", features: [emsc] } });
  const empty = { type: "FeatureCollection", features: [] };
  assert.deepEqual(await loadObservationSource(source("usgs-earthquakes-week"), url, response(JSON.stringify(empty))),
    { type: "geojson", data: empty });
});

void test("NASA POWER's GeoJSON keeps date keys, units, time standard and missing sentinel", async () => {
  const power = { ...event, properties: { parameter: { T2M: { "20240101": -999, "20240102": 2.5 } } },
    header: { fill_value: -999, time_standard: "LST" }, parameters: { T2M: { units: "C" } } };
  assert.deepEqual(await loadObservationSource(source("nasa-power-alps-temperature"), url, response(JSON.stringify(power))),
    { type: "geojson", data: power });
});

void test("malformed GeoJSON fails rather than presenting invalid coordinates as observations", async () => {
  for (const body of [
    { type: "FeatureCollection", features: {} },
    { ...event, properties: null },
    { ...event, geometry: { type: "LineString", coordinates: [7, 46] } },
    { ...event, geometry: { type: "Point", coordinates: [181, 46] } },
    { ...event, geometry: { type: "Point", coordinates: [7, "46"] } },
  ]) {
    await assert.rejects(loadObservationSource(source("usgs-earthquakes-week"), url, response(JSON.stringify(body))), /GeoJSON/u);
  }
});

void test("CO-OPS keeps numeric strings, missing values, datum context and QC fields and reports API errors", async () => {
  const body = { metadata: { id: "9414290" }, data: [
    { t: "2024-01-01 00:00", v: "0.376", s: "0.045", f: "0,0,0,0", q: "p" },
    { t: "2024-01-01 00:06", v: "", f: "1,0,0,0", q: "p" },
  ] };
  const coops = source("noaa-san-francisco-water-level");
  assert.deepEqual(await loadObservationSource(coops, url, response(JSON.stringify(body))), { type: "coops", data: body });
  await assert.rejects(loadObservationSource(coops, url, response(JSON.stringify({ error: { message: "No data was found." } }))), /No data/u);
  for (const entry of [{ t: "not a date", v: "1" }, { t: "2024-02-30 00:00", v: "1" },
    { t: "2024-01-01 00:00", v: "broken" }, { t: "2024-01-01 00:00", v: " " }]) {
    await assert.rejects(loadObservationSource(coops, url, response(JSON.stringify({ ...body, data: [entry] }))), /CO-OPS/u);
  }
});

void test("accessors inject detached fetch, resolve relative URLs, bypass stale caches and forward cancellation", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const fetcher: typeof fetch = function (this: unknown, input, init) {
    assert.equal(this, undefined);
    assert.equal(init?.mode, "cors");
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.signal, controller.signal);
    calls.push(input instanceof Request ? input.url : input instanceof URL ? input.href : input);
    return Promise.resolve(new Response(JSON.stringify(calls.length === 1 ? manifest : event)));
  };
  const loaded = await loadObservationManifest(url, fetcher, controller.signal);
  await loadObservationSource({ ...loaded.sources[2], url: "../events.json" }, url, fetcher, controller.signal);
  assert.deepEqual(calls, [url.href, "https://example.test/events.json"]);
  controller.abort();
  await assert.rejects(loadObservationSource(source("usgs-earthquakes-week"), url, fetcher, controller.signal), { name: "AbortError" });
  assert.equal(calls.length, 2);
});

void test("HTTP, JSON and in-flight abort failures propagate without manufacturing data", async () => {
  const usgs = source("usgs-earthquakes-week");
  const unavailable: typeof fetch = () => Promise.resolve(new Response("offline", { status: 503 }));
  await assert.rejects(loadObservationManifest(url, unavailable), /HTTP 503/u);
  await assert.rejects(loadObservationSource(usgs, url, unavailable), /HTTP 503/u);
  await assert.rejects(loadObservationSource(usgs, url, response("<html>not JSON</html>")), SyntaxError);
  const controller = new AbortController();
  const fetcher: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true });
  });
  const pending = loadObservationSource(usgs, url, fetcher, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

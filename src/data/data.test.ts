import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { parseCatalog } from "./catalog.ts";
import { DataError, datasourceQueryLimit, entryPageLimit, resourceLimit } from "./protocol.ts";
import { DataSession } from "./session.ts";
import { jsonBytes, readBody, readRange, request } from "./transport.ts";

const sourceSha256 = "a".repeat(64);
const catalogUrl = "https://app.example.test/wiggle/catalog.json";
const ownerUrl = "https://archive.example.test/verified.tif";
const targetUrl = "https://archive.example.test/target.tif";
const itemsUrl = "https://service.example.test/items?limit=1";
const dataset = {
  kind: "dataset", id: "ice", name: "Sea ice", categories: [["cryosphere"]], resources: [
    { kind: "file", url: ownerUrl, formats: ["geotiff"], provider: "Archive", references: [],
      verificationGroup: "archive", canonicalProbe: { kind: "file", url: ownerUrl } },
    { kind: "file", url: targetUrl, formats: ["geotiff"], provider: "Archive", references: [], verificationGroup: "archive" },
    { kind: "service", url: "https://service.example.test/", formats: ["geojson"], provider: "Service", references: [],
      probes: [{ kind: "json", url: itemsUrl }], metadata: { collection: "ice" } },
  ],
} as const;
const model = {
  kind: "model", id: "model", name: "Snow model", categories: [["cryosphere"]],
  inputs: [{ id: "ice" }], outputs: [], parameters: [],
  profiles: [{ id: "arctic", bindings: { ice: { dataset: dataset.id } } }],
} as const;
const catalog = { version: 2, sourceSha256, entries: [dataset, model] };
const signal = () => new AbortController().signal;

test("preserves verified catalog metadata and rejects invalid identities and bindings", () => {
  const result = parseCatalog(catalog);
  assert.deepEqual(result.summary, { sourceSha256, datasets: 1, models: 1, resources: 3 });
  assert.deepEqual(result.byId.get(dataset.id), dataset);
  assert.throws(() => parseCatalog({ ...catalog, sourceSha256: "invalid" }), /sourceSha256/u);
  assert.throws(() => parseCatalog({ ...catalog, entries: [dataset, dataset] }), /duplicate/u);
  assert.throws(() => parseCatalog({ ...catalog, entries: [{ ...dataset, id: "different" }, model] }), /bindings/u);
  assert.throws(() => parseCatalog({ ...catalog, entries: [dataset, { ...model, inputs: [{ id: "unbound" }] }] }), /expected declared inputs/u);
  assert.throws(() => parseCatalog({ ...catalog, entries: [dataset, { ...model, inputs: [{ id: "ice" }, { id: "ice" }] }] }), /duplicated/u);
  assert.throws(() => parseCatalog({ ...catalog, entries: [{ ...dataset, resources: [
    { ...dataset.resources[0], url: "https://user:password@archive.example.test/file" },
  ] }] }), /resources\[0\]\.url/u);
});

test("loads metadata once and reads only the specifically selected resource or probe", async t => {
  const visits: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    visits.push(url);
    assert.equal(init.credentials, "omit");
    if (url === catalogUrl) return Response.json(catalog);
    assert.equal(init.cache, "no-store");
    if (url === itemsUrl) return Response.json({ features: [] });
    assert.equal(url, targetUrl);
    assert.equal(new Headers(init.headers).get("range"), "bytes=3-5");
    return new Response(Uint8Array.of(3, 4, 5), { status: 206, headers: { "Content-Range": "bytes 3-5/8" } });
  });
  const session = new DataSession(new URL(catalogUrl).origin, false);
  await assert.rejects(session.execute({ kind: "load", url: "https://other.example.test/catalog.json" }, signal()), { code: "invalid-selection" });
  await session.execute({ kind: "load", url: catalogUrl }, signal());
  await session.execute({ kind: "load", url: catalogUrl }, signal());
  assert.deepEqual(await session.execute({ kind: "entry", entryId: dataset.id }, signal()), dataset);
  assert.deepEqual(await session.execute({ kind: "page", offset: 1, limit: 1 }, signal()), {
    entries: [{ kind: "model", id: model.id, name: model.name, categories: model.categories }], total: 2,
  });
  assert.deepEqual(visits, [catalogUrl]);

  const range = await session.execute({ kind: "read", selection: { kind: "range", datasetId: dataset.id, resourceIndex: 1, first: 3, last: 5 } }, signal());
  assert(range && "kind" in range && range.kind === "range");
  assert.deepEqual(range.bytes, Uint8Array.of(3, 4, 5));
  assert.equal(range.verificationGroup, "archive");
  assert.equal(range.sourceSha256, sourceSha256);
  assert.equal(range.url, targetUrl);
  await assert.rejects(session.execute({ kind: "read", selection: { kind: "json", datasetId: dataset.id, resourceIndex: 2 } }, signal()),
    { code: "invalid-selection" });
  const json = await session.execute({ kind: "read", selection: { kind: "json", datasetId: dataset.id, resourceIndex: 2, probeIndex: 0 } }, signal());
  assert(json && "kind" in json && json.kind === "json");
  assert.deepEqual(json.value, { features: [] });
  assert.deepEqual(visits, [catalogUrl, targetUrl, itemsUrl]);
});

test("searches and pages datasource summaries in catalog order", async t => {
  const whoi = "Woods Hole Oceanographic Institution (WHOI)";
  const second = { ...dataset, id: "snow-observations", name: "Snow observations",
    categories: [["cryosphere", "snow"], ["institution", whoi], ["date", "coverage", "2010-03-01 to 2012-10-01"]] };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ ...catalog, entries: [dataset, model, second] }));
  const session = new DataSession(new URL(catalogUrl).origin, false);
  await session.execute({ kind: "load", url: catalogUrl }, signal());
  const search = (query: string, offset = 0, limit = 2) => session.execute({ kind: "datasources", query, offset, limit }, signal());
  const summary = ({ id, name, categories }: typeof dataset | typeof second) => ({ id, name, categories, kind: "dataset" });
  assert.deepEqual(await search("CrYoSpHeRe ARCHIVE", 0, 1), { entries: [summary(dataset)], total: 2 });
  assert.deepEqual(await search("cryosphere archive", 1, 1), { entries: [summary(second)], total: 2 });
  assert.deepEqual(await search("sea ICE"), { entries: [summary(dataset)], total: 1 });
  assert.deepEqual(await search("snow-observations"), { entries: [summary(second)], total: 1 });
  assert.deepEqual(await search("snow model"), { entries: [], total: 0 });
  assert.deepEqual(await search(""), { entries: [summary(dataset), summary(second)], total: 2 });
  assert.deepEqual(await session.execute({ kind: "datasourceFacets" }, signal()), {
    subjects: ["cryosphere", "cryosphere › snow"], institutions: ["Archive", "Service", whoi],
    years: [2012, 2011, 2010], hasUndated: true,
  });
  assert.deepEqual(await session.execute({
    kind: "datasources", query: "snow obs", offset: 0, limit: 2,
    filters: { subject: "cryosphere › snow", institution: whoi, year: 2011 },
  }, signal()), { entries: [summary(second)], total: 1 });
  assert.deepEqual(await session.execute({
    kind: "datasources", query: "", offset: 0, limit: 2, filters: { year: "undated" },
  }, signal()), { entries: [summary(dataset)], total: 1 });
  assert.deepEqual(await session.execute({
    kind: "datasources", query: "sea ice", offset: 0, limit: 2, filters: { institution: whoi },
  }, signal()), { entries: [], total: 0 });
  await assert.rejects(search("x".repeat(datasourceQueryLimit + 1)), { code: "invalid-selection" });
  await assert.rejects(search("", 0, entryPageLimit + 1), { code: "invalid-selection" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("rejects oversized bodies and ignored, hidden, or mismatched byte ranges", async t => {
  let discarded = 0;
  const body = () => new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Uint8Array.of(1, 2, 3, 4)); },
    cancel() { discarded++; },
  });
  await assert.rejects(readBody(new Response(body()), 3, signal()), { code: "byte-limit" });
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(body()));
  await assert.rejects(readRange(targetUrl, 0, resourceLimit, signal()), { code: "invalid-selection" });
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(readRange(targetUrl, 0, 3, signal()), { code: "unsupported-response" });
  fetch.mock.mockImplementation(async () => new Response(body(), { status: 206 }));
  await assert.rejects(readRange(targetUrl, 0, 3, signal()), { code: "unsupported-response" });
  fetch.mock.mockImplementation(async () => new Response(body(), { status: 206, headers: { "Content-Range": "bytes 1-4/8" } }));
  await assert.rejects(readRange(targetUrl, 0, 3, signal()), { code: "unsupported-response" });
  fetch.mock.mockImplementation(async () => new Response(body(), { status: 206, headers: {
    "Content-Range": "bytes 0-3/8", "Content-Type": "text/html",
  } }));
  await assert.rejects(readRange(targetUrl, 0, 3, signal()), { code: "unsupported-response" });
  fetch.mock.mockImplementation(async () => new Response(body(), { status: 206, headers: {
    "Content-Range": "bytes 0-3/8", "Content-Encoding": "gzip",
  } }));
  await assert.rejects(readRange(targetUrl, 0, 3, signal()), /encoded byte range/u);
  assert.equal(discarded, 6);
  await assert.rejects(jsonBytes(Response.json({}, { headers: { "Content-Type": "application/problem+json" } }), 32, signal()),
    { code: "unsupported-response" });
});

test("retries transient HTTP failures once, honors backoff and cancels promptly", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 503, headers: { "Retry-After": "0" } }));
  fetch.mock.mockImplementationOnce(async () => Response.json({}), 1);
  assert.equal((await request(targetUrl, signal(), {})).status, 200);
  assert.equal(fetch.mock.callCount(), 2);

  fetch.mock.mockImplementation(async () => Response.json({}, { status: 429, headers: { "Retry-After": "10" } }));
  await assert.rejects(request(targetUrl, signal(), {}), (error: unknown) => error instanceof DataError && error.code === "http");
  assert.equal(fetch.mock.callCount(), 3);

  fetch.mock.mockImplementation(async () => Response.json({}, { status: 503, headers: { "Retry-After": "2" } }));
  const controller = new AbortController();
  const pending = request(targetUrl, controller.signal, {});
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await setImmediate();
  controller.abort();
  await rejected;
  assert.equal(fetch.mock.callCount(), 4);
});

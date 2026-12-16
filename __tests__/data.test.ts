import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import initFieldglass from "@fieldglass/wasm/full";
import { parseVerifiedCatalog } from "../src/data/catalog/index.ts";
import {
    DataError,
    datasourceQueryLimit,
    entryPageLimit,
    resourceLimit,
    type AccessResult,
} from "../src/data/protocol.ts";
import { DataSession } from "../src/data/session.ts";
import { resourceRoutes } from "../src/data/access/routes.ts";
import { parseTable } from "../src/data/decoders/delimited.ts";
import { parseFeatures } from "../src/data/decoders/geojson.ts";
import {
    coverageValue,
    parseCoverage,
} from "../src/data/decoders/coveragejson.ts";
import { geoMetSelection } from "../src/data/access/geomet.ts";
import { tableSeries } from "../src/data/sdk.ts";
import {
    jsonBytes,
    readBody,
    readRange,
    request,
} from "../src/data/access/transport.ts";
import { zarrFixture } from "./zarr-fixture.ts";

const sourceSha256 = "a".repeat(64);
const catalogUrl = "https://app.example.test/wiggle/catalog.json";
const ownerUrl = "https://archive.example.test/verified.tif";
const targetUrl = "https://archive.example.test/target.tif";
const itemsUrl = "https://service.example.test/items?limit=1";
const dataset = {
    kind: "dataset",
    id: "ice",
    name: "Sea ice",
    categories: [["cryosphere"]],
    resources: [
        {
            kind: "file",
            url: ownerUrl,
            formats: ["geotiff"],
            provider: "Archive",
            references: [],
            verificationGroup: "archive",
            canonicalProbe: { kind: "file", url: ownerUrl },
        },
        {
            kind: "file",
            url: targetUrl,
            formats: ["geotiff"],
            provider: "Archive",
            references: [],
            verificationGroup: "archive",
        },
        {
            kind: "service",
            url: "https://service.example.test/",
            formats: ["geojson"],
            provider: "Service",
            references: [],
            probes: [{ kind: "json", url: itemsUrl }],
            metadata: { collection: "ice" },
        },
    ],
} as const;

const model = {
    kind: "model",
    id: "model",
    name: "Snow model",
    categories: [["cryosphere"]],
    inputs: [{ id: "ice" }],
    outputs: [],
    parameters: [],
    profiles: [{ id: "arctic", bindings: { ice: { dataset: dataset.id } } }],
} as const;

const catalog = { version: 2, sourceSha256, entries: [dataset, model] };
const signal = () => new AbortController().signal;

test("preserves verified catalog metadata and rejects invalid identities and bindings", () => {
    const result = parseVerifiedCatalog(catalog);
    assert.deepEqual(result.summary, {
        sourceSha256,
        datasets: 1,
        models: 1,
        resources: 3,
    });
    assert.equal(result.byId.get(dataset.id), dataset);
    assert.throws(
        () => parseVerifiedCatalog({ ...catalog, sourceSha256: "invalid" }),
        /sourceSha256/u,
    );
    assert.throws(
        () => parseVerifiedCatalog({ ...catalog, entries: [dataset, dataset] }),
        /duplicate/u,
    );
    assert.throws(
        () =>
            parseVerifiedCatalog({
                ...catalog,
                entries: [{ ...dataset, id: "different" }, model],
            }),
        /bindings/u,
    );
    assert.throws(
        () =>
            parseVerifiedCatalog({
                ...catalog,
                entries: [dataset, { ...model, inputs: [{ id: "unbound" }] }],
            }),
        /expected declared inputs/u,
    );
    assert.throws(
        () =>
            parseVerifiedCatalog({
                ...catalog,
                entries: [
                    dataset,
                    { ...model, inputs: [{ id: "ice" }, { id: "ice" }] },
                ],
            }),
        /duplicated/u,
    );
    assert.throws(
        () =>
            parseVerifiedCatalog({
                ...catalog,
                entries: [
                    {
                        ...dataset,
                        resources: [
                            {
                                ...dataset.resources[0],
                                url: "https://user:password@archive.example.test/file",
                            },
                        ],
                    },
                ],
            }),
        /resources\[0\]\.url/u,
    );
});

test("loads metadata once and reads only the specifically selected resource or probe", async (t) => {
    const visits: string[] = [];
    t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init: RequestInit) => {
            visits.push(url);
            assert.equal(init.credentials, "omit");
            if (url === catalogUrl) return Response.json(catalog);
            assert.equal(init.cache, "no-store");
            if (url === itemsUrl) return Response.json({ features: [] });
            assert.equal(url, targetUrl);
            assert.equal(new Headers(init.headers).get("range"), "bytes=3-5");

            return new Response(Uint8Array.of(3, 4, 5), {
                status: 206,
                headers: { "Content-Range": "bytes 3-5/8" },
            });
        },
    );
    const session = new DataSession(new URL(catalogUrl).origin, false);
    await assert.rejects(
        session.execute(
            { kind: "load", url: "https://other.example.test/catalog.json" },
            signal(),
        ),
        { code: "invalid-selection" },
    );
    await session.execute({ kind: "load", url: catalogUrl }, signal());
    await session.execute({ kind: "load", url: catalogUrl }, signal());
    assert.deepEqual(
        await session.execute({ kind: "entry", entryId: dataset.id }, signal()),
        dataset,
    );
    assert.deepEqual(
        await session.execute({ kind: "page", offset: 1, limit: 1 }, signal()),
        {
            entries: [
                {
                    kind: "model",
                    id: model.id,
                    name: model.name,
                    categories: model.categories,
                },
            ],
            total: 2,
        },
    );
    assert.deepEqual(visits, [catalogUrl]);

    const selection = { datasetId: dataset.id, resourceIndex: 1 };
    const request = { kind: "range", first: 3, last: 5 } as const;
    const legacyRead = {
        kind: "read",
        selection: { ...selection, ...request },
    } as const;

    const accessRange = async () => {
        const result = await session.execute(
            { kind: "access", selection, request, cache: "default" },
            signal(),
        );

        assert(result && "cached" in result);

        return result;
    };

    const range = await session.execute(legacyRead, signal());
    assert(range && "kind" in range && range.kind === "range");
    assert.deepEqual(range.bytes, Uint8Array.of(3, 4, 5));
    assert.equal(range.verificationGroup, "archive");
    assert.equal(range.sourceSha256, sourceSha256);
    assert.equal(range.url, targetUrl);
    assert.equal((await accessRange()).cached, false);
    assert.deepEqual(await session.execute(legacyRead, signal()), range);
    assert.equal((await accessRange()).cached, true);
    await assert.rejects(
        session.execute(
            {
                kind: "read",
                selection: {
                    kind: "json",
                    datasetId: dataset.id,
                    resourceIndex: 2,
                },
            },
            signal(),
        ),
        { code: "invalid-selection" },
    );
    const json = await session.execute(
        {
            kind: "read",
            selection: {
                kind: "json",
                datasetId: dataset.id,
                resourceIndex: 2,
                probeIndex: 0,
            },
        },
        signal(),
    );

    assert(json && "kind" in json && json.kind === "json");
    assert.deepEqual(json.value, { features: [] });
    assert.deepEqual(visits, [
        catalogUrl,
        targetUrl,
        targetUrl,
        targetUrl,
        itemsUrl,
    ]);
});

test("offers one byte-range choice when a TIFF probe aliases the file URL", () => {
    const resource = {
        ...dataset.resources[1],
        probes: [{ kind: "tiff", url: targetUrl }],
    } as const;

    const ranges = resourceRoutes(resource).filter(({ supports }) =>
        supports.includes("range"),
    );

    assert.deepEqual(
        ranges.map(({ url, probeIndex }) => [url, probeIndex]),
        [[targetUrl, undefined]],
    );
});

test("searches and pages datasource summaries in catalog order", async (t) => {
    const whoi = "Woods Hole Oceanographic Institution (WHOI)";
    const second = {
        ...dataset,
        id: "snow-observations",
        name: "Snow observations",
        categories: [
            ["cryosphere", "snow"],
            ["institution", whoi],
            ["date", "coverage", "2010-03-01 to 2012-10-01"],
        ],
    };

    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({ ...catalog, entries: [dataset, model, second] }),
    );

    const session = new DataSession(new URL(catalogUrl).origin, false);
    await session.execute({ kind: "load", url: catalogUrl }, signal());
    const search = (query: string, offset = 0, limit = 2) =>
        session.execute(
            { kind: "datasources", query, offset, limit },
            signal(),
        );

    const summary = ({
        id,
        name,
        categories,
    }: typeof dataset | typeof second) => ({
        id,
        name,
        categories,
        kind: "dataset",
    });

    assert.deepEqual(await search("CrYoSpHeRe ARCHIVE", 0, 1), {
        entries: [summary(dataset)],
        total: 2,
    });
    assert.deepEqual(await search("cryosphere archive", 1, 1), {
        entries: [summary(second)],
        total: 2,
    });
    assert.deepEqual(await search("sea ICE"), {
        entries: [summary(dataset)],
        total: 1,
    });
    assert.deepEqual(await search("snow-observations"), {
        entries: [summary(second)],
        total: 1,
    });
    assert.deepEqual(await search("snow model"), { entries: [], total: 0 });
    assert.deepEqual(await search(""), {
        entries: [summary(dataset), summary(second)],
        total: 2,
    });
    assert.deepEqual(
        await session.execute({ kind: "datasourceFacets" }, signal()),
        {
            subjects: ["cryosphere", "cryosphere › snow"],
            institutions: ["Archive", "Service", whoi],
            years: [2012, 2011, 2010],
            hasUndated: true,
            formats: ["geojson", "geotiff"],
            representations: [
                { kind: "features", datasets: 2 },
                { kind: "json", datasets: 2 },
                { kind: "range", datasets: 2 },
            ],
        },
    );
    assert.deepEqual(
        await session.execute(
            {
                kind: "datasources",
                query: "snow obs",
                offset: 0,
                limit: 2,
                filters: {
                    subject: "cryosphere › snow",
                    institution: whoi,
                    year: 2011,
                    representation: "features",
                },
            },
            signal(),
        ),
        { entries: [summary(second)], total: 1 },
    );
    assert.deepEqual(
        await session.execute(
            {
                kind: "datasources",
                query: "",
                offset: 0,
                limit: 2,
                filters: { year: "undated" },
            },
            signal(),
        ),
        { entries: [summary(dataset)], total: 1 },
    );
    assert.deepEqual(
        await session.execute(
            {
                kind: "datasources",
                query: "sea ice",
                offset: 0,
                limit: 2,
                filters: { institution: whoi },
            },
            signal(),
        ),
        { entries: [], total: 0 },
    );
    assert.deepEqual(
        await session.execute(
            {
                kind: "datasources",
                query: "",
                offset: 0,
                limit: 2,
                filters: { format: "geotiff", representation: "coverage" },
            },
            signal(),
        ),
        { entries: [], total: 0 },
    );
    await assert.rejects(search("x".repeat(datasourceQueryLimit + 1)), {
        code: "invalid-selection",
    });
    await assert.rejects(search("", 0, entryPageLimit + 1), {
        code: "invalid-selection",
    });
    assert.equal(fetch.mock.callCount(), 1);
});

test("rejects oversized bodies and ignored, hidden, or mismatched byte ranges", async (t) => {
    let discarded = 0;
    const body = () =>
        new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(Uint8Array.of(1, 2, 3, 4));
            },
            cancel() {
                discarded++;
            },
        });

    await assert.rejects(readBody(new Response(body()), 3, signal()), {
        code: "byte-limit",
    });
    const fetch = t.mock.method(
        globalThis,
        "fetch",
        async () => new Response(body()),
    );

    await assert.rejects(readRange(targetUrl, 0, resourceLimit, signal()), {
        code: "invalid-selection",
    });
    assert.equal(fetch.mock.callCount(), 0);
    await assert.rejects(readRange(targetUrl, 0, 3, signal()), {
        code: "unsupported-response",
    });
    fetch.mock.mockImplementation(
        async () => new Response(body(), { status: 206 }),
    );
    await assert.rejects(readRange(targetUrl, 0, 3, signal()), {
        code: "unsupported-response",
    });
    fetch.mock.mockImplementation(
        async () =>
            new Response(body(), {
                status: 206,
                headers: { "Content-Range": "bytes 1-4/8" },
            }),
    );
    await assert.rejects(readRange(targetUrl, 0, 3, signal()), {
        code: "unsupported-response",
    });
    fetch.mock.mockImplementation(
        async () =>
            new Response(body(), {
                status: 206,
                headers: {
                    "Content-Range": "bytes 0-3/8",
                    "Content-Type": "text/html",
                },
            }),
    );
    await assert.rejects(readRange(targetUrl, 0, 3, signal()), {
        code: "unsupported-response",
    });
    fetch.mock.mockImplementation(
        async () =>
            new Response(body(), {
                status: 206,
                headers: {
                    "Content-Range": "bytes 0-3/8",
                    "Content-Encoding": "gzip",
                },
            }),
    );
    await assert.rejects(
        readRange(targetUrl, 0, 3, signal()),
        /encoded byte range/u,
    );
    assert.equal(discarded, 6);
    await assert.rejects(
        jsonBytes(
            Response.json(
                {},
                { headers: { "Content-Type": "application/problem+json" } },
            ),
            32,
            signal(),
        ),
        { code: "unsupported-response" },
    );
});

test("retries transient HTTP failures once, honors backoff and cancels promptly", async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({}, { status: 503, headers: { "Retry-After": "0" } }),
    );

    fetch.mock.mockImplementationOnce(async () => Response.json({}), 1);
    assert.equal((await request(targetUrl, signal(), {})).status, 200);
    assert.equal(fetch.mock.callCount(), 2);

    fetch.mock.mockImplementation(async () =>
        Response.json({}, { status: 429, headers: { "Retry-After": "10" } }),
    );
    await assert.rejects(
        request(targetUrl, signal(), {}),
        (error: unknown) => error instanceof DataError && error.code === "http",
    );
    assert.equal(fetch.mock.callCount(), 3);

    fetch.mock.mockImplementation(async () =>
        Response.json({}, { status: 503, headers: { "Retry-After": "2" } }),
    );
    const controller = new AbortController();
    const pending = request(targetUrl, controller.signal, {});
    const rejected = assert.rejects(pending, { name: "AbortError" });
    await setImmediate();
    controller.abort();
    await rejected;
    assert.equal(fetch.mock.callCount(), 4);
});

test("decodes only complete table records and validates geographic output", () => {
    const table = parseTable(
        new TextEncoder().encode(
            'date,value,notes\r\n2024-02-29,2,"quoted,\r\nvalue"\r\n2024-02-30,3,bad date\r\n2024-03',
        ),
        false,
        ",",
        10,
    );

    assert.deepEqual(table, {
        columns: ["date", "value", "notes"],
        rows: [
            ["2024-02-29", "2", "quoted,\r\nvalue"],
            ["2024-02-30", "3", "bad date"],
        ],
        truncated: true,
    });
    assert.deepEqual(
        tableSeries(table, { x: "date", y: "value", xType: "date" }),
        {
            points: [{ x: Date.UTC(2024, 1, 29), y: 2 }],
            omittedRows: 1,
            truncated: true,
        },
    );
    assert.throws(
        () => parseTable(Uint8Array.of(0xff, 10), false, ",", 10),
        /UTF-8/,
    );
    assert.throws(
        () => parseTable(new TextEncoder().encode("x,x\n1,2\n"), true, ",", 10),
        /distinct column names/,
    );
    const feature = {
        type: "Feature",
        geometry: {
            type: "LineString",
            coordinates: [
                [-80, 40],
                [-79, 39],
            ],
        },
        properties: { value: 2 },
    };

    assert.deepEqual(parseFeatures(feature).bounds, [-80, 39, -79, 40]);
    assert.throws(
        () =>
            parseFeatures({
                ...feature,
                geometry: { type: "Point", coordinates: [0, 91] },
            }),
        /WGS 84/,
    );
    assert.throws(() => parseFeatures({ ...feature, crs: {} }), /WGS 84/);
});

test("keeps a bounded preview and transferred ranges independently retrievable through the cache", async (t) => {
    const csvUrl = "https://archive.example.test/series.csv";
    const csv = new TextEncoder().encode("x,y\n1,2\n3,4\nend,incomplete");
    const service = { ...dataset.resources[2], formats: ["geojson"] };
    const file = { ...dataset.resources[1], url: csvUrl, formats: ["csv"] };
    const fixture = {
        ...catalog,
        entries: [{ ...dataset, resources: [file, service] }],
    };

    const visits: string[] = [];
    t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init: RequestInit) => {
            if (url === catalogUrl) return Response.json(fixture);
            const range = new Headers(init.headers).get("range");
            visits.push(`${url} ${init.method ?? "GET"} ${range ?? ""}`);
            if (url === itemsUrl)
                return Response.json({
                    type: "Feature",
                    geometry: { type: "Point", coordinates: [-75, 41] },
                    properties: null,
                });
            assert.equal(url, csvUrl);
            if (init.method === "HEAD")
                return new Response(null, {
                    headers: { "Content-Length": String(csv.length) },
                });
            const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
            assert(match);
            const first = Number(match[1]);
            const last = Number(match[2]);
            assert(last < csv.length - 1);

            return new Response(csv.slice(first, last + 1), {
                status: 206,
                headers: {
                    "Content-Range": `bytes ${first}-${last}/${csv.length}`,
                },
            });
        },
    );
    const session = new DataSession(new URL(catalogUrl).origin, false);
    await session.execute({ kind: "load", url: catalogUrl }, signal());
    const tableSelection = { datasetId: dataset.id, resourceIndex: 0 };
    const jsonSelection = {
        datasetId: dataset.id,
        resourceIndex: 1,
        probeIndex: 0,
    };

    const table = () =>
        session.execute(
            {
                kind: "access",
                selection: tableSelection,
                request: { kind: "table" },
                cache: "default",
            },
            signal(),
        );

    const first = (await table()) as AccessResult;
    assert.deepEqual(first.data, {
        kind: "table",
        value: {
            columns: ["x", "y"],
            rows: [
                ["1", "2"],
                ["3", "4"],
            ],
            truncated: true,
        },
    });
    assert.equal(((await table()) as AccessResult).cached, true);
    const range = () =>
        session.execute(
            {
                kind: "access",
                selection: tableSelection,
                request: { kind: "range", first: 0, last: 2 },
                cache: "default",
            },
            signal(),
        );

    const fetched = (await range()) as AccessResult;
    assert(fetched.data.kind === "range");
    structuredClone(fetched.data.bytes, {
        transfer: [fetched.data.bytes.buffer],
    });
    const reused = (await range()) as AccessResult;
    assert(reused.data.kind === "range" && reused.cached);
    assert.equal(new TextDecoder().decode(reused.data.bytes), "x,y");
    const features = (await session.execute(
        {
            kind: "access",
            selection: jsonSelection,
            request: { kind: "features" },
            cache: "default",
        },
        signal(),
    )) as AccessResult;

    assert(features.data.kind === "features");
    assert.deepEqual(features.data.value.bounds, [-75, 41, -75, 41]);
    assert.equal(features.provenance.scope, "declared-route");
    await session.execute({ kind: "clearResourceCache" }, signal());
    assert.equal(((await table()) as AccessResult).cached, false);
    assert.deepEqual(visits, [
        `${csvUrl} HEAD `,
        `${csvUrl} GET bytes=0-${csv.length - 2}`,
        `${csvUrl} GET bytes=0-2`,
        `${itemsUrl} GET `,
        `${csvUrl} HEAD `,
        `${csvUrl} GET bytes=0-${csv.length - 2}`,
    ]);
});

test("decodes inline CoverageJSON in declared axis order without following links", () => {
    const domain = {
        type: "Domain",
        domainType: "Grid",
        axes: { x: { start: -80, stop: -79, num: 2 }, y: { values: [45, 44] } },
        referencing: [
            {
                coordinates: ["x", "y"],
                system: {
                    type: "GeographicCRS",
                    id: "http://www.opengis.net/def/crs/OGC/1.3/CRS84",
                },
            },
        ],
    };

    const range = {
        type: "NdArray",
        dataType: "float",
        axisNames: ["y", "x"],
        shape: [2, 2],
        values: [0, null, 10, 20],
    };

    const data = {
        type: "Coverage",
        domain,
        parameters: { temperature: {} },
        ranges: { temperature: range },
    };

    const parsed = parseCoverage(data);
    assert.equal(coverageValue(parsed, "temperature", { x: 1, y: 0 }), null);
    assert.equal(coverageValue(parsed, "temperature", { x: 0, y: 1 }), 10);
    assert.throws(
        () => coverageValue(parsed, "temperature", { x: 2, y: 0 }),
        /outside its axis/,
    );
    assert.throws(
        () => parseCoverage({ ...data, domain: "https://example.test/domain" }),
        /inline CoverageJSON domain/,
    );
    assert.throws(
        () =>
            parseCoverage({
                ...data,
                ranges: { temperature: { ...range, type: "TiledNdArray" } },
            }),
        /range temperature type/,
    );
    assert.throws(
        () =>
            parseCoverage({
                ...data,
                ranges: { temperature: { ...range, shape: [3, 3] } },
            }),
        /range temperature shape/,
    );
    assert.throws(
        () =>
            parseCoverage({
                ...data,
                domain: {
                    ...domain,
                    axes: {
                        ...domain.axes,
                        x: { start: 0, stop: 1, num: 1_000_000 },
                    },
                },
            }),
        /axis x bounds/,
    );
    assert.throws(
        () =>
            parseCoverage({
                ...data,
                domain: {
                    ...domain,
                    referencing: [
                        { coordinates: ["x"], system: { type: "MadeUp" } },
                    ],
                },
            }),
        /reference system type/,
    );
    assert.throws(
        () =>
            parseCoverage({
                ...data,
                domain: {
                    ...domain,
                    referencing: [
                        { ...domain.referencing[0], coordinates: ["x"] },
                    ],
                },
            }),
        /shared x\/y reference/,
    );

    const sampled = {
        ...data,
        domain: {
            ...domain,
            axes: { ...domain.axes, t: { values: ["2006"] } },
        },
        ranges: {
            temperature: {
                ...range,
                axisNames: ["y", "x", "t"],
                shape: [2, 2, 1],
            },
        },
    };

    const withLabel = parseCoverage(sampled, "2006");
    assert.equal(withLabel.sampleTimeLabel, "2006");
    assert.deepEqual(withLabel.referencing, domain.referencing);
    assert.equal(
        coverageValue(withLabel, "temperature", { y: 1, x: 1, t: 0 }),
        20,
    );
    assert.throws(() => parseCoverage(sampled), /missing reference for t/);
    assert.throws(
        () => parseCoverage(sampled, "2007"),
        /missing reference for t/,
    );
    assert.throws(
        () =>
            parseCoverage(
                {
                    ...sampled,
                    domain: {
                        ...sampled.domain,
                        axes: {
                            ...domain.axes,
                            t: { values: ["2006", "2007"] },
                        },
                    },
                },
                "2006",
            ),
        /missing reference for t/,
    );
    const temporal = {
        ...sampled,
        domain: {
            ...sampled.domain,
            referencing: [
                ...domain.referencing,
                {
                    coordinates: ["t"],
                    system: { type: "TemporalRS", calendar: "Gregorian" },
                },
            ],
        },
    };

    assert.equal(parseCoverage(temporal).sampleTimeLabel, undefined);
});

test("only derives bounded selections from compatible declared GeoMet routes", () => {
    const collectionID = "climate-normals";
    const resource = {
        ...dataset.resources[2],
        metadata: { protocol: "OGC API Features", collectionID },
    };

    const url = `https://api.weather.gc.ca/collections/${collectionID}/items?f=json&limit=1&lang=en`;
    const bounds = [-80, 43, -78, 45] as const;
    assert.throws(
        () => geoMetSelection(resource, url, "features", undefined, 10),
        /bounding box/,
    );
    assert.throws(
        () => geoMetSelection(resource, url, "features", bounds, 101),
        /up to 100/,
    );
    assert.throws(
        () =>
            geoMetSelection(
                resource,
                url.replace("api.weather.gc.ca", "example.test"),
                "features",
                bounds,
                10,
            ),
        /GeoMet collection/,
    );
    assert.equal(geoMetSelection(resource, url, "features").featureLimit, 1);
    const selected = new URL(
        geoMetSelection(resource, url, "features", bounds, 10).url,
    );

    assert.equal(selected.searchParams.get("bbox"), bounds.join(","));
    assert.equal(selected.searchParams.get("limit"), "10");
    assert.equal(selected.searchParams.get("lang"), "en");
    assert.throws(
        () =>
            geoMetSelection(
                resource,
                url + "&bbox-crs=EPSG:3857",
                "features",
                bounds,
            ),
        /bbox CRS/,
    );
    assert.throws(
        () =>
            geoMetSelection(
                resource,
                url + "&bbox=-79,43,-78,44",
                "features",
                bounds,
            ),
        /contained within/,
    );
    const coverageId = "climate:sample";
    const coverageResource = {
        ...dataset.resources[2],
        metadata: { protocol: "OGC API Coverages", collectionID: coverageId },
    };

    const coverageUrl = `https://api.weather.gc.ca/collections/${coverageId}/coverage?f=json&bbox=-81,42,-77,46&properties=pr&datetime=2006`;
    const coverageSelection = geoMetSelection(
        coverageResource,
        coverageUrl,
        "coverage",
        bounds,
    );

    const coverage = new URL(coverageSelection.url);
    assert.equal(coverageSelection.fixedTimeLabel, "2006");
    assert.equal(coverage.searchParams.get("properties"), "pr");
    assert.equal(coverage.searchParams.get("datetime"), "2006");
    assert.equal(
        geoMetSelection(
            coverageResource,
            coverageUrl + "&datetime=2006",
            "coverage",
        ).fixedTimeLabel,
        undefined,
    );
    assert.equal(
        geoMetSelection(
            coverageResource,
            coverageUrl.replace("datetime=2006", "datetime=2006/2007"),
            "coverage",
        ).fixedTimeLabel,
        undefined,
    );
    assert.equal(
        geoMetSelection(
            coverageResource,
            coverageUrl.replace("datetime=2006", "datetime=2006-13"),
            "coverage",
        ).fixedTimeLabel,
        undefined,
    );
    assert.equal(
        geoMetSelection(
            coverageResource,
            coverageUrl.replace("api.weather.gc.ca", "example.test"),
            "coverage",
        ).fixedTimeLabel,
        undefined,
    );
    assert.throws(
        () =>
            geoMetSelection(
                coverageResource,
                coverageUrl,
                "coverage",
                [-82, 42, -78, 45],
            ),
        /contained within/,
    );
});

test("rejects features that exceed the declared default sample limit", async (t) => {
    const collectionID = "climate-normals";
    const resource = {
        ...dataset.resources[2],
        metadata: { protocol: "OGC API Features", collectionID },
        probes: [
            {
                kind: "json",
                url: `https://api.weather.gc.ca/collections/${collectionID}/items?f=json&limit=1`,
            },
        ],
    };

    const feature = {
        type: "Feature",
        geometry: { type: "Point", coordinates: [-75, 40] },
        properties: {},
    };

    t.mock.method(globalThis, "fetch", async (url: string) =>
        url === catalogUrl
            ? Response.json({
                  ...catalog,
                  entries: [{ ...dataset, resources: [resource] }],
              })
            : Response.json({
                  type: "FeatureCollection",
                  features: [feature, feature],
              }),
    );
    const session = new DataSession(new URL(catalogUrl).origin, false);
    await session.execute({ kind: "load", url: catalogUrl }, signal());
    await assert.rejects(
        session.execute(
            {
                kind: "access",
                selection: {
                    datasetId: dataset.id,
                    resourceIndex: 0,
                    probeIndex: 0,
                },
                request: { kind: "features" },
                cache: "default",
            },
            signal(),
        ),
        /exceeded the requested result limit/,
    );
});

test("offline fallback uses validated catalog metadata without masking HTTP errors", async (t) => {
    const storage = Object.getOwnPropertyDescriptor(globalThis, "caches");
    const match = t.mock.fn(async () => Response.json(catalog));
    Object.defineProperty(globalThis, "caches", {
        configurable: true,
        value: { match },
    });
    t.after(() => {
        if (storage) Object.defineProperty(globalThis, "caches", storage);
        else Reflect.deleteProperty(globalThis, "caches");
    });
    const fetch = t.mock.method(globalThis, "fetch", async () => {
        throw new TypeError("offline");
    });

    const open = () =>
        new DataSession(new URL(catalogUrl).origin, true).execute(
            { kind: "load", url: catalogUrl },
            signal(),
        );

    assert.deepEqual(await open(), {
        sourceSha256,
        datasets: 1,
        models: 1,
        resources: 3,
    });
    assert.equal(match.mock.callCount(), 1);
    fetch.mock.mockImplementation(
        async () => new Response(null, { status: 404 }),
    );
    await assert.rejects(open(), { code: "http" });
    assert.equal(match.mock.callCount(), 1);
});

test("selected reads honor freshness, LRU, reload and cache bypass", async (t) => {
    let clock = 0;
    t.mock.method(Date, "now", () => clock);
    const fetch = t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init: RequestInit) => {
            if (url === catalogUrl) return Response.json(catalog);
            assert.equal(url, targetUrl);
            const range = new Headers(init.headers).get("range");
            const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
            assert(match && match[1] === match[2]);
            const offset = Number(match[1]);

            return new Response(Uint8Array.of(offset), {
                status: 206,
                headers: { "Content-Range": `bytes ${offset}-${offset}/512` },
            });
        },
    );

    const session = new DataSession(new URL(catalogUrl).origin, false);
    await session.execute({ kind: "load", url: catalogUrl }, signal());

    async function read(
        offset: number,
        cache: "default" | "reload" | "none" = "default",
    ) {
        const result = (await session.execute(
            {
                kind: "access",
                selection: { datasetId: dataset.id, resourceIndex: 1 },
                request: { kind: "range", first: offset, last: offset },
                cache,
            },
            signal(),
        )) as AccessResult;

        return result.cached;
    }

    assert.equal(await read(0), false);
    assert.equal(await read(0), true);
    clock = 301_000;
    assert.equal(await read(0), false);
    assert.equal(await read(0, "reload"), false);
    assert.equal(await read(0), true);
    assert.equal(await read(1, "none"), false);
    assert.equal(await read(1), false);
    for (let offset = 2; offset < 128; offset++) await read(offset);
    assert.equal(await read(0), true);
    await read(128);
    assert.equal(await read(0), true);
    assert.equal(await read(1), false);
    assert.equal(fetch.mock.callCount(), 134);
});

test("decodes a selected Zarr grid and caches the numeric result independently of transferred arrays", async (t) => {
    await initFieldglass({
        module_or_path: await readFile(
            new URL(
                import.meta
                    .resolve("@fieldglass/wasm/full/fieldglass_wasm_bg.wasm"),
            ),
        ),
    });
    const root = "https://archive.example.test/wind.zarr/";
    const resource = {
        kind: "service",
        url: root,
        provider: "Fixture archive",
        formats: ["zarr"],
        references: [],
        probes: [{ kind: "file", url: root + ".zmetadata" }],
    };

    const visits: string[] = [];
    const fetch = t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init: RequestInit) => {
            if (url === catalogUrl)
                return Response.json({
                    ...catalog,
                    entries: [{ ...dataset, resources: [resource] }],
                });
            assert.equal(init.redirect, "error");
            assert(url.startsWith(root));
            const key = url.slice(root.length);
            visits.push(key);
            const bytes = zarrFixture.get(key);

            return bytes
                ? new Response(bytes, {
                      headers: { "Content-Type": "binary/octet-stream" },
                  })
                : new Response(null, { status: 404 });
        },
    );

    const session = new DataSession(new URL(catalogUrl).origin, false);
    await session.execute({ kind: "load", url: catalogUrl }, signal());
    const target = { datasetId: dataset.id, resourceIndex: 0, probeIndex: 0 };
    const describe = (await session.execute(
        {
            kind: "access",
            selection: target,
            request: { kind: "grid-metadata" },
            cache: "default",
        },
        signal(),
    )) as AccessResult;

    assert(describe.data.kind === "grid-metadata");
    assert.deepEqual(
        describe.data.value.variables.map((variable) => variable.name),
        ["wind"],
    );
    assert.deepEqual(visits, [".zmetadata"]);
    const operation = {
        kind: "access",
        selection: target,
        request: {
            kind: "grid",
            variable: "wind",
            bounds: [-40, 45, -39, 46],
            indices: { time: 1 },
        },
        cache: "default",
    } as const;

    const decoded = (await session.execute(
        operation,
        signal(),
    )) as AccessResult;

    assert(decoded.data.kind === "grid");
    const grid = decoded.data.value;
    assert.deepEqual([grid.rows, grid.columns, grid.units], [2, 2, "m s-1"]);
    assert.deepEqual(grid.bounds, [-40, 45, -39, 46]);
    assert.deepEqual([...grid.mask], [1, 1, 0, 1]);
    assert.deepEqual(
        [...grid.values].filter((_, index) => grid.mask[index]),
        [10, 12, 14],
    );
    assert.equal(decoded.provenance.declaredUrl, root + ".zmetadata");
    assert.deepEqual(visits, [
        ".zmetadata",
        ".zmetadata",
        "time/0",
        "latitude/0",
        "longitude/0",
        "wind/1.0.0",
    ]);
    structuredClone(grid, { transfer: [grid.values.buffer, grid.mask.buffer] });
    const reused = (await session.execute(operation, signal())) as AccessResult;
    assert(reused.cached && reused.data.kind === "grid");
    assert.deepEqual([...reused.data.value.mask], [1, 1, 0, 1]);
    assert.equal(fetch.mock.callCount(), 7);

    const absent = (await session.execute(
        {
            ...operation,
            request: { ...operation.request, indices: { time: 0 } },
        },
        signal(),
    )) as AccessResult;

    assert(absent.data.kind === "grid");
    assert.deepEqual([...absent.data.value.mask], [0, 0, 0, 0]);
    await assert.rejects(
        session.execute(
            {
                ...operation,
                request: { ...operation.request, indices: { time: 2 } },
            },
            signal(),
        ),
        { code: "invalid-selection" },
    );

    const invalid = new Map(zarrFixture);
    const metadata = new TextDecoder().decode(zarrFixture.get(".zmetadata"));
    type ZarrFixtureMetadata = {
        metadata: Record<
            "wind/.zarray" | "wind/.zattrs",
            Record<string, unknown>
        >;
    };
    const compressed = JSON.parse(metadata) as ZarrFixtureMetadata;
    compressed.metadata["wind/.zarray"].compressor = {
        id: "blosc",
        cname: "lz4",
        shuffle: 1,
    };
    invalid.set(
        ".zmetadata",
        new TextEncoder().encode(JSON.stringify(compressed)),
    );
    const header = Uint8Array.of(
        2,
        1,
        33,
        2,
        255,
        255,
        255,
        255,
        8,
        0,
        0,
        0,
        16,
        0,
        0,
        0,
    );

    invalid.set("wind/1.0.0", header);
    fetch.mock.mockImplementation(
        async (url: string) =>
            new Response(invalid.get(url.slice(root.length))),
    );
    await assert.rejects(
        session.execute({ ...operation, cache: "reload" }, signal()),
        /Blosc\/LZ4 chunk header/,
    );

    const wide = JSON.parse(metadata) as ZarrFixtureMetadata;
    wide.metadata["wind/.zarray"].dtype = "<u8";
    wide.metadata["wind/.zarray"].fill_value = 0;
    wide.metadata["wind/.zattrs"] = {
        _ARRAY_DIMENSIONS: ["time", "latitude", "longitude"],
        units: "m s-1",
    };
    fetch.mock.mockImplementation(async (url: string) => {
        assert.equal(url, root + ".zmetadata");

        return Response.json(wide);
    });
    const exact = (await session.execute(
        {
            kind: "access",
            selection: target,
            request: { kind: "grid-metadata" },
            cache: "reload",
        },
        signal(),
    )) as AccessResult;

    assert.deepEqual(exact.data, {
        kind: "grid-metadata",
        value: { variables: [] },
    });
    await assert.rejects(
        session.execute({ ...operation, cache: "reload" }, signal()),
        { code: "invalid-selection" },
    );
});

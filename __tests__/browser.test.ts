import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
    mkdtemp,
    mkdtempDisposable,
    readFile,
    readdir,
} from "node:fs/promises";
import {
    createServer as httpServer,
    type IncomingMessage,
    type ServerResponse,
} from "node:http";
import { createServer as httpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import type { CatalogEntry } from "../src/data/catalog/index.ts";
import { captureBrowserCoverage } from "./browser-coverage.ts";
import { zarrFixture } from "./zarr-fixture.ts";
import { zippedPoint } from "./shapefile-fixture.ts";

type CoverageWindow = typeof window & { fixtureCoverage(): Promise<void> };

function replyToSeries(
    request: IncomingMessage,
    response: ServerResponse,
    csv: Buffer,
    prefix: string,
): void {
    if (request.method === "HEAD") {
        response
            .writeHead(200, {
                "Content-Length": csv.length,
                "Access-Control-Allow-Origin": "*",
            })
            .end();
    } else if (request.headers.range === prefix) {
        response
            .writeHead(206, {
                "Content-Type": "text/csv",
                "Content-Range": `bytes 0-${csv.length - 2}/${csv.length}`,
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Expose-Headers": "Content-Range",
            })
            .end(csv.subarray(0, -1));
    } else response.writeHead(404).end();
}

function replyToCollection(
    request: IncomingMessage,
    response: ServerResponse,
): void {
    if (request.url === "/items?limit=1") {
        response.writeHead(200, {
            "Content-Type": "application/geo+json",
            "Access-Control-Allow-Origin": "*",
        });
        response.end(
            JSON.stringify({
                type: "Feature",
                geometry: { type: "Point", coordinates: [-75, 40] },
                properties: { value: 2 },
            }),
        );
    } else if (request.url?.startsWith("/wind.zarr/")) {
        const bytes = zarrFixture.get(request.url.slice("/wind.zarr/".length));
        response
            .writeHead(bytes ? 200 : 404, {
                "Content-Type": "binary/octet-stream",
                "Access-Control-Allow-Origin": "*",
            })
            .end(bytes);
    } else response.writeHead(404).end();
}

function launchBrowser() {
    const executablePath = process.env.PLAYWRIGHT_CHROME_PATH;

    return chromium.launch({
        ...(executablePath === undefined ? {} : { executablePath }),
        args: ["--renderer-process-limit=2"],
    });
}

async function buildApplication(
    fixtureRoot: string,
    directory?: string,
): Promise<string> {
    // c8 needs the bundle and its source maps after this test exits.
    const root = directory
        ? await mkdtemp(join(directory, "browser-"))
        : join(fixtureRoot, "app");

    execFileSync(process.execPath, [
        "node_modules/vite/bin/vite.js",
        "build",
        "--outDir",
        root,
        "--logLevel",
        "error",
        ...(directory
            ? [
                  "--sourcemap",
                  "inline",
                  "--minify",
                  "false",
                  "--configLoader",
                  "native",
              ]
            : []),
    ]);

    return root;
}

test(
    "selects datasources in the built loader and preserves worker reads and offline metadata under /wiggle/",
    { timeout: 30_000 },
    async (t) => {
        await using fixture = await mkdtempDisposable(
            join(tmpdir(), "wiggle-browser-"),
        );
        const directory = process.env.NODE_V8_COVERAGE;
        const root = await buildApplication(fixture.path, directory);

        const cert = join(fixture.path, "fixture.crt");
        const key = join(fixture.path, "fixture.key");
        execFileSync(
            "openssl",
            [
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-keyout",
                key,
                "-out",
                cert,
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=localhost",
            ],
            { stdio: "ignore" },
        );
        const requests: string[] = [];
        const stalled = Promise.withResolvers<void>();
        const csv = Buffer.from(
            "date,value\n2024-01-02,1.5\n2024-01-03,2.5\nincomplete,3",
        );

        const prefix = `bytes=0-${csv.length - 2}`;
        const provider = httpsServer(
            { cert: await readFile(cert), key: await readFile(key) },
            (request, response) => {
                requests.push(`${request.url} ${request.headers.range}`);

                if (request.url === "/geometry.zip") {
                    response
                        .writeHead(200, { "Access-Control-Allow-Origin": "*" })
                        .end(zippedPoint());

                    return;
                }

                if (request.url === "/selected") {
                    if (request.headers.range === "bytes=5-7")
                        stalled.resolve();
                    else if (request.headers.range === "bytes=2-4") {
                        response
                            .writeHead(206, {
                                "Content-Range": "bytes 2-4/10",
                                "Access-Control-Allow-Origin": "*",
                                "Access-Control-Expose-Headers":
                                    "Content-Range",
                            })
                            .end(Uint8Array.of(2, 3, 4));
                    } else response.writeHead(404).end();

                    return;
                }

                if (request.url === "/series.csv")
                    replyToSeries(request, response, csv, prefix);
                else replyToCollection(request, response);
            },
        );

        provider.listen(0, "127.0.0.1");
        await once(provider, "listening");
        t.after(() => {
            provider.close();
            provider.closeAllConnections();
        });
        const providerOrigin = `https://127.0.0.1:${(provider.address() as AddressInfo).port}`;
        const sourceSha256 = "1".repeat(64);
        const selected = `${providerOrigin}/selected`;
        const canonical = `${providerOrigin}/canonical`;
        const file = {
            kind: "file",
            formats: ["binary"],
            provider: "Local fixture",
            references: [],
            verificationGroup: "fixture",
        };

        const fixtures = Buffer.from(
            JSON.stringify({
                version: 2,
                sourceSha256,
                entries: [
                    {
                        kind: "dataset",
                        id: "fixture",
                        name: "Fixture",
                        description: "<strong>Catalog description</strong>",
                        categories: [
                            ["fixture"],
                            ["date", "coverage", "2020 to 2022"],
                            ["institution", "Fixture institution"],
                        ],
                        resources: [
                            {
                                ...file,
                                url: canonical,
                                canonicalProbe: {
                                    kind: "file",
                                    url: canonical,
                                },
                            },
                            {
                                ...file,
                                url: selected,
                                metadata: { collection: "original route" },
                            },
                            {
                                ...file,
                                url: `${providerOrigin}/series.csv`,
                                verificationGroup: undefined,
                                formats: ["csv"],
                            },
                            {
                                ...file,
                                kind: "service",
                                url: `${providerOrigin}/collection`,
                                verificationGroup: undefined,
                                formats: ["geojson"],
                                probes: [
                                    {
                                        kind: "json",
                                        url: `${providerOrigin}/items?limit=1`,
                                    },
                                ],
                            },
                            {
                                ...file,
                                kind: "service",
                                url: `${providerOrigin}/wind.zarr`,
                                verificationGroup: undefined,
                                formats: ["zarr"],
                                probes: [
                                    {
                                        kind: "file",
                                        url: `${providerOrigin}/wind.zarr/.zmetadata`,
                                    },
                                ],
                            },
                            {
                                ...file,
                                url: `${providerOrigin}/geometry.zip`,
                                verificationGroup: undefined,
                                formats: ["shapefile", "zip"],
                            },
                        ],
                    },
                    {
                        kind: "dataset",
                        id: "alternate",
                        name: "Other fixture",
                        categories: [["fixture"]],
                        resources: [
                            {
                                ...file,
                                url: `${providerOrigin}/other`,
                                provider: "Second repository",
                                verificationGroup: undefined,
                            },
                        ],
                    },
                    {
                        kind: "model",
                        id: "fixture-model",
                        name: "Fixture model",
                        categories: [["fixture"]],
                        inputs: [{ id: "series" }],
                        outputs: [],
                        parameters: [],
                        profiles: [
                            {
                                id: "test",
                                bindings: { series: { dataset: "fixture" } },
                            },
                        ],
                    },
                ],
            }),
        );

        let catalog = process.env.WIGGLE_TEST_CATALOG
            ? await readFile(process.env.WIGGLE_TEST_CATALOG)
            : fixtures;

        const expected = JSON.parse(catalog.toString("utf8")) as {
            sourceSha256: string;
            entries: CatalogEntry[];
        };

        const files = new Set(
            (await readdir(root, { recursive: true })).filter((path) =>
                /\.(?:js|html|wasm)$/u.test(path),
            ),
        );

        const app = httpServer((request, response) => {
            const path =
                request.url?.replace(/^\/wiggle\//u, "") || "index.html";

            if (path === "catalog.json") {
                response
                    .writeHead(200, {
                        "Content-Type": "application/json",
                        "Content-Length": catalog.byteLength,
                    })
                    .end(catalog);
            } else if (files.has(path) || path === "nested/consumer.html") {
                const file =
                    path === "nested/consumer.html" ? "index.html" : path;

                void readFile(join(root, file)).then(
                    (bytes) =>
                        response
                            .writeHead(200, {
                                "Content-Type": path.endsWith(".js")
                                    ? "text/javascript"
                                    : path.endsWith(".wasm")
                                      ? "application/wasm"
                                      : "text/html",
                            })
                            .end(bytes),
                    () => response.writeHead(500).end(),
                );
            } else response.writeHead(404).end();
        });

        app.listen(0, "127.0.0.1");
        await once(app, "listening");
        t.after(() => {
            app.close();
            app.closeAllConnections();
        });
        const appOrigin = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
        const browser = await launchBrowser();
        t.after(() => browser.close());
        const context = await browser.newContext({ ignoreHTTPSErrors: true });
        const page = await context.newPage();
        const coverage = await captureBrowserCoverage(page, {
            directory,
            root,
            origin: appOrigin,
        });

        await page.exposeFunction("fixtureCoverage", coverage.workers);
        const origins = new Set<string>();
        const decoderRequests: string[] = [];
        context.on("request", (request) => {
            const url = new URL(request.url());
            origins.add(url.origin);
            if (url.pathname.endsWith(".wasm"))
                decoderRequests.push(url.pathname);
        });
        await page.exposeFunction("fixtureReadStarted", () => stalled.promise);
        const first = expected.entries.find(
            (entry) => entry.kind === "dataset",
        );

        assert(first);
        const [firstResource] = first.resources;
        assert(firstResource);
        await page.goto(`${appOrigin}/wiggle/nested/consumer.html`);
        const sdkMetadata = await page.evaluate(async (id) => {
            const { openDataCatalog } = (await import(
                new URL("../data.js", document.baseURI).href
            )) as typeof import("../src/data/sdk.ts");

            const catalog = await openDataCatalog();

            try {
                const dataset = await catalog.get(id);
                if (dataset?.kind !== "dataset")
                    throw new Error("SDK did not resolve the dataset.");
                const page = await catalog.search({ text: id });
                await (window as CoverageWindow).fixtureCoverage();

                return {
                    sourceSha256: catalog.summary.sourceSha256,
                    found: page.entries.some((entry) => entry.id === id),
                    resources: dataset.resources.length,
                    url: dataset.resources[0]?.info.url,
                };
            } finally {
                catalog.close();
            }
        }, first.id);

        assert.deepEqual(sdkMetadata, {
            sourceSha256: expected.sourceSha256,
            found: true,
            resources: first.resources.length,
            url: firstResource.url,
        });
        const loadStarted = performance.now();
        await coverage.beforeNavigation();
        await page.goto(`${appOrigin}/wiggle/datasources.html`);
        await page.waitForFunction(
            () =>
                document.querySelector("#status")?.textContent ===
                "Verified catalog loaded.",
        );
        assert.equal(
            await page.locator("#source-sha256").textContent(),
            expected.sourceSha256,
        );
        assert.equal(
            await page.locator("#datasets").textContent(),
            new Intl.NumberFormat().format(
                expected.entries.filter((item) => item.kind === "dataset")
                    .length,
            ),
        );
        t.diagnostic(
            `Loaded ${catalog.byteLength} bytes of catalog metadata in ${Math.round(performance.now() - loadStarted)} ms.`,
        );
        await page.waitForFunction(
            () => navigator.serviceWorker.controller !== null,
        );

        const query = page.getByRole("searchbox");
        const submit = page.getByRole("button", {
            name: "Search",
            exact: true,
        });

        const datasource = page.getByLabel("Datasource", { exact: true });
        const details = page.locator("#datasource-details");
        const resourceFields = page.locator("#resource-fields");

        if (
            expected.entries.filter((entry) => entry.kind === "dataset")
                .length > 50
        ) {
            await page
                .getByRole("button", { name: "Next", exact: true })
                .click();
            await page.waitForFunction(() =>
                document
                    .querySelector("#datasource-results")
                    ?.textContent?.startsWith("Showing 51–"),
            );
            assert((await datasource.locator("option").count()) <= 51);
            await page
                .getByRole("button", { name: "Previous", exact: true })
                .click();
            await page.waitForFunction(() =>
                document
                    .querySelector("#datasource-results")
                    ?.textContent?.startsWith("Showing 1–"),
            );
        }

        await query.fill(first.id);
        await query.press("Enter");
        await datasource.selectOption(first.id);
        await details.waitFor({ state: "visible" });
        assert.equal(
            await details.getByRole("heading").textContent(),
            first.name,
        );
        assert(
            (await resourceFields.textContent())?.includes(firstResource.url),
        );
        assert.deepEqual([...origins], [appOrigin]);

        catalog = fixtures;
        await coverage.beforeNavigation();
        await page.reload();
        await datasource.selectOption("fixture");
        await details.waitFor({ state: "visible" });
        assert(
            (await details.textContent())?.includes(
                "<strong>Catalog description</strong>",
            ),
        );
        assert.equal(await details.locator("strong").count(), 0);
        await page.getByLabel("Resource", { exact: true }).selectOption("1");
        const resourceInformation = (await resourceFields.textContent()) ?? "";
        assert(
            resourceInformation.includes(selected) &&
                resourceInformation.includes("original route"),
        );
        assert(!resourceInformation.includes(canonical));
        await datasource.selectOption("alternate");
        await details
            .getByRole("heading", { name: "Other fixture", exact: true })
            .waitFor();
        assert(
            (await resourceFields.textContent())?.includes("Second repository"),
        );
        await page
            .getByLabel("Subject", { exact: true })
            .selectOption("fixture");
        await page
            .getByLabel("Institution", { exact: true })
            .selectOption("Fixture institution");
        await page.getByLabel("Year", { exact: true }).selectOption("2021");
        await query.fill("fix");
        await submit.click();
        await datasource
            .locator('option[value="fixture"]')
            .waitFor({ state: "attached" });
        assert.equal(
            await datasource.locator('option[value="alternate"]').count(),
            0,
        );
        await query.fill("no matching source here");
        await submit.click();
        await page
            .getByText("No matching datasources.", { exact: true })
            .waitFor();
        assert.equal(await details.isHidden(), true);
        assert.deepEqual(requests, []);
        assert.deepEqual(decoderRequests, []);

        const read = await page.evaluate(async () => {
            const { createDataLayer } = (await import(
                new URL("data.js", document.baseURI).href
            )) as typeof import("../src/data/client.ts");

            const data = createDataLayer(
                new URL("catalog.json", document.baseURI),
            );

            try {
                const summary = await data.load();
                const selection = {
                    kind: "range",
                    datasetId: "fixture",
                    resourceIndex: 1,
                    first: 2,
                    last: 4,
                } as const;

                const result = await data.read(selection);
                if (result.kind !== "range")
                    throw new Error("Expected a range reply.");
                const controller = new AbortController();
                const pending = data.read(
                    { ...selection, first: 5, last: 7 },
                    controller.signal,
                );

                const aborted = pending.then(
                    () => false,
                    (error: unknown) =>
                        error instanceof DOMException &&
                        error.name === "AbortError",
                );

                await (
                    globalThis as typeof globalThis & {
                        fixtureReadStarted(): Promise<void>;
                    }
                ).fixtureReadStarted();
                controller.abort();
                const cancelled = await aborted;
                await (window as CoverageWindow).fixtureCoverage();

                return {
                    summary,
                    url: result.url,
                    bytes: [...result.bytes],
                    aborted: cancelled,
                };
            } finally {
                data.close();
            }
        });

        assert.deepEqual(read, {
            summary: { sourceSha256, datasets: 2, models: 1, resources: 7 },
            url: selected,
            bytes: [2, 3, 4],
            aborted: true,
        });
        assert.deepEqual(requests, [
            "/selected bytes=2-4",
            "/selected bytes=5-7",
        ]);

        const product = await page.evaluate(async () => {
            const { openDataCatalog, tableSeries } = (await import(
                new URL("data.js", document.baseURI).href
            )) as typeof import("../src/data/sdk.ts");

            const catalog = await openDataCatalog();

            try {
                const first = await catalog.search({ pageSize: 1 });
                const second = await first.next?.();
                const filtered = await catalog.search({
                    text: "fix",
                    institution: "Fixture institution",
                    year: 2021,
                    format: "geojson",
                    representation: "features",
                });

                const model = await catalog.get("fixture-model");
                const dataset = await (model?.kind === "model"
                    ? model.resolve("test", "series")
                    : undefined);

                if (!dataset)
                    throw new Error(
                        "Model binding did not resolve to a dataset.",
                    );

                function selectResource(index: number) {
                    const resource = dataset?.resources[index];
                    if (!resource)
                        throw new Error(`Missing test resource at ${index}.`);

                    return resource;
                }

                const series = selectResource(2);
                const collection = selectResource(3);
                const scientific = selectResource(4);
                const table = await series.read({ kind: "table" });
                const repeated = await series.read({ kind: "table" });
                const features = await collection.read({ kind: "features" });
                const variables = await scientific.read({
                    kind: "grid-metadata",
                });

                const selection = {
                    kind: "grid",
                    variable: "wind",
                    bounds: [-40, 45, -39, 46],
                    indices: { time: 1 },
                } as const;

                const grid = await scientific.read(selection);
                const again = await scientific.read(selection);
                await catalog.clearCache();
                const refreshed = await collection.read(
                    { kind: "features" },
                    { cache: "reload" },
                );

                await (window as CoverageWindow).fixtureCoverage();

                return {
                    pages: [...first.entries, ...(second?.entries ?? [])].map(
                        (entry) => entry.id,
                    ),
                    filtered: filtered.total,
                    dataset: dataset.info.id,
                    series: tableSeries(table.data.value, {
                        x: "date",
                        y: "value",
                        xType: "date",
                    }),
                    bounds: features.data.value.bounds,
                    scope: features.provenance.scope,
                    route: features.provenance.url,
                    repeated: repeated.cached,
                    refreshed: refreshed.cached,
                    variable: variables.data.value.variables[0]?.name,
                    shape: [grid.data.value.rows, grid.data.value.columns],
                    gridValues: [...grid.data.value.values].filter(
                        (_, i) => grid.data.value.mask[i],
                    ),
                    gridCache: again.cached,
                    gridMask: [...again.data.value.mask],
                };
            } finally {
                catalog.close();
            }
        });

        assert.deepEqual(product, {
            pages: ["fixture", "alternate"],
            filtered: 1,
            dataset: "fixture",
            series: {
                points: [
                    { x: Date.UTC(2024, 0, 2), y: 1.5 },
                    { x: Date.UTC(2024, 0, 3), y: 2.5 },
                ],
                omittedRows: 0,
                truncated: true,
            },
            bounds: [-75, 40, -75, 40],
            scope: "declared-route",
            route: `${providerOrigin}/items?limit=1`,
            repeated: true,
            refreshed: false,
            variable: "wind",
            shape: [2, 2],
            gridValues: [10, 12, 14],
            gridCache: true,
            gridMask: [1, 1, 0, 1],
        });
        const expectedRequests = [
            "/selected bytes=2-4",
            "/selected bytes=5-7",
            "/series.csv undefined",
            `/series.csv ${prefix}`,
            "/items?limit=1 undefined",
            "/wind.zarr/.zmetadata undefined",
            "/wind.zarr/.zmetadata undefined",
            "/wind.zarr/time/0 undefined",
            "/wind.zarr/latitude/0 undefined",
            "/wind.zarr/longitude/0 undefined",
            "/wind.zarr/wind/1.0.0 undefined",
            "/items?limit=1 undefined",
        ];

        assert.deepEqual(requests, expectedRequests);
        assert.equal(decoderRequests.length, 1);

        const download = await page.evaluate(async () => {
            const { openDataCatalog } = (await import(
                new URL("data.js", document.baseURI).href
            )) as typeof import("../src/data/sdk.ts");

            const catalog = await openDataCatalog();

            try {
                const dataset = await catalog.get("fixture");
                if (dataset?.kind !== "dataset")
                    throw new Error("Missing fixture dataset.");
                const optional = [1, 4].every(
                    (index) =>
                        !dataset.resources[index]?.routes.some(
                            (route) => route.download,
                        ),
                );

                const read = dataset.resources[5]?.routes[0]?.download;
                if (!read) throw new Error("Missing catalog download.");
                const layers = (await read()) as readonly {
                    features: readonly { geometry: unknown }[];
                }[];

                await (window as CoverageWindow).fixtureCoverage();

                return { optional, geometry: layers[0]?.features[0]?.geometry };
            } finally {
                catalog.close();
            }
        });

        assert.deepEqual(download, {
            optional: true,
            geometry: { type: "Point", coordinates: [12, 45] },
        });
        expectedRequests.push("/geometry.zip undefined");
        assert.deepEqual(requests, expectedRequests);

        catalog = Buffer.from(
            JSON.stringify({ version: 2, sourceSha256, entries: [] }),
        );
        await coverage.beforeNavigation();
        await page.reload();
        await page.waitForFunction(() =>
            document
                .querySelector("#status")
                ?.textContent?.includes("Invalid catalog"),
        );
        assert.equal(await page.locator("#metadata").isHidden(), true);
        await context.setOffline(true);
        await coverage.beforeNavigation();
        await page.reload();
        await page.waitForFunction(
            () =>
                document.querySelector("#status")?.textContent ===
                "Verified catalog loaded.",
        );
        assert.equal(
            await page.locator("#source-sha256").textContent(),
            sourceSha256,
        );
        await datasource.selectOption("alternate");
        await details
            .getByRole("heading", { name: "Other fixture", exact: true })
            .waitFor();
        assert.deepEqual(requests, expectedRequests);
        const cached = await page.evaluate(async () => {
            const cachesList = await Promise.all(
                (await caches.keys()).map((name) => caches.open(name)),
            );

            return (await Promise.all(cachesList.map((cache) => cache.keys())))
                .flat()
                .map((request) => request.url);
        });

        assert(cached.includes(`${appOrigin}/wiggle/catalog.json`));
        assert(cached.every((url) => url.startsWith(`${appOrigin}/wiggle/`)));
        await coverage.write();
    },
);

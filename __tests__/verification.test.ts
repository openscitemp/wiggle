import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { createServer } from "node:https";
import { availableParallelism, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseVerifiedCatalog } from "../src/data/catalog/index.ts";
import {
    decoderEligibleEntries,
    parseCatalog,
    planVerification,
    probeKey,
    readSubjectCatalogs,
    sourceCatalogDigest,
    verifiedEntries,
} from "../datasources/verification/catalog.ts";
import { probeCurl, responseHead } from "../datasources/verification/curl.ts";
import {
    checkMetadata,
    checkPrefix,
    limits,
    requestTimeout,
    statusFailure,
    type Failure,
    type PrefixReport,
    type Probe,
    type Prober,
    type SendRequest,
} from "../datasources/verification/probe.ts";
import { RequestScheduler } from "../datasources/verification/scheduler.ts";
import { verify } from "../datasources/verification/verify.ts";

const stable = {
    kind: "file",
    url: "https://example.test/stable.csv",
} as const;

const flaky = { kind: "json", url: "https://example.test/metadata" } as const;
const fallback = {
    kind: "file",
    url: "https://example.test/fallback.csv",
} as const;

const unavailable = {
    kind: "file",
    url: "https://example.test/unavailable.csv",
} as const;

const service = {
    kind: "service",
    url: "https://example.test/tiles",
    probes: [stable, unavailable],
};

function simulate(
    operation: (
        probe: Probe,
        deadlineMs: number,
        reportPrefix?: (report: PrefixReport) => void,
    ) => Promise<Failure | undefined>,
): Prober {
    return (probe, deadline, send, reportPrefix) =>
        send(
            () => operation(probe, deadline, reportPrefix),
            (failure) => failure,
        );
}

test("loads split catalogs in file order and rejects duplicate IDs across files", async () => {
    await using temporary = await mkdtempDisposable(
        join(tmpdir(), "wiggle-catalog-"),
    );
    const directory = pathToFileURL(temporary.path + sep);
    const dataset = { kind: "dataset", id: "dataset", resources: [stable] };
    const model = {
        kind: "model",
        id: "model",
        profiles: [{ bindings: { input: { dataset: dataset.id } } }],
    };

    const datasetPart = JSON.stringify({ version: 2, entries: [dataset] });
    const modelPart = JSON.stringify({ version: 2, entries: [model] });
    const checksum = (content: string) =>
        createHash("sha256").update(content).digest("hex");

    await writeFile(new URL("z models.catalog.json", directory), modelPart);
    await writeFile(new URL("a-datasets.catalog.json", directory), datasetPart);
    await writeFile(new URL("collection-batch.json", directory), "unrelated");
    const parts = await readSubjectCatalogs(directory);
    assert.deepEqual(
        parts.map(({ filename, sha256 }) => [filename, sha256]),
        [
            ["a-datasets.catalog.json", checksum(datasetPart)],
            ["z models.catalog.json", checksum(modelPart)],
        ],
    );
    const catalog = {
        version: 2 as const,
        entries: parts.flatMap((part) => part.catalog.entries),
    };

    assert.deepEqual(
        verifiedEntries(
            catalog,
            new Set([probeKey(stable)]),
            planVerification(catalog).groups,
        ),
        [dataset, model],
    );
    const publication = {
        ...catalog,
        sourceSha256: sourceCatalogDigest(parts),
    };

    assert.throws(
        () => parseVerifiedCatalog(publication),
        /entries\[0\]\.name/,
    );

    const duplicateFile = new URL("z models.catalog.json", directory);
    await writeFile(duplicateFile, datasetPart);
    await assert.rejects(
        readSubjectCatalogs(directory),
        /Duplicate catalog ID dataset in a-datasets\.catalog\.json and z models\.catalog\.json/,
    );
    await writeFile(duplicateFile, "{");
    await assert.rejects(
        readSubjectCatalogs(directory),
        /Invalid catalog file z models\.catalog\.json/,
    );
});

test("plans one canonical probe for delivery resources split across catalogs", () => {
    const verificationGroup = "archive";
    const owner = { ...stable, verificationGroup, canonicalProbe: stable };
    const member = {
        ...service,
        url: "https://display.example.test/tiles",
        probes: [unavailable],
        verificationGroup,
    };

    const first = parseCatalog(
        JSON.stringify({
            version: 2,
            entries: [
                {
                    kind: "dataset",
                    id: "member",
                    resources: [member, fallback],
                },
            ],
        }),
    );

    const second = parseCatalog(
        JSON.stringify({
            version: 2,
            entries: [{ kind: "dataset", id: "owner", resources: [owner] }],
        }),
    );

    const catalog = {
        version: 2 as const,
        entries: [...first.entries, ...second.entries],
    };

    const { checks, groups, directCheckCount } = planVerification(catalog);
    assert.deepEqual(checks, [
        { ...stable, datasets: new Set(["member", "owner"]) },
        { ...fallback, datasets: new Set(["member"]) },
    ]);
    assert.equal(groups.get(verificationGroup)?.members, 2);
    assert.equal(directCheckCount, 1);
    assert.deepEqual(
        verifiedEntries(
            catalog,
            new Set([probeKey(stable), probeKey(fallback)]),
            groups,
        ),
        catalog.entries,
    );
    assert.deepEqual(
        verifiedEntries(
            catalog,
            new Set([probeKey(unavailable), probeKey(fallback)]),
            groups,
        ),
        [{ kind: "dataset", id: "member", resources: [fallback] }],
    );
});

test("skips downloads with no decoder and verifies a supported group representative", () => {
    const archive = {
        kind: "file",
        url: "https://archive.example.test/ocean.7z",
    };

    const sample = {
        kind: "file",
        url: "https://archive.example.test/ocean.nc.gz",
    };

    const sibling = {
        kind: "file",
        url: "https://archive.example.test/ocean-2.nc.gz",
    };

    const verificationGroup = "ocean";
    const input = parseCatalog(
        JSON.stringify({
            version: 2,
            entries: [
                {
                    kind: "dataset",
                    id: "unsupported",
                    resources: [
                        {
                            ...archive,
                            verificationGroup,
                            canonicalProbe: archive,
                        },
                    ],
                },
                {
                    kind: "dataset",
                    id: "supported",
                    resources: [
                        { ...sample, verificationGroup },
                        { ...sibling, verificationGroup },
                        archive,
                    ],
                },
            ],
        }),
    );

    const catalog = {
        ...input,
        entries: decoderEligibleEntries(input.entries),
    };

    const { checks, groups } = planVerification(catalog);
    assert.deepEqual(checks, [{ ...sample, datasets: new Set(["supported"]) }]);
    assert.equal(groups.get(verificationGroup)?.members, 2);
    const published = verifiedEntries(
        catalog,
        new Set([probeKey(checks[0]!)]),
        groups,
    );

    assert.deepEqual(published, catalog.entries);
    assert.deepEqual(
        published.map(({ id }) => id),
        ["supported"],
    );
});

test("filters an unsupported explicit probe without writing the primary as a probe", () => {
    const catalog = parseCatalog(
        JSON.stringify({
            version: 2,
            entries: [
                {
                    kind: "dataset",
                    id: "dataset",
                    resources: [
                        {
                            ...stable,
                            probes: [
                                {
                                    kind: "directory",
                                    url: "https://example.test/browse/",
                                },
                            ],
                        },
                    ],
                },
            ],
        }),
    );

    const entries = decoderEligibleEntries(catalog.entries);
    assert.deepEqual(entries, [
        {
            kind: "dataset",
            id: "dataset",
            resources: [{ ...stable, probes: [] }],
        },
    ]);
    assert.deepEqual(
        planVerification({ ...catalog, entries }).checks.map(probeKey),
        [probeKey(stable)],
    );
});

test("checks distinct primary URLs and uses a stricter probe at the same URL", () => {
    const strict = { ...stable, kind: "tiff" } as const;
    const catalog = parseCatalog(
        JSON.stringify({
            version: 2,
            entries: [
                {
                    kind: "dataset",
                    id: "example",
                    resources: [
                        { ...stable, probes: [strict] },
                        { ...fallback, probes: [flaky] },
                    ],
                },
            ],
        }),
    );

    const { checks, groups } = planVerification(catalog);
    assert.deepEqual(
        checks.map(probeKey),
        [strict, fallback, flaky].map(probeKey),
    );
    const entries = verifiedEntries(
        catalog,
        new Set([probeKey(strict), probeKey(flaky)]),
        groups,
    );

    assert.deepEqual(entries, [
        {
            kind: "dataset",
            id: "example",
            resources: [{ ...stable, probes: [strict] }],
        },
    ]);
});

test("rejects invalid delivery groups before verification", () => {
    const verificationGroup = "archive";
    const owner = { ...stable, verificationGroup, canonicalProbe: stable };
    const member = { ...unavailable, verificationGroup };
    const plan = (resources: readonly unknown[]) =>
        planVerification(
            parseCatalog(
                JSON.stringify({
                    version: 2,
                    entries: [{ kind: "dataset", id: "dataset", resources }],
                }),
            ),
        );

    assert.throws(() => plan([member]), /Missing canonical probe.*archive/);
    assert.throws(
        () => plan([owner, owner]),
        /Duplicate canonical probe.*archive/,
    );
    assert.throws(
        () => plan([{ ...owner, verificationGroup: " archive " }]),
        /Invalid verificationGroup/,
    );
    assert.throws(
        () => plan([{ ...stable, canonicalProbe: stable }]),
        /canonicalProbe requires a verificationGroup/,
    );
    assert.throws(
        () =>
            plan([
                { ...owner, canonicalProbe: { ...stable, kind: "invalid" } },
            ]),
        /Unknown probe kind/,
    );
    assert.throws(
        () =>
            plan([
                {
                    ...owner,
                    canonicalProbe: { ...stable, url: "http://example.test" },
                },
            ]),
        /anonymous HTTPS/,
    );
    assert.throws(
        () => plan([{ ...owner, canonicalProbe: unavailable }]),
        /must match the resource probe/,
    );
    assert.throws(
        () => plan([owner, { ...service, verificationGroup }]),
        /Expected one probe for grouped resource/,
    );
    assert.throws(
        () =>
            plan([
                owner,
                { ...member, url: "https://other.example.test/file" },
            ]),
        /Probe kind or origin differs/,
    );
    assert.throws(
        () => plan([owner, { ...member, kind: "directory" }]),
        /Probe kind or origin differs/,
    );
});

test("filters the catalog using deduplicated curl checks and retries only transient failures", async () => {
    const catalog = parseCatalog(
        JSON.stringify({
            version: 2,
            entries: [
                { kind: "dataset", id: "mixed", resources: [stable, service] },
                {
                    kind: "dataset",
                    id: "duplicate",
                    resources: [stable, fallback],
                },
                { kind: "dataset", id: "removed", resources: [unavailable] },
                {
                    kind: "dataset",
                    id: "service",
                    resources: [{ ...service, probes: [flaky] }],
                },
                {
                    kind: "model",
                    id: "model",
                    profiles: [
                        { bindings: { input: { dataset: "mixed" } } },
                        { bindings: { input: { dataset: "removed" } } },
                    ],
                },
            ],
        }),
    );

    const { checks, groups } = planVerification(catalog);
    assert.equal(checks.length, 4);
    const transfers = new Map<string, number>();

    function count(stage: string, probe: Probe): number {
        const key = `${stage}:${probe.url}`;
        const count = (transfers.get(key) ?? 0) + 1;
        transfers.set(key, count);

        return count;
    }

    let launches = 0;
    let closed = false;
    const progress: string[] = [];
    const result = await verify(
        checks,
        simulate(async (probe, deadlineMs) => {
            assert.equal(deadlineMs, 400);
            const attempt = count("curl", probe);
            if (probe.url === unavailable.url) return statusFailure(404);
            if (probe.url === flaky.url && attempt === 1)
                return requestTimeout(deadlineMs);
            if (probe.url === flaky.url && attempt === 2)
                return statusFailure(503);
            if (probe.url === fallback.url)
                return { reason: "Origin rejected" };

            return undefined;
        }),
        async () => {
            launches++;

            return {
                probe: simulate(async (probe, deadlineMs) => {
                    assert.equal(deadlineMs, 400);
                    const attempt = count("browser", probe);
                    if (probe.url === unavailable.url)
                        return statusFailure(404);
                    if (attempt === 1) return statusFailure(429);

                    return undefined;
                }),
                close: async () => {
                    closed = true;
                },
            };
        },
        {
            requestTimeoutMs: 400,
            retryDelays: [0, 0],
            progress: (message) => progress.push(message),
        },
    );

    assert.equal(launches, 1);
    assert.equal(closed, true);
    assert.equal(result.curlVerified, 2);
    assert.equal(result.chromiumAttempted, 2);
    assert.equal(result.chromiumVerified, 1);
    assert.match(progress[0] ?? "", /^curl checking 4 endpoints/);
    assert(
        progress.includes(
            "Chromium checking eligible endpoints as curl failures arrive.",
        ),
    );
    assert(
        progress.some(
            (message) =>
                message.startsWith("Endpoint rejected ") &&
                message.includes(unavailable.url),
        ),
    );
    assert(
        progress.some(
            (message) =>
                /^curl retry /.test(message) &&
                message.includes("Request timed out after 400 ms"),
        ),
    );
    assert(
        progress.some(
            (message) =>
                /^curl recovered /.test(message) &&
                message.includes('"attempt":3'),
        ),
    );
    assert(
        progress.some((message) =>
            /^curl verified 2\/4.*\(6 HEAD attempts, 2 retries, 1 request timeouts\)/.test(
                message,
            ),
        ),
    );
    assert.match(
        progress.at(-1) ?? "",
        /^Chromium verified 1\/2.*\(3 HEAD attempts, 1 retries, 0 request timeouts\)/,
    );
    assert.deepEqual([...transfers].sort(), [
        [`browser:${fallback.url}`, 2],
        [`browser:${unavailable.url}`, 1],
        [`curl:${fallback.url}`, 1],
        [`curl:${flaky.url}`, 3],
        [`curl:${stable.url}`, 1],
        [`curl:${unavailable.url}`, 1],
    ]);
    assert.deepEqual(result.failures, [
        {
            ...unavailable,
            datasets: ["mixed", "removed"],
            curlError: "HTTP 404",
            chromiumError: "HTTP 404",
        },
    ]);
    assert.deepEqual(verifiedEntries(catalog, result.successes, groups), [
        { kind: "dataset", id: "mixed", resources: [stable] },
        { kind: "dataset", id: "duplicate", resources: [stable, fallback] },
        {
            kind: "dataset",
            id: "service",
            resources: [{ ...service, probes: [flaky] }],
        },
        {
            kind: "model",
            id: "model",
            profiles: [{ bindings: { input: { dataset: "mixed" } } }],
        },
    ]);
});

test("reports progress while a probe is outstanding and clears the timer on completion", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const release = Promise.withResolvers<void>();
    const progress: string[] = [];
    const running = verify(
        [{ ...stable, datasets: new Set(["stable"]) }],
        simulate(async () => {
            await release.promise;
        }),
        async () => {
            throw new Error("Unexpected browser launch");
        },
        { progress: (message) => progress.push(message) },
    );

    t.mock.timers.tick(15_000);
    assert.match(progress.at(-1) ?? "", /^curl checked 0\/1 endpoints/);
    release.resolve();
    await running;

    const count = progress.length;
    t.mock.timers.tick(15_000);
    assert.equal(progress.length, count);
});

test("bounds concurrent probes and never launches Chromium when curl verifies all endpoints", async () => {
    const checks = Array.from({ length: 25 }, (_, index) => ({
        ...stable,
        url: `https://host-${index % 4}.example.test/stable.csv?index=${index}`,
        datasets: new Set(["stable"]),
    }));

    let active = 0;
    let peak = 0;
    const hosts = new Map<string, number>();
    const result = await verify(
        checks,
        simulate(async ({ url }) => {
            const host = new URL(url).hostname;
            hosts.set(host, (hosts.get(host) ?? 0) + 1);
            assert((hosts.get(host) ?? 0) <= 4);
            peak = Math.max(peak, ++active);
            await setImmediate();
            active--;
            hosts.set(host, (hosts.get(host) ?? 0) - 1);
        }),
        async () => {
            throw new Error("Unexpected browser launch");
        },
    );

    assert.equal(peak, Math.min(12, availableParallelism() * 4));
    assert.equal(result.successes.size, checks.length);
    assert.equal(result.chromiumAttempted, 0);
});

test(
    "Chromium fallback starts while an unrelated curl check is still running",
    { timeout: 1_000 },
    async (t) => {
        const releaseCurl = Promise.withResolvers<void>();
        const browserStarted = Promise.withResolvers<void>();
        t.after(() => releaseCurl.resolve());
        const checks = [
            stable,
            { ...fallback, url: "https://browser.example.test/fallback.csv" },
        ].map((probe) => ({ ...probe, datasets: new Set(["test"]) }));

        let curlFinished = false;
        const running = verify(
            checks,
            simulate(async (probe) => {
                if (probe.url !== stable.url)
                    return { reason: "Origin rejected" };
                await releaseCurl.promise;
                curlFinished = true;

                return undefined;
            }),
            async () => ({
                probe: simulate(async () => {
                    browserStarted.resolve();
                }),
                close: async () => {},
            }),
        );

        await browserStarted.promise;
        assert.equal(curlFinished, false);
        releaseCurl.resolve();
        assert.equal((await running).successes.size, 2);
    },
);

test("a queued query route starts before an ordinary first attempt on the same host", async (t) => {
    const paths = [
        "/hold-1",
        "/hold-2",
        "/hold-3",
        "/hold-4",
        "/plain",
        "/query?format=json",
    ];

    const checks = paths.map((path) => ({
        ...stable,
        url: `https://example.test${path}`,
        datasets: new Set(["test"]),
    }));

    const starts: string[] = [];
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    const running = verify(
        checks,
        simulate(async (probe) => {
            const { pathname } = new URL(probe.url);
            starts.push(pathname);
            if (pathname.startsWith("/hold-")) await release.promise;
        }),
        async () => {
            throw new Error("Unexpected browser launch");
        },
    );

    assert.deepEqual(starts, paths.slice(0, 4));
    release.resolve();
    assert.equal((await running).successes.size, 6);
    assert.deepEqual(starts.slice(4), ["/query", "/plain"]);
});

test("retry backoff frees a host slot for a new endpoint", async () => {
    const checks = Array.from({ length: 5 }, (_, index) => ({
        ...stable,
        url: `${stable.url}?index=${index}`,
        datasets: new Set(["stable"]),
    }));

    const last = checks.at(-1);
    assert(last);
    const seen = new Set<string>();
    let retriedBeforeLastNewCheck = false;
    const result = await verify(
        checks,
        simulate(async ({ url }) => {
            if (seen.has(url)) {
                if (!seen.has(last.url)) retriedBeforeLastNewCheck = true;

                return;
            }

            seen.add(url);

            return url === last.url ? undefined : statusFailure(503);
        }),
        async () => {
            throw new Error("Unexpected browser launch");
        },
        { retryDelays: [25] },
    );

    assert.equal(retriedBeforeLastNewCheck, false);
    assert.equal(result.successes.size, 5);
});

test("host cooldown delays subsequent requests while other hosts progress", async () => {
    const scheduler = new RequestScheduler(12);
    const until = performance.now() + 25;
    const order: string[] = [];
    const cooled = scheduler.run("limited.example.test", 0, 2, async () => {
        scheduler.deferHost("limited.example.test", until);
    });

    const prefix = scheduler.run("limited.example.test", 0, 2, async () => {
        assert(performance.now() >= until);
        order.push("prefix");
    });

    const other = scheduler.run("other.example.test", 0, 2, async () => {
        order.push("other");
    });

    await Promise.all([cooled, prefix, other]);
    assert.deepEqual(order, ["other", "prefix"]);
    assert.equal(statusFailure(429, "2")?.retryAfterMs, 2_000);
    assert.equal(statusFailure(429, "2100-01-01")?.retryAfterMs, undefined);
    assert.equal(
        statusFailure(429, "999999999999999999999")?.retryAfterMs,
        Number.MAX_SAFE_INTEGER,
    );
    assert(
        (statusFailure(429, "Fri, 01 Jan 2100 00:00:00 GMT")?.retryAfterMs ??
            0) > 3_600_000,
    );
});

test("an out-of-budget Retry-After closes only the affected hostname", async () => {
    const unaffected = {
        ...stable,
        url: "https://other.example.test/stable.csv",
        datasets: new Set(["stable"]),
    };

    const deferred = Array.from({ length: 5 }, (_, index) => ({
        ...stable,
        url: `${stable.url}?index=${index}`,
        datasets: new Set(["deferred"]),
    }));

    const called = new Set<string>();
    const result = await verify(
        [...deferred, unaffected],
        simulate(async ({ url }) => {
            assert(!called.has(url), "A closed host must never be retried");
            called.add(url);

            return url === unaffected.url
                ? undefined
                : statusFailure(429, "3600");
        }),
        async () => {
            throw new Error("A closed host must not start Chromium");
        },
    );

    assert.equal(called.size, Math.min(4, availableParallelism() * 4) + 1);
    assert.deepEqual([...result.successes], [`file ${unaffected.url}`]);
    assert.equal(result.failures.length, deferred.length);
    assert(
        result.failures.every((failure) =>
            failure.curlError.includes(
                "HTTP 429 requires a 3600000 ms cooldown",
            ),
        ),
    );
});

test("a rejected prefix is terminal and counted without launching Chromium", async () => {
    const check = {
        ...stable,
        kind: "range" as const,
        datasets: new Set(["sample"]),
    };

    const messages: string[] = [];
    let attempts = 0;
    const result = await verify(
        [check],
        simulate(async (_probe, _deadline, reportPrefix) => {
            attempts++;
            reportPrefix?.({
                bytesConsumed: 16,
                elapsedMs: 1,
                reason: "Wrong Content-Range",
            });

            return { reason: "Wrong Content-Range" };
        }),
        async () => {
            throw new Error("Unexpected browser launch");
        },
        { progress: (message) => messages.push(message) },
    );

    assert.equal(attempts, 1);
    assert.equal(result.chromiumAttempted, 0);
    assert.equal(result.failures[0]?.curlError, "Wrong Content-Range");
    assert(messages.some((message) => message.includes('"bytesAccepted":0')));
});

test("rejects invalid inventory records before issuing requests", () => {
    const withResource = (resource: unknown) =>
        JSON.stringify({
            version: 2,
            entries: [{ kind: "dataset", id: "test", resources: [resource] }],
        });

    assert.throws(
        () =>
            parseCatalog(
                withResource({
                    ...stable,
                    url: "https://user:pass@example.test",
                }),
            ),
        /anonymous HTTPS/,
    );
    assert.throws(
        () => parseCatalog(withResource({ ...service, probes: [] })),
        /explicit service probes/,
    );
    assert.throws(
        () =>
            parseCatalog(
                withResource({
                    ...service,
                    probes: [{ ...stable, kind: "toString" }],
                }),
            ),
        /Unknown probe kind/,
    );
});

function failureReason(failure: Failure | undefined): string {
    assert(failure, "Expected a probe failure.");

    return failure.reason;
}

test("checks direct response headers, file metadata, and exact prefixes", () => {
    const response = Buffer.from(
        "HTTP/1.1 103 Early Hints\r\n\r\nHTTP/2 200\r\ncontent-type: text/csv\r\n\r\nheader,value",
    );

    const head = responseHead(response);
    assert(head);
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("access-control-allow-origin"), null);
    assert.equal(response.subarray(head.bodyOffset).toString(), "header,value");
    assert.equal(
        responseHead(response.subarray(0, head.bodyOffset - 1)),
        undefined,
    );

    const tiff = Buffer.alloc(limits.range);
    tiff.write("II*\0");
    assert.equal(checkPrefix("range", tiff), undefined);
    assert.match(
        failureReason(
            checkPrefix("range", Buffer.concat([tiff, Buffer.of(0)])),
        ),
        /exactly 16/,
    );
    assert.match(
        failureReason(checkPrefix("range", Buffer.alloc(16))),
        /TIFF header/,
    );
    assert.match(
        failureReason(checkMetadata("file", "text/html")),
        /Content-Type/,
    );
    assert.match(failureReason(checkMetadata("file", "")), /Content-Type/);
    assert.equal(checkMetadata("file", "application/octet-stream"), undefined);
    assert.match(
        failureReason(checkMetadata("file", "application/octet-stream", "0")),
        /empty representation/,
    );
    assert.equal(
        checkMetadata("json", "application/geo+json; charset=utf-8"),
        undefined,
    );
    assert.match(
        failureReason(checkMetadata("json", "application/problem+json")),
        /JSON Content-Type/,
    );
    const directory = Buffer.alloc(limits.directory, 32);
    directory.write('<h1>Index of /</h1><a href="data.csv">Data</a>');
    assert.equal(checkPrefix("directory", directory), undefined);
});

const headStatuses = new Map([
    ["/head-405", 405],
    ["/redirect", 302],
    ["/no-content", 204],
    ["/reset-content", 205],
]);

const headSizes = new Map([
    ["/tiny", 16],
    ["/empty", 0],
]);

function replyToHead(path: string, response: ServerResponse): void {
    response.setHeader("Content-Type", "application/octet-stream");
    if (path === "/redirect") response.setHeader("Location", "/file");
    if (path !== "/unknown")
        response.setHeader("Content-Length", headSizes.get(path) ?? 512);
    if (path !== "/no-ranges") response.setHeader("Accept-Ranges", "bytes");
    response.writeHead(headStatuses.get(path) ?? 200).end();
}

function replyToRange(path: string, response: ServerResponse): void {
    if (path === "/ignored" || path === "/ignored-length") {
        if (path === "/ignored-length")
            response.setHeader("Content-Length", 512);
        response.writeHead(200).end(Buffer.alloc(512));

        return;
    }

    response.setHeader(
        "Content-Range",
        path === "/different-total" ? "bytes 0-15/16" : "bytes 0-15/512",
    );
    if (path !== "/hidden-content-range")
        response.setHeader("Access-Control-Expose-Headers", "Content-Range");
    const prefix = Buffer.alloc(16);
    prefix.write("II*\0");
    response.writeHead(206).end(prefix);
}

test(
    "curl uses HEAD first and limits Range GET to eligible prefixes",
    { timeout: 8_000 },
    async (t) => {
        const temporary = await mkdtempDisposable(
            join(tmpdir(), "wiggle-curl-"),
        );

        t.after(() => temporary.remove());
        const directory = temporary.path;
        const cert = join(directory, "certificate.pem");
        const key = join(directory, "key.pem");
        execFileSync(
            "openssl",
            [
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=localhost",
                "-addext",
                "subjectAltName=IP:127.0.0.1",
                "-keyout",
                key,
                "-out",
                cert,
            ],
            { stdio: "ignore" },
        );
        const requests: [
            string | undefined,
            string | undefined,
            string | undefined,
        ][] = [];

        const server = createServer(
            { cert: await readFile(cert), key: await readFile(key) },
            (request, response) => {
                requests.push([
                    request.method,
                    request.url,
                    request.headers.range,
                ]);
                const path = request.url ?? "";
                if (path === "/timeout") return;

                if (
                    path !== "/no-cors" &&
                    (path !== "/get-only" || request.method === "GET")
                ) {
                    response.setHeader("Access-Control-Allow-Origin", "*");
                }

                if (request.method === "HEAD") {
                    replyToHead(path, response);

                    return;
                }

                if (!request.headers.range) {
                    response.setHeader(
                        "Content-Type",
                        "application/octet-stream",
                    );
                    response.setHeader("Content-Length", 16 * 1024 * 1024);
                    response.flushHeaders();

                    return;
                }

                replyToRange(path, response);
            },
        );

        t.after(() => {
            server.closeAllConnections();
            server.close();
        });
        await new Promise<void>((resolve) =>
            server.listen(0, "127.0.0.1", resolve),
        );
        const address = server.address();
        assert(address && typeof address !== "string");

        const ca = process.env.CURL_CA_BUNDLE;
        process.env.CURL_CA_BUNDLE = cert;

        try {
            const url = `https://127.0.0.1:${address.port}`;
            const reports: PrefixReport[] = [];
            const send: SendRequest = (operation) => operation();
            const file = (path: string) =>
                probeCurl({ kind: "file", url: url + path }, 400, send);

            const range = (path: string) =>
                probeCurl(
                    { kind: "range", url: url + path },
                    1_000,
                    send,
                    (report) => reports.push(report),
                );

            assert.equal(await file("/file"), undefined);
            assert.match(
                failureReason(await file("/no-content")),
                /HTTP 204 has no representation/,
            );
            assert.match(
                failureReason(await file("/reset-content")),
                /HTTP 205 has no representation/,
            );
            assert.match(
                failureReason(await file("/empty")),
                /empty representation/,
            );
            assert.equal(
                failureReason(await file("/no-cors")),
                "GET confirmation: Missing compatible Access-Control-Allow-Origin",
            );
            assert.equal(await file("/get-only"), undefined);
            assert.match(
                failureReason(await file("/redirect")),
                /redirect requires Chromium HEAD/,
            );
            assert.deepEqual(await file("/timeout"), requestTimeout(400));
            assert.match(
                failureReason(await range("/head-405")),
                /GET must advertise identity encoding and byte ranges/,
            );
            assert.match(failureReason(await range("/unknown")), /HEAD size/);
            assert.match(failureReason(await range("/tiny")), /HEAD size/);
            assert.match(
                failureReason(await range("/no-ranges")),
                /byte ranges/,
            );
            assert.equal(await range("/partial"), undefined);
            assert.match(
                failureReason(await range("/hidden-content-range")),
                /not exposed to browser reads/,
            );
            assert.match(
                failureReason(await range("/ignored")),
                /expected 206/,
            );
            assert.match(
                failureReason(await range("/ignored-length")),
                /expected 206|Maximum file size/iu,
            );
            assert.match(
                failureReason(await range("/different-total")),
                /Content-Range/,
            );
            assert.deepEqual(requests, [
                ...["/file", "/no-content", "/reset-content", "/empty"].map(
                    (path) => ["HEAD", path, undefined],
                ),
                ["HEAD", "/no-cors", undefined],
                ["GET", "/no-cors", undefined],
                ["HEAD", "/get-only", undefined],
                ["GET", "/get-only", undefined],
                ["HEAD", "/redirect", undefined],
                ["HEAD", "/timeout", undefined],
                ["HEAD", "/head-405", undefined],
                ["GET", "/head-405", undefined],
                ...["/unknown", "/tiny", "/no-ranges"].map((path) => [
                    "HEAD",
                    path,
                    undefined,
                ]),
                ...[
                    "/partial",
                    "/hidden-content-range",
                    "/ignored",
                    "/ignored-length",
                    "/different-total",
                ].flatMap((path) => [
                    ["HEAD", path, undefined],
                    ["GET", path, "bytes=0-15"],
                ]),
            ]);
            const [accepted] = reports;
            assert(accepted);
            assert.equal(accepted.bytesConsumed, 16);
            assert.equal(accepted.reason, undefined);
            assert(
                reports
                    .slice(1)
                    .every(
                        (report) => report.reason && report.bytesConsumed <= 16,
                    ),
            );
        } finally {
            if (ca === undefined) delete process.env.CURL_CA_BUNDLE;
            else process.env.CURL_CA_BUNDLE = ca;
        }
    },
);

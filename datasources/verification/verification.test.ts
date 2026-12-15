import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { catalogChecks, parseCatalog, readSubjectCatalogs, verifiedEntries } from "./catalog.ts";
import { responseHead } from "./curl.ts";
import { checkPayload, limits, statusFailure, type Probe } from "./probe.ts";
import { verify } from "./verify.ts";

const stable = { kind: "file", url: "https://example.test/stable.csv" } as const;
const flaky = { kind: "json", url: "https://example.test/metadata" } as const;
const fallback = { kind: "file", url: "https://example.test/fallback.csv" } as const;
const unavailable = { kind: "file", url: "https://example.test/unavailable.csv" } as const;
const service = { kind: "service", url: "https://example.test/tiles", probes: [stable, unavailable] };

test("loads split catalogs in file order and rejects duplicate IDs across files", async t => {
  const path = await mkdtemp(join(tmpdir(), "wiggle-catalog-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  const directory = pathToFileURL(path + sep);
  const dataset = { kind: "dataset", id: "dataset", resources: [stable] };
  const model = { kind: "model", id: "model", profiles: [{ bindings: { input: { dataset: dataset.id } } }] };
  const datasetPart = JSON.stringify({ version: 2, entries: [dataset] });
  const modelPart = JSON.stringify({ version: 2, entries: [model] });
  const checksum = (content: string) => createHash("sha256").update(content).digest("hex");

  await writeFile(new URL("z models.catalog.json", directory), modelPart);
  await writeFile(new URL("a-datasets.catalog.json", directory), datasetPart);
  await writeFile(new URL("collection-batch.json", directory), "unrelated");
  const parts = await readSubjectCatalogs(directory);
  assert.deepEqual(parts.map(({ filename, sha256 }) => [filename, sha256]), [
    ["a-datasets.catalog.json", checksum(datasetPart)],
    ["z models.catalog.json", checksum(modelPart)],
  ]);
  const catalog = { version: 2 as const, entries: parts.flatMap(part => part.catalog.entries) };
  assert.deepEqual(verifiedEntries(catalog, new Set([`file ${stable.url}`])), [dataset, model]);

  const duplicateFile = new URL("z models.catalog.json", directory);
  await writeFile(duplicateFile, datasetPart);
  await assert.rejects(readSubjectCatalogs(directory), /Duplicate catalog ID dataset in a-datasets\.catalog\.json and z models\.catalog\.json/);
  await writeFile(duplicateFile, "{");
  await assert.rejects(readSubjectCatalogs(directory), /Invalid catalog file z models\.catalog\.json/);
});

test("filters the catalog using deduplicated curl checks and retries only transient failures", async () => {
  const catalog = parseCatalog(JSON.stringify({ version: 2, entries: [
    { kind: "dataset", id: "mixed", resources: [stable, service] },
    { kind: "dataset", id: "duplicate", resources: [stable, fallback] },
    { kind: "dataset", id: "removed", resources: [unavailable] },
    { kind: "dataset", id: "service", resources: [{ ...service, probes: [flaky] }] },
    { kind: "model", id: "model", profiles: [
      { bindings: { input: { dataset: "mixed" } } },
      { bindings: { input: { dataset: "removed" } } },
    ] },
  ] }));
  const checks = catalogChecks(catalog);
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
  const result = await verify(checks, async probe => {
    const attempt = count("curl", probe);
    if (probe.url === unavailable.url) return statusFailure(404);
    if (probe.url === flaky.url && attempt < 3) return statusFailure(503);
    if (probe.url === fallback.url) return { reason: "Origin rejected" };
  }, async () => {
    launches++;
    return {
      probe: async probe => {
        const attempt = count("browser", probe);
        if (probe.url === unavailable.url) return statusFailure(404);
        if (attempt === 1) return statusFailure(429);
      },
      close: async () => { closed = true; },
    };
  }, [0, 0]);

  assert.equal(launches, 1);
  assert.equal(closed, true);
  assert.equal(result.curlVerified, 2);
  assert.equal(result.chromiumAttempted, 2);
  assert.equal(result.chromiumVerified, 1);
  assert.deepEqual([...transfers].sort(), [
    [`browser:${fallback.url}`, 2], [`browser:${unavailable.url}`, 1],
    [`curl:${fallback.url}`, 1], [`curl:${flaky.url}`, 3], [`curl:${stable.url}`, 1], [`curl:${unavailable.url}`, 1],
  ]);
  assert.deepEqual(result.failures, [{ ...unavailable, datasets: ["mixed", "removed"], curlError: "HTTP 404", chromiumError: "HTTP 404" }]);
  assert.deepEqual(verifiedEntries(catalog, result.successes), [
    { kind: "dataset", id: "mixed", resources: [stable] },
    { kind: "dataset", id: "duplicate", resources: [stable, fallback] },
    { kind: "dataset", id: "service", resources: [{ ...service, probes: [flaky] }] },
    { kind: "model", id: "model", profiles: [{ bindings: { input: { dataset: "mixed" } } }] },
  ]);
});

test("bounds concurrent probes and never launches Chromium when curl verifies all endpoints", async () => {
  const checks = Array.from({ length: 25 }, (_, index) => ({
    ...stable, url: `${stable.url}?index=${index}`, datasets: new Set(["stable"]),
  }));
  let active = 0;
  let peak = 0;
  const result = await verify(checks, async () => {
    peak = Math.max(peak, ++active);
    await setImmediate();
    active--;
  }, async () => {
    throw new Error("Unexpected browser launch");
  });
  assert.equal(peak, 12);
  assert.equal(result.successes.size, checks.length);
  assert.equal(result.chromiumAttempted, 0);
});

test("rejects invalid inventory records before issuing requests", () => {
  const withResource = (resource: unknown) => JSON.stringify({ version: 2, entries: [{ kind: "dataset", id: "test", resources: [resource] }] });
  assert.throws(() => parseCatalog(withResource({ ...stable, url: "https://user:pass@example.test" })), /anonymous HTTPS/);
  assert.throws(() => parseCatalog(withResource({ ...service, probes: [] })), /explicit service probes/);
  assert.throws(() => parseCatalog(withResource({ ...service, probes: [{ ...stable, kind: "toString" }] })), /Unknown probe kind/);
});

test("uses final response headers and rejects invalid or oversized provider payloads", () => {
  const response = Buffer.from("HTTP/1.1 103 Early Hints\r\n\r\nHTTP/2 302\r\nlocation: https://example.test/final\r\naccess-control-allow-origin: *\r\n\r\nHTTP/2 200\r\ncontent-type: text/csv\r\n\r\nheader,value");
  const head = responseHead(response);
  assert(head);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("access-control-allow-origin"), null);
  assert.equal(response.subarray(head.bodyOffset).toString(), "header,value");
  assert.equal(responseHead(response.subarray(0, head.bodyOffset - 1)), undefined);

  const tiff = Buffer.alloc(limits.range);
  tiff.write("II*\0");
  assert.equal(checkPayload("range", 206, "image/tiff", tiff), undefined);
  assert.match(checkPayload("range", 200, "image/tiff", tiff)?.reason ?? "", /HTTP 206/);
  assert.match(checkPayload("range", 206, "image/tiff", Buffer.concat([tiff, Buffer.of(0)]))?.reason ?? "", /16-byte/);
  assert.match(checkPayload("file", 200, "text/html", Buffer.from("<!doctype html>"))?.reason ?? "", /received HTML/);
  assert.match(checkPayload("json", 200, "application/json", Buffer.alloc(limits.json + 1))?.reason ?? "", /exceeded/);
  assert.match(checkPayload("json", 200, "application/json", Buffer.from('{"error":503}'))?.reason ?? "", /provider metadata/);
  assert.equal(checkPayload("directory", 200, "text/html", Buffer.from('<h1>Index of /</h1><a href="data.csv">Data</a>')), undefined);
});

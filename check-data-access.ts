import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { kinds, limits, origin, payloadError, probeCurl, transientProbeError, type Probe } from "./access-probe.ts";
import { probeKey, resourceProbes, verifiedEntries, type CandidateEntry } from "./verify-catalog.ts";

const probePage = origin + "/wiggle/__data_access__/";
const source = await readFile(new URL("./source-catalog.json", import.meta.url), "utf8");
const catalog = JSON.parse(source) as { readonly version: number; readonly entries: readonly CandidateEntry[] };
assert.equal(catalog.version, 2);
assert.ok(Array.isArray(catalog.entries));
const entries: readonly CandidateEntry[] = catalog.entries;
const ids = new Set<string>();
const checks = new Map<string, Probe & { labels: Set<string> }>();
let datasets = 0;

function add(label: string, probe: Probe): void {
  const url = new URL(probe.url);
  assert.ok(url.protocol === "https:" && !url.username && !url.password, "Expected anonymous HTTPS: " + label);
  assert.ok(kinds.includes(probe.kind), "Unknown probe kind: " + label);
  const key = probeKey(probe);
  const prior = checks.get(key);
  if (prior) prior.labels.add(label);
  else checks.set(key, { ...probe, labels: new Set([label]) });
}

for (const entry of entries) {
  assert.ok(typeof entry.id === "string" && entry.id && !ids.has(entry.id), "Missing or duplicate catalog ID");
  ids.add(entry.id);
  if (entry.kind === "model") continue;
  assert.equal(entry.kind, "dataset", entry.id);
  assert.ok(entry.resources?.length, "Dataset without resources: " + entry.id);
  datasets++;
  for (const resource of entry.resources) for (const probe of resourceProbes(resource)) add(entry.id, probe);
}
assert.ok(checks.size, "Catalog contains no probeable data.");

async function visit<T>(items: readonly T[], probe: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(12, items.length) }, async () => {
    while (cursor < items.length) await probe(items[cursor++]);
  }));
}

const started = performance.now();
const pending = [...checks.values()];
const successes = new Set<string>();
const fallback: Array<{ check: typeof pending[number]; curlError: string }> = [];
await visit(pending, async check => {
  const curlError = await probeCurl(check);
  if (curlError) fallback.push({ check, curlError });
  else successes.add(probeKey(check));
});
const curlSeconds = (performance.now() - started) / 1_000;
console.log(`curl verified ${pending.length - fallback.length}/${pending.length} endpoints in ${curlSeconds.toFixed(1)} s.`);

const failures: string[] = [];
if (fallback.length) {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROME_PATH });
  try {
    const page = await browser.newPage();
    await page.route(probePage, route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
    await page.goto(probePage);

    async function inBrowser({ url, kind }: Probe): Promise<string | undefined> {
      const reply = await page.evaluate(async ({ url, kind, limit }) => {
        try {
          const response = await fetch(url, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(20_000),
            headers: kind === "range" ? { Range: "bytes=0-15" } : undefined });
          const reader = response.body?.getReader();
          const bytes = new Uint8Array(limit + 1);
          let length = 0;
          if (reader && response.ok) {
            try {
              while (length < bytes.length) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = value.subarray(0, bytes.length - length);
                bytes.set(chunk, length);
                length += chunk.length;
              }
            } finally { await reader.cancel(); }
          } else await reader?.cancel();
          return { status: response.status, contentType: response.headers.get("content-type") ?? "",
            bytes: Array.from(bytes.subarray(0, length)) };
        } catch (error) {
          return { error: String(error) };
        }
      }, { url, kind, limit: limits[kind] });
      return reply.error ?? (kind === "json" && reply.bytes.length > limits.json
        ? "Provider JSON exceeded 1 MiB"
        : payloadError(kind, reply.status, reply.contentType, Uint8Array.from(reply.bytes)));
    }

    await visit(fallback, async ({ check, curlError }) => {
      const { url, labels } = check;
      let error = await inBrowser(check);
      for (const delay of [1250, 4000]) {
        if (!error || !transientProbeError(error)) break;
        await new Promise(resolve => setTimeout(resolve, delay));
        error = await inBrowser(check);
      }
      if (error) failures.push(`${[...labels].join(", ")} — ${url} — curl: ${curlError} — Chromium: ${error}`);
      else successes.add(probeKey(check));
    });
  } finally {
    await browser.close();
  }
}

for (const failure of failures.sort()) console.error(failure);
const totalSeconds = (performance.now() - started) / 1_000;
console.log(`Chromium verified ${fallback.length - failures.length}/${fallback.length} fallback endpoints.`);
console.log(`Checked ${pending.length} endpoints and ${datasets} catalog datasets from ${origin} in ${totalSeconds.toFixed(1)} s.`);
const verified = verifiedEntries(entries, successes);
const admitted = verified.filter(entry => entry.kind === "dataset").length;
assert.ok(admitted, "No datasets qualified for the build.");
const sourceSha256 = createHash("sha256").update(source).digest("hex");
const result = { version: catalog.version, sourceSha256, entries: verified };
const output = new URL("./verified-catalog.json", import.meta.url);
const temporary = new URL(`./verified-catalog.${process.pid}.tmp`, import.meta.url);
await writeFile(temporary, JSON.stringify(result, null, 2) + "\n");
await rename(temporary, output);
await writeFile(new URL("./verification-report.json", import.meta.url), JSON.stringify({
  sourceSha256, attempted: pending.length, verified: successes.size, datasetCount: admitted, failures,
}, null, 2) + "\n");
console.log(`Selected ${admitted} of ${datasets} datasets for the build. Excluded ${failures.length} failed endpoints.`);

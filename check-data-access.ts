import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { kinds, limits, origin, payloadError, probeCurl, type Probe } from "./access-probe.ts";

const probePage = origin + "/wiggle/__data_access__/";
type Resource = { readonly url: string; readonly kind: "file" | "directory" | "service"; readonly probes?: readonly Probe[] };
type Entry = { readonly id: string; readonly kind: "dataset" | "model"; readonly resources?: readonly Resource[] };

const catalog = JSON.parse(await readFile(new URL("./catalog.json", import.meta.url), "utf8")) as {
  readonly version: number;
  readonly entries: readonly Entry[];
};
assert.equal(catalog.version, 2);
assert.ok(Array.isArray(catalog.entries));
const entries: readonly Entry[] = catalog.entries;
const ids = new Set<string>();
const checks = new Map<string, Probe & { labels: Set<string> }>();
let datasets = 0;

function add(label: string, probe: Probe): void {
  const url = new URL(probe.url);
  assert.ok(url.protocol === "https:" && !url.username && !url.password, "Expected anonymous HTTPS: " + label);
  assert.ok(kinds.includes(probe.kind), "Unknown probe kind: " + label);
  const key = probe.kind + " " + probe.url;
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
  for (const resource of entry.resources) {
    if (resource.probes?.length) {
      for (const probe of resource.probes) add(entry.id, probe);
    } else {
      assert.ok(resource.kind === "file" || resource.kind === "directory", "Missing service probe: " + entry.id);
      add(entry.id, { kind: resource.kind, url: resource.url });
    }
  }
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
const fallback: Array<{ check: typeof pending[number]; curlError: string }> = [];
await visit(pending, async check => {
  const curlError = await probeCurl(check);
  if (curlError) fallback.push({ check, curlError });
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

    await visit(fallback, async ({ check, curlError }) => {
      const { url, kind, labels } = check;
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
      const error = reply.error ?? (kind === "json" && reply.bytes.length > limits.json
        ? "Provider JSON exceeded 1 MiB"
        : payloadError(kind, reply.status, reply.contentType, Uint8Array.from(reply.bytes)));
      if (error) failures.push(`${[...labels].join(", ")} — ${url} — curl: ${curlError} — Chromium: ${error}`);
    });
  } finally {
    await browser.close();
  }
}

for (const failure of failures.sort()) console.error(failure);
const totalSeconds = (performance.now() - started) / 1_000;
console.log(`Chromium verified ${fallback.length - failures.length}/${fallback.length} fallback endpoints.`);
console.log(`Checked ${pending.length} endpoints and ${datasets} catalog datasets from ${origin} in ${totalSeconds.toFixed(1)} s.`);
assert.equal(failures.length, 0, `${failures.length} data accessibility failures`);

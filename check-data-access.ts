import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const origin = "https://openscitemp.github.io";
const probePage = origin + "/wiggle/__data_access__/";
const probeKinds = ["file", "directory", "json", "range", "tiff"] as const;
type Probe = { readonly url: string; readonly kind: typeof probeKinds[number] };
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
  assert.ok(probeKinds.includes(probe.kind), "Unknown probe kind: " + label);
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

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROME_PATH });
try {
  const page = await browser.newPage();
  await page.route(probePage, route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
  await page.goto(probePage);
  const failures: string[] = [];
  const pending = [...checks.values()];
  let cursor = 0;
  await Promise.all(Array.from({ length: 12 }, async () => {
    for (let i = cursor++; i < pending.length; i = cursor++) {
      const { url, kind, labels } = pending[i];
      let error: string | undefined;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt) await new Promise(resolve => setTimeout(resolve, 750));
        error = await page.evaluate(async ({ url, kind }) => {
          try {
            const response = await fetch(url, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(20_000),
              headers: kind === "range" ? { Range: "bytes=0-15" } : undefined });
            if (!response.ok || kind === "range" && response.status !== 206) {
              await response.body?.cancel();
              return "HTTP " + response.status;
            }
            const reader = response.body?.getReader();
            if (!reader) return "Missing response body";
            const decoder = new TextDecoder();
            const limit = kind === "json" ? 1024 * 1024 : kind === "directory" ? 64 * 1024 : 512;
            let body = "";
            let length = 0;
            try {
              while (length < limit) {
                const { done, value } = await reader.read();
                if (done) break;
                const size = Math.min(value.byteLength, limit - length);
                body += decoder.decode(value.subarray(0, size), { stream: true });
                length += size;
              }
              body += decoder.decode();
            } finally { await reader.cancel(); }
            if (!length) return "Empty response";
            if (kind === "tiff" || kind === "range") {
              if (kind === "range" && length !== 16) return "Expected 16 bytes from the range request";
              return ["II*\0", "II+\0", "MM\0*", "MM\0+"].some(header => body.startsWith(header))
                ? undefined : "Missing TIFF header";
            }
            if (kind === "directory") {
              return /<(?:title|h1)>\s*Index of\b/iu.test(body) && /<a\s[^>]*href=/iu.test(body)
                ? undefined : "Expected a public directory listing";
            }
            if (kind === "json") {
              const metadata: unknown = JSON.parse(body);
              return !metadata || typeof metadata !== "object" || "error" in metadata
                ? "Expected provider metadata" : undefined;
            }
            if (/^\s*<(?:!doctype html|html\b)/iu.test(body) || body.trimStart().startsWith("<") && response.headers.get("content-type")?.includes("text/html")) {
              return "Expected data, received HTML";
            }
          } catch (error) {
            return String(error);
          }
        }, { url, kind });
        if (!error) break;
      }
      if (error) failures.push(`${[...labels].join(", ")} — ${url} — ${error}`);
      if ((i + 1) % 100 === 0) console.log(`Reached endpoint ${i + 1} of ${pending.length}`);
    }
  }));
  for (const failure of failures.sort()) console.error(failure);
  console.log(`Checked ${pending.length} endpoints and ${datasets} catalog datasets from ${origin}.`);
  assert.equal(failures.length, 0, `${failures.length} data accessibility failures`);
} finally {
  await browser.close();
}

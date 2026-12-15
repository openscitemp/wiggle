import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { parseDatasetIndex, parseDatasets } from "../src/data/dataset-manifest.ts";
import { parseManifest } from "../src/data/manifest.ts";
import { parseObservationManifest } from "../src/data/observations.ts";
import { parseSourceCatalog } from "../src/data/source-catalog.ts";
import { createSourceClientFactory } from "../src/data/source-clients.ts";
import { POWER_CLIMATOLOGY } from "../src/data/scientific-catalog.ts";
import { scenarioProfiles } from "../src/scenarios/profiles.ts";

const origin = "https://openscitemp.github.io";
const probePage = origin + "/wiggle/__data_access__/";
const manifests = new URL("../manifests/", import.meta.url);
const readJson = async (path: string): Promise<unknown> => JSON.parse(await readFile(new URL(path, manifests), "utf8"));

interface Check {
  url: string;
  kind: "file" | "directory" | "json" | "range" | "tiff";
}

const checks = new Map<string, Check & { labels: Set<string> }>();
function add(label: string, url: string, kind: Check["kind"]): void {
  assert.equal(new URL(url).protocol, "https:", label);
  const key = kind + " " + url;
  const existing = checks.get(key);
  if (existing) existing.labels.add(label);
  else checks.set(key, { url, kind, labels: new Set([label]) });
}

const datasets = parseDatasetIndex(await readJson("datasets/index.json"));
const catalogIds = new Set<string>();
for (const category of datasets.categories) {
  const entries = parseDatasets(await readJson("datasets/" + category.url));
  assert.equal(entries.length, category.dataset_count, category.id);
  for (const dataset of entries) {
    assert.ok(!catalogIds.has(dataset.id), "Duplicate dataset " + dataset.id);
    catalogIds.add(dataset.id);
    const downloads = dataset.source_locations.flatMap(source => source.downloads);
    assert.ok(downloads.length, "No public endpoint for " + dataset.id);
    for (const asset of downloads) {
      assert.ok(asset.kind === "file" || asset.kind === "directory", dataset.id);
      add(dataset.id, asset.url, asset.kind);
    }
  }
}
assert.equal(catalogIds.size, datasets.dataset_count);
const observations = parseObservationManifest(await readJson("observations.json"));
const sources = parseSourceCatalog(await readJson("sources.json"));
for (const source of [...observations.sources, ...sources.sources]) {
  add(source.id, source.url, "file");
}

const terrain = parseManifest(await readJson("terrain.json"));
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROME_PATH });
try {
  const page = await browser.newPage();
  await page.route(probePage, route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
  await page.goto(probePage);

  // The catalog's discovery client runs as usual. Fetch the search response from the Pages origin.
  const corsFetch: typeof fetch = async (input, options) => {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const result = await page.evaluate(async (url) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(25_000), credentials: "omit", cache: "no-store" });
      return { status: response.status, body: await response.text() };
    }, input instanceof Request ? input.url : input.toString());
    signal?.throwIfAborted();
    return new Response(result.body, { status: result.status });
  };
  const clients = createSourceClientFactory(corsFetch);
  const discovery = await Promise.allSettled([terrain.overview, ...terrain.sources].map(async source => {
    const [x, y] = source.probe;
    const assets = await clients(source.client, new URL(probePage)).assetsFor({ bounds: [x, y, x, y] });
    assert.ok(assets.length, "No probe asset");
    for (const asset of assets) add(source.name, asset.href, source.adapter.wholeFile ? "tiff" : "range");
  }));
  const failures = discovery.flatMap((result, index) => result.status === "fulfilled" ? [] : [
    `${[terrain.overview, ...terrain.sources][index].name} discovery: ${String(result.reason)}`,
  ]);

  for (const profile of scenarioProfiles) {
    for (const source of Object.values(profile.sources)) {
      if (source.kind === "url") add(profile.id, source.url, "file");
    }
  }
  add("NASA POWER climatology metadata", POWER_CLIMATOLOGY.catalogUrl, "json");
  add("NASA POWER climatology dimensions", POWER_CLIMATOLOGY.serviceUrl + "/multidimensionalInfo?f=json", "json");
  for (const variableName of ["T2M", "PRECTOTCORR_SUM"]) {
    const sample = new URL(POWER_CLIMATOLOGY.serviceUrl + "/exportImage");
    sample.search = new URLSearchParams({
      bbox: "0,50,1,51", bboxSR: "4326", imageSR: "4326", size: "1,1", adjustAspectRatio: "false",
      f: "image", format: "tiff", pixelType: "F32",
      mosaicRule: JSON.stringify({ multidimensionalDefinition: [{ variableName, dimensionName: "month", values: [1], isSlice: true }] }),
      renderingRule: JSON.stringify({ rasterFunction: "None" }),
    }).toString();
    add(`NASA POWER climatology ${variableName}`, sample.href, "tiff");
  }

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
            if (/^\s*<(?:!doctype html|html\b)/iu.test(body) || response.headers.get("content-type")?.includes("text/html")) {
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
  console.log(`Checked ${pending.length} endpoints and ${catalogIds.size} catalog datasets from ${origin}.`);
  assert.equal(failures.length, 0, `${failures.length} data accessibility failures`);
} finally {
  await browser.close();
}

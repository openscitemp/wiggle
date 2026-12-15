import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { record, text } from "../src/common/validation.ts";
import { parseDatasets } from "../src/data/dataset-manifest.ts";

const paths = process.argv.slice(2);
if (paths.length !== 3) {
  throw new Error("Usage: npm run build:datasets -- browser-library.json source-ledger.json browser-ledger.json");
}
const inputs = await Promise.all(paths.map(async path => {
  const bytes = await readFile(resolve(path));
  const value: unknown = JSON.parse(bytes.toString("utf8"));
  return { value: record(value, path), sha256: createHash("sha256").update(bytes).digest("hex") };
}));
const [library, provenance, browser] = inputs;
assert.ok(library && provenance && browser);
const datasets = parseDatasets(library.value);
assert.equal(datasets.length, library.value.dataset_count);

assert.ok(Array.isArray(provenance.value.entries));
const references = new Map(provenance.value.entries.map(value => {
  const entry = record(value, "Source ledger entry");
  return [text(entry.dataset_id, "Ledger dataset ID"), entry];
}));
const checks = record(browser.value.probes, "Browser source probes");
const selectedChecks: Record<string, unknown> = {};
for (const dataset of datasets) {
  assert.ok(references.has(dataset.id), "Missing development provenance for " + dataset.id);
  for (const source of dataset.source_locations) {
    for (const download of source.downloads) {
      assert.ok(download.url.startsWith("https://"));
      const probe = record(checks[download.url], "Browser endpoint proof");
      const expected = download.kind === "file" ? "readable_data" : "readable_directory";
      for (const context of ["page", "web_worker", "service_worker"]) {
        assert.equal(record(probe[context], "Browser context proof").status, expected);
      }
      selectedChecks[download.url] = probe;
    }
  }
}
const groups = Map.groupBy(datasets, dataset => dataset.categories[0]?.[0]);
const root = new URL("../", import.meta.url);
const manifestDirectory = new URL("manifests/datasets/", root);
const developmentDirectory = new URL("development/data-sources/", root);
await mkdir(manifestDirectory, { recursive: true });
await mkdir(developmentDirectory, { recursive: true });
const categories = [];
for (const [id, entries] of [...groups].sort(([a], [b]) => String(a).localeCompare(String(b)))) {
  assert.ok(id && /^[a-z]+$/u.test(id));
  categories.push({ id, name: id[0]?.toUpperCase() + id.slice(1), url: id + ".json", dataset_count: entries.length });
  await writeFile(new URL(id + ".json", manifestDirectory), JSON.stringify({
    schema_version: "1.0", datasets: entries,
  }, null, 2) + "\n");
}
await writeFile(new URL("index.json", manifestDirectory), JSON.stringify({
  schema_version: "1.0", name: "Public environmental datasets", dataset_count: datasets.length,
  categories, publications: library.value.publications,
  conventions: { version_match: record(library.value.conventions, "Source conventions").version_match },
}, null, 2) + "\n");

await writeFile(new URL("ledger.json", developmentDirectory), JSON.stringify({
  schema_version: "1.0",
  purpose: "Development provenance; not included in the application manifests or build.",
  inputs: inputs.map((input, index) => ({ file: paths[index]?.split("/").at(-1), sha256: input.sha256 })),
  reference_repository_url: provenance.value.reference_repository_url,
  reference_catalog_url: provenance.value.reference_catalog_url,
  dataset_count: datasets.length,
  entries: datasets.map(dataset => {
    const entry = references.get(dataset.id);
    return {
      dataset_id: dataset.id, reference_catalog_id: entry?.reference_catalog_id,
      reference_url: entry?.reference_url, reference_metadata_sha256: entry?.reference_metadata_sha256,
      catalog_occurrences: entry?.catalog_occurrences,
    };
  }),
  browser_checks: selectedChecks,
  exclusions: browser.value.decisions instanceof Array
    ? browser.value.decisions.filter(value => record(value, "Browser decision").decision === "not_selected")
    : [],
}, null, 2) + "\n");
console.log("Generated " + datasets.length + " datasets in " + categories.length + " category manifests.");

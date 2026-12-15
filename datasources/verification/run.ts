import { createHash } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { catalogChecks, readSubjectCatalogs, verifiedEntries } from "./catalog.ts";
import { openChromium } from "./chromium.ts";
import { probeCurl } from "./curl.ts";
import { verify } from "./verify.ts";

const root = new URL("../../", import.meta.url);
const parts = await readSubjectCatalogs();
const sources = parts.map(({ filename: name, sha256 }) => ({ name, sha256 }));
const sourceSha256 = sources.length === 1
  ? sources[0].sha256
  : createHash("sha256").update(JSON.stringify(sources)).digest("hex");
const catalog = { version: 2 as const, sourceSha256, entries: parts.flatMap(part => part.catalog.entries) };
const checks = catalogChecks(catalog);
const candidateDatasets = catalog.entries.filter(entry => entry.kind === "dataset").length;
console.log(`Checking ${checks.length} endpoints across ${candidateDatasets} candidate datasets.`);

const result = await verify(checks, probeCurl, openChromium);
const entries = verifiedEntries(catalog, result.successes);
const datasetCount = entries.filter(entry => entry.kind === "dataset").length;

console.log(`curl verified ${result.curlVerified}/${checks.length} endpoints in ${result.curlSeconds.toFixed(1)} s.`);
console.log(`Chromium verified ${result.chromiumVerified}/${result.chromiumAttempted} fallback endpoints.`);
console.log(`Admitted ${datasetCount}/${candidateDatasets} datasets in ${result.totalSeconds.toFixed(1)} s. ${result.failures.length} endpoints failed.`);
for (const failure of result.failures) console.error(JSON.stringify(failure));
if (!datasetCount) throw new Error("No datasets qualified for the build");

const dist = new URL("dist/", root);
await mkdir(dist, { recursive: true });
const temporary = new URL(`catalog.${process.pid}.tmp`, dist);
try {
  await writeFile(temporary, JSON.stringify({ ...catalog, entries }, null, 2) + "\n");
  await rename(temporary, new URL("catalog.json", dist));
} finally {
  await rm(temporary, { force: true });
}

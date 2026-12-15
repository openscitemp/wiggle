import { createHash } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { catalogChecks, parseCatalog, verifiedEntries } from "./catalog.ts";
import { openChromium } from "./chromium.ts";
import { probeCurl } from "./curl.ts";
import { verify } from "./verify.ts";

const root = new URL("../../", import.meta.url);
const source = await readFile(new URL("datasources/source-catalog.json", root));
const catalog = parseCatalog(source.toString("utf8"));
const sourceSha256 = createHash("sha256").update(source).digest("hex");
const checks = catalogChecks(catalog);
const candidateDatasets = catalog.entries.filter(entry => entry.kind === "dataset").length;
console.log(`Checking ${checks.length} endpoints across ${candidateDatasets} candidate datasets.`);

const { successes, ...diagnostics } = await verify(checks, probeCurl, openChromium);
const entries = verifiedEntries(catalog, successes);
const datasetCount = entries.filter(entry => entry.kind === "dataset").length;
const report = { sourceSha256, attempted: checks.length, verified: successes.size, candidateDatasets, datasetCount, ...diagnostics };

console.log(`curl verified ${report.curlVerified}/${report.attempted} endpoints in ${report.curlSeconds.toFixed(1)} s.`);
console.log(`Chromium verified ${report.chromiumVerified}/${report.chromiumAttempted} fallback endpoints.`);
console.log(`Admitted ${datasetCount}/${candidateDatasets} datasets in ${report.totalSeconds.toFixed(1)} s. ${report.failures.length} endpoints failed.`);

await writeFile(new URL("verification-report.json", root), JSON.stringify(report, null, 2) + "\n");
const temporary = new URL(`verified-catalog.${process.pid}.tmp`, root);
try {
  await writeFile(temporary, JSON.stringify({ version: catalog.version, sourceSha256, entries }, null, 2) + "\n");
  await rename(temporary, new URL("verified-catalog.json", root));
} finally {
  await rm(temporary, { force: true });
}
if (!datasetCount) {
  console.error("No datasets qualified for the build. See verification-report.json.");
  process.exitCode = 1;
}

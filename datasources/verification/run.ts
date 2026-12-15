import { createHash } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { catalogChecks, readSubjectCatalogs, verifiedEntries } from "./catalog.ts";
import { openChromium } from "./chromium.ts";
import { probeCurl } from "./curl.ts";
import { verify } from "./verify.ts";

const root = new URL("../../", import.meta.url);
const started = performance.now();
try {
  console.log("Reading subject catalogs from datasources/.");
  const parts = await readSubjectCatalogs();
  const sources = parts.map(({ filename: name, sha256 }) => ({ name, sha256 }));
  const sourceSha256 = sources.length === 1
    ? sources[0].sha256
    : createHash("sha256").update(JSON.stringify(sources)).digest("hex");
  const catalog = { version: 2 as const, sourceSha256, entries: parts.flatMap(part => part.catalog.entries) };
  const checks = catalogChecks(catalog);
  const candidateDatasets = catalog.entries.filter(entry => entry.kind === "dataset").length;
  console.log(`Loaded ${parts.length} subject catalogs (${sourceSha256}). Checking ${checks.length} unique endpoints across ${candidateDatasets} candidate datasets.`);

  const result = await verify(checks, probeCurl, openChromium, { progress: console.log });
  const entries = verifiedEntries(catalog, result.successes);
  const datasetCount = entries.filter(entry => entry.kind === "dataset").length;

  console.log(`Admitted ${datasetCount}/${candidateDatasets} datasets after ${result.totalSeconds.toFixed(1)} s of verification. ${result.failures.length} endpoints failed.`);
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
  console.log(`Wrote dist/catalog.json in ${((performance.now() - started) / 1000).toFixed(1)} s total.`);
} catch (error) {
  console.error(`Verification failed after ${((performance.now() - started) / 1000).toFixed(1)} s.`, error);
  process.exitCode = 1;
}

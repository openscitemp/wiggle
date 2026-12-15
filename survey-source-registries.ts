import assert from "node:assert/strict";
import { rename, writeFile } from "node:fs/promises";

const fdsnUrl = "https://www.fdsn.org/ws/datacenters/1/query";
const odisUrl = "https://catalogue.odis.org/odis-arch-records";

interface SeismicRegistry {
  version: number;
  datacenters: {
    name: string;
    fullName: string;
    website: string;
    repositories: { name: string; services: { name: string; url: string }[] }[];
  }[];
}

interface OceanSource {
  id: number;
  ds_name_english: string;
  ds_url: string;
  odis_arch_url: string;
  odis_arch_type: string;
}

async function readRegistry(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  assert.ok(response.ok, `Registry returned HTTP ${response.status}: ${url}`);
  return await response.json();
}

function text(value: unknown): string {
  assert.ok(typeof value === "string" && value.trim(), "Expected a registry field.");
  return value;
}

function address(value: unknown, protocols = ["https:", "http:"]): string {
  const link = text(value);
  const url = new URL(link);
  assert.ok(protocols.includes(url.protocol) && !url.username && !url.password, "Expected a public registry link.");
  return link;
}

const [seismic, ocean] = await Promise.all([readRegistry(fdsnUrl), readRegistry(odisUrl)]);
const { version, datacenters } = seismic as SeismicRegistry;
assert.equal(version, 1);
assert.ok(Array.isArray(datacenters) && datacenters.length);
const oceanSources = ocean as OceanSource[];
assert.ok(Array.isArray(oceanSources) && oceanSources.length);

const seismicRecords = datacenters.map(center => ({
  id: text(center.name),
  institution: text(center.fullName?.trim() || center.name),
  website: address(center.website),
  repositories: center.repositories.map(repository => ({
    name: text(repository.name),
    services: repository.services.map(service => ({
      name: text(service.name),
      url: address(service.url, ["https:", "http:", "seedlink:"]),
    })),
  })),
}));
const oceanRecords = oceanSources.map(source => {
  assert.ok(Number.isSafeInteger(source.id) && source.id > 0, "Expected an ODIS record ID.");
  return {
    id: source.id,
    name: text(source.ds_name_english),
    website: address(source.ds_url),
    metadata: { type: text(source.odis_arch_type), url: address(source.odis_arch_url) },
  };
});
for (const records of [seismicRecords, oceanRecords]) {
  assert.equal(new Set(records.map(record => record.id)).size, records.length, "Duplicate registry ID.");
}

const snapshot = {
  fdsn: { source: fdsnUrl, records: seismicRecords.toSorted((a, b) => a.id.localeCompare(b.id, "en")) },
  odisArch: { source: odisUrl, records: oceanRecords.toSorted((a, b) => a.id - b.id) },
};
const output = new URL("./source-registries.json", import.meta.url);
const temporary = new URL(`./source-registries.${process.pid}.tmp`, import.meta.url);
await writeFile(temporary, JSON.stringify(snapshot, null, 2) + "\n");
await rename(temporary, output);
console.log(`Recorded ${seismicRecords.length} FDSN data centers and ${oceanRecords.length} ODIS-Arch sources.`);

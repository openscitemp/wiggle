import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { parseCatalog } from "../.github/data-verification/catalog.ts";

type Catalog = ReturnType<typeof parseCatalog>;
export type Entry = Catalog["entries"][number];

export const catalogDirectory = new URL("./", import.meta.url);
const catalogSuffix = ".catalog.json";
const subjects = new Map([
  ["rivers", "hydrology"],
  ["tectonics", "solid-earth"],
  ["ice", "cryosphere"],
  ["sediment", "marine-geology"],
]);
const oceanSubjects = new Map([
  ["air-sea exchange", "air-sea-exchange"],
  ["bathymetry", "ocean-bathymetry"],
  ["biogeochemistry", "ocean-biogeochemistry"],
  ["carbon", "ocean-biogeochemistry"],
  ["geology", "marine-geology"],
  ["marine regions", "marine-regions"],
  ["optics", "ocean-biogeochemistry"],
  ["satellite", "ocean-biogeochemistry"],
  ["tracer", "ocean-biogeochemistry"],
  ["woa18", "ocean-climatology"],
  ["woa23", "ocean-climatology"],
]);

export function subjectFile(entry: { id: string; categories?: readonly (readonly string[])[] }): string {
  const [primary, topic] = entry.categories?.[0] ?? [];
  assert(typeof primary === "string" && primary.trim(), `Missing primary category for ${entry.id}`);
  const subject = primary === "ocean"
    ? oceanSubjects.get(topic) ?? "ocean-observations"
    : subjects.get(primary) ?? primary;
  const name = subject.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  assert(name, `Invalid primary category for ${entry.id}`);
  return name + catalogSuffix;
}

export async function readSubjectCatalogs() {
  const directory = await readdir(catalogDirectory, { withFileTypes: true });
  const filenames = directory.filter(item => item.isFile() && item.name.endsWith(catalogSuffix))
    .map(item => item.name).sort();
  assert(filenames.length, "No subject catalogs found");
  const catalogs = await Promise.all(filenames.map(async filename => ({
    filename,
    catalog: parseCatalog(await readFile(new URL(filename, catalogDirectory), "utf8")),
  })));
  const ids = new Set<string>();
  for (const { filename, catalog } of catalogs) {
    for (const { id } of catalog.entries) {
      assert(!ids.has(id), `Duplicate dataset or model ID across subject catalogs: ${id} in ${filename}`);
      ids.add(id);
    }
  }
  return catalogs;
}

export async function readSourceCatalog(): Promise<Buffer> {
  const catalogs = await readSubjectCatalogs();
  const entries = catalogs.flatMap(({ catalog }) => catalog.entries);
  return Buffer.from(formatCatalog(entries));
}

export function formatCatalog(entries: readonly Entry[]): string {
  return '{"version":2,"entries":[\n' + entries.map(entry => JSON.stringify(entry)).join(",\n") + "\n]}\n";
}

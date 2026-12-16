import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { limits, type Probe } from "./probe.ts";

type Resource = {
  readonly kind: "file" | "directory" | "service";
  readonly url: string;
  readonly probes?: readonly Probe[];
  readonly verificationGroup?: string;
  readonly canonicalProbe?: Probe;
};
type ModelProfile = {
  readonly bindings: Readonly<Record<string, { readonly dataset: string }>>;
};
export type Entry =
  | {
      readonly kind: "dataset";
      readonly id: string;
      readonly resources: readonly Resource[];
    }
  | {
      readonly kind: "model";
      readonly id: string;
      readonly profiles: readonly ModelProfile[];
    };
type Catalog = { readonly version: 2; readonly entries: readonly Entry[] };
export type Check = Probe & { readonly datasets: ReadonlySet<string> };
type VerificationGroup = {
  readonly probe: Probe;
  readonly origin: string;
  members: number;
};

function record(value: unknown, path: string): Record<string, unknown> {
  assert(
    value && typeof value === "object" && !Array.isArray(value),
    `Expected an object at ${path}`,
  );
  return value as Record<string, unknown>;
}

function publicUrl(value: unknown, path: string): void {
  const url = typeof value === "string" ? URL.parse(value) : null;
  assert(
    url?.protocol === "https:" && !url.username && !url.password,
    `Expected anonymous HTTPS at ${path}`,
  );
}

function validateProbe(value: unknown, path: string): void {
  const { kind, url } = record(value, path);
  assert(
    typeof kind === "string" && Object.hasOwn(limits, kind),
    `Unknown probe kind at ${path}`,
  );
  publicUrl(url, path);
}

function validateProfiles(profiles: unknown, id: string): void {
  assert(Array.isArray(profiles), `Expected model profiles for ${id}`);
  for (const profile of profiles) {
    const bindings = record(record(profile, id).bindings, `${id}.bindings`);
    for (const binding of Object.values(bindings)) {
      const { dataset } = record(binding, `${id}.binding`);
      assert(
        typeof dataset === "string" && dataset,
        `Missing dataset binding for ${id}`,
      );
    }
  }
}

function validateResource(value: unknown, id: string): void {
  const { kind, url, probes, verificationGroup, canonicalProbe } = record(
    value,
    `${id}.resource`,
  );
  assert(
    kind === "file" || kind === "directory" || kind === "service",
    `Unknown resource kind for ${id}`,
  );
  publicUrl(url, `${id}.resource`);
  assert(
    probes === undefined || Array.isArray(probes),
    `Invalid probes for ${id}`,
  );
  if (kind === "service")
    assert(probes?.length, `Expected explicit service probes for ${id}`);
  const checks = probes ?? [];
  for (const probe of checks) validateProbe(probe, `${id}.probe`);
  validateGroup(verificationGroup, canonicalProbe, checks.length, id);
}

function validateGroup(
  group: unknown,
  canonicalProbe: unknown,
  probes: number,
  id: string,
): void {
  if (group !== undefined) {
    assert(
      typeof group === "string" && group && group === group.trim(),
      `Invalid verificationGroup for ${id}`,
    );
    assert(probes <= 1, `Expected one probe for grouped resource in ${id}`);
  }
  if (canonicalProbe !== undefined) {
    assert(group, `canonicalProbe requires a verificationGroup for ${id}`);
    validateProbe(canonicalProbe, `${id}.canonicalProbe`);
  }
}

function validateEntries(entries: readonly unknown[]): void {
  const ids = new Set<string>();
  for (const [index, value] of entries.entries()) {
    const entry = record(value, `entries[${index}]`);
    const { id } = entry;
    assert(
      typeof id === "string" && id.trim() && !ids.has(id),
      `Missing or duplicate entry ID at entries[${index}]`,
    );
    ids.add(id);
    if (entry.kind === "model") {
      validateProfiles(entry.profiles, id);
      continue;
    }

    assert(
      entry.kind === "dataset" &&
        Array.isArray(entry.resources) &&
        entry.resources.length,
      `Expected dataset resources for ${id}`,
    );
    for (const resource of entry.resources) validateResource(resource, id);
  }
}

export function parseCatalog(source: string): Catalog {
  const catalog = record(JSON.parse(source), "catalog");
  assert(
    catalog.version === 2 && Array.isArray(catalog.entries),
    "Expected a version 2 catalog with entries",
  );
  validateEntries(catalog.entries);
  return catalog as unknown as Catalog;
}

function resourceProbes({ kind, url, probes }: Resource): readonly Probe[] {
  if (probes?.length) return probes;
  assert(kind !== "service", `Expected explicit probes for ${url}`);
  return [{ kind, url }];
}

export function probeKey({ kind, url }: Probe): string {
  return `${kind} ${url}`;
}

function verificationProbes(
  resource: Resource,
  groups: ReadonlyMap<string, VerificationGroup>,
): readonly Probe[] {
  if (!resource.verificationGroup) return resourceProbes(resource);
  const group = groups.get(resource.verificationGroup);
  assert(
    group,
    `Missing canonical probe for verification group ${resource.verificationGroup}`,
  );
  return [group.probe];
}

function canonicalGroups(catalog: Catalog) {
  const groups = new Map<string, VerificationGroup>();
  for (const entry of catalog.entries) {
    if (entry.kind !== "dataset") continue;
    for (const resource of entry.resources) {
      const { canonicalProbe, verificationGroup } = resource;
      if (!canonicalProbe) continue;
      assert(
        verificationGroup && !groups.has(verificationGroup),
        `Duplicate canonical probe for verification group ${verificationGroup}`,
      );
      const [declared] = resourceProbes(resource);
      assert(
        declared && probeKey(canonicalProbe) === probeKey(declared),
        `Canonical probe must match the resource probe for ${entry.id} in verification group ${verificationGroup}`,
      );
      groups.set(verificationGroup, {
        probe: canonicalProbe,
        origin: new URL(canonicalProbe.url).origin,
        members: 0,
      });
    }
  }

  return groups;
}

function trackMember(
  resource: Resource,
  datasetId: string,
  groups: ReadonlyMap<string, VerificationGroup>,
): void {
  if (!resource.verificationGroup) return;
  const group = groups.get(resource.verificationGroup);
  const [member] = resourceProbes(resource);
  assert(
    group &&
      member &&
      member.kind === group.probe.kind &&
      new URL(member.url).origin === group.origin,
    `Probe kind or origin differs for ${datasetId} in verification group ${resource.verificationGroup}`,
  );
  group.members++;
}

export function planVerification(catalog: Catalog) {
  const groups = canonicalGroups(catalog);
  const checks = new Map<string, Probe & { datasets: Set<string> }>();
  const directChecks = new Set<string>();
  for (const entry of catalog.entries) {
    if (entry.kind !== "dataset") continue;
    for (const resource of entry.resources) {
      const probes = verificationProbes(resource, groups);
      trackMember(resource, entry.id, groups);
      for (const probe of probes) {
        const key = probeKey(probe);
        if (!resource.verificationGroup) directChecks.add(key);
        const existing = checks.get(key);
        if (existing) existing.datasets.add(entry.id);
        else checks.set(key, { ...probe, datasets: new Set([entry.id]) });
      }
    }
  }
  assert(checks.size, "Catalog contains no dataset probes");
  return {
    checks: [...checks.values()],
    groups,
    directCheckCount: directChecks.size,
  };
}

export function verifiedEntries(
  catalog: Catalog,
  successes: ReadonlySet<string>,
  groups: ReadonlyMap<string, VerificationGroup>,
): readonly Entry[] {
  const datasets = new Map<string, Extract<Entry, { kind: "dataset" }>>();
  for (const entry of catalog.entries) {
    if (entry.kind !== "dataset") continue;
    const resources = entry.resources.filter((resource) =>
      verificationProbes(resource, groups).every((probe) =>
        successes.has(probeKey(probe)),
      ),
    );
    if (resources.length) datasets.set(entry.id, { ...entry, resources });
  }
  return catalog.entries.flatMap((entry): Entry[] => {
    if (entry.kind === "model") {
      const profiles = entry.profiles.filter((profile) =>
        Object.values(profile.bindings).every((binding) =>
          datasets.has(binding.dataset),
        ),
      );
      return [{ ...entry, profiles }];
    }
    const dataset = datasets.get(entry.id);
    return dataset ? [dataset] : [];
  });
}

export const catalogDirectory = new URL("../", import.meta.url);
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

export function subjectFile(entry: {
  id: string;
  categories?: readonly (readonly string[])[];
}): string {
  const [primary, topic] = entry.categories?.[0] ?? [];
  assert(
    typeof primary === "string" && primary.trim(),
    `Missing primary category for ${entry.id}`,
  );
  const subject =
    primary === "ocean"
      ? (oceanSubjects.get(topic ?? "") ?? "ocean-observations")
      : (subjects.get(primary) ?? primary);
  const name = subject
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  assert(name, `Invalid primary category for ${entry.id}`);
  return name + catalogSuffix;
}

export async function readSubjectCatalogs(location = catalogDirectory) {
  const directory = await readdir(location, { withFileTypes: true });
  const filenames = directory
    .filter((item) => item.isFile() && item.name.endsWith(catalogSuffix))
    .map((item) => item.name)
    .sort();
  assert(filenames.length, "No subject catalogs found");
  const catalogs = await Promise.all(
    filenames.map(async (filename) => {
      const source = await readFile(
        new URL(encodeURIComponent(filename), location),
      );
      try {
        return {
          filename,
          catalog: parseCatalog(source.toString("utf8")),
          sha256: createHash("sha256").update(source).digest("hex"),
        };
      } catch (cause) {
        throw new Error(`Invalid catalog file ${filename}`, { cause });
      }
    }),
  );
  const owners = new Map<string, string>();
  for (const { filename, catalog } of catalogs) {
    for (const { id } of catalog.entries) {
      const owner = owners.get(id);
      assert(!owner, `Duplicate catalog ID ${id} in ${owner} and ${filename}`);
      owners.set(id, filename);
    }
  }
  return catalogs;
}

export function sourceCatalogDigest(
  parts: readonly { filename: string; sha256: string }[],
): string {
  const sources = parts.map(({ filename: name, sha256 }) => ({ name, sha256 }));
  const [first] = sources;
  return sources.length === 1 && first
    ? first.sha256
    : createHash("sha256").update(JSON.stringify(sources)).digest("hex");
}

export function formatCatalog(entries: readonly Entry[]): string {
  return (
    '{"version":2,"entries":[\n' +
    entries.map((entry) => JSON.stringify(entry)).join(",\n") +
    "\n]}\n"
  );
}

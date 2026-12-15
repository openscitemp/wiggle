import assert from "node:assert/strict";
import { limits, type Probe } from "./probe.ts";

type Resource = {
  readonly kind: "file" | "directory" | "service";
  readonly url: string;
  readonly probes?: readonly Probe[];
};
type ModelProfile = { readonly bindings: Readonly<Record<string, { readonly dataset: string }>> };
type Entry =
  | { readonly kind: "dataset"; readonly id: string; readonly resources: readonly Resource[] }
  | { readonly kind: "model"; readonly id: string; readonly profiles: readonly ModelProfile[] };
type Catalog = { readonly version: 2; readonly entries: readonly Entry[] };
export type Check = Probe & { readonly datasets: ReadonlySet<string> };

function record(value: unknown, path: string): Record<string, unknown> {
  assert(value && typeof value === "object" && !Array.isArray(value), `Expected an object at ${path}`);
  return value as Record<string, unknown>;
}

function publicUrl(value: unknown, path: string): void {
  const url = typeof value === "string" ? URL.parse(value) : null;
  assert(url?.protocol === "https:" && !url.username && !url.password, `Expected anonymous HTTPS at ${path}`);
}

export function parseCatalog(source: string): Catalog {
  const catalog = record(JSON.parse(source), "catalog");
  assert(catalog.version === 2 && Array.isArray(catalog.entries), "Expected a version 2 catalog with entries");
  const ids = new Set<string>();
  for (const [index, value] of catalog.entries.entries()) {
    const entry = record(value, `entries[${index}]`);
    const { id } = entry;
    assert(typeof id === "string" && id.trim() && !ids.has(id), `Missing or duplicate entry ID at entries[${index}]`);
    ids.add(id);
    if (entry.kind === "model") {
      assert(Array.isArray(entry.profiles), `Expected model profiles for ${id}`);
      for (const profile of entry.profiles) {
        const bindings = record(record(profile, id).bindings, `${id}.bindings`);
        for (const binding of Object.values(bindings)) {
          const { dataset } = record(binding, `${id}.binding`);
          assert(typeof dataset === "string" && dataset, `Missing dataset binding for ${id}`);
        }
      }
      continue;
    }

    assert(entry.kind === "dataset" && Array.isArray(entry.resources) && entry.resources.length, `Expected dataset resources for ${id}`);
    for (const value of entry.resources) {
      const { kind, url, probes } = record(value, `${id}.resource`);
      assert(kind === "file" || kind === "directory" || kind === "service", `Unknown resource kind for ${id}`);
      publicUrl(url, `${id}.resource`);
      assert(probes === undefined || Array.isArray(probes), `Invalid probes for ${id}`);
      if (kind === "service") assert(probes?.length, `Expected explicit service probes for ${id}`);
      for (const value of probes ?? []) {
        const { kind, url } = record(value, `${id}.probe`);
        assert(typeof kind === "string" && Object.hasOwn(limits, kind), `Unknown probe kind for ${id}`);
        publicUrl(url, `${id}.probe`);
      }
    }
  }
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

export function catalogChecks(catalog: Catalog): readonly Check[] {
  const checks = new Map<string, Probe & { datasets: Set<string> }>();
  for (const entry of catalog.entries) {
    if (entry.kind !== "dataset") continue;
    for (const resource of entry.resources) {
      for (const probe of resourceProbes(resource)) {
        const key = probeKey(probe);
        const existing = checks.get(key);
        if (existing) existing.datasets.add(entry.id);
        else checks.set(key, { ...probe, datasets: new Set([entry.id]) });
      }
    }
  }
  assert(checks.size, "Catalog contains no dataset probes");
  return [...checks.values()];
}

export function verifiedEntries(catalog: Catalog, successes: ReadonlySet<string>): readonly Entry[] {
  const datasets = new Map<string, Extract<Entry, { kind: "dataset" }>>();
  for (const entry of catalog.entries) {
    if (entry.kind !== "dataset") continue;
    const resources = entry.resources.filter(resource => resourceProbes(resource).every(probe => successes.has(probeKey(probe))));
    if (resources.length) datasets.set(entry.id, { ...entry, resources });
  }
  return catalog.entries.flatMap((entry): Entry[] => {
    if (entry.kind === "model") {
      const profiles = entry.profiles.filter(profile => Object.values(profile.bindings).every(binding => datasets.has(binding.dataset)));
      return [{ ...entry, profiles }];
    }
    const dataset = datasets.get(entry.id);
    return dataset ? [dataset] : [];
  });
}

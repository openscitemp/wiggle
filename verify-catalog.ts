import type { Probe } from "./access-probe.ts";

export interface CandidateResource {
  readonly url: string;
  readonly kind: "file" | "directory" | "service";
  readonly probes?: readonly Probe[];
}
type Bindings = Readonly<Record<string, { readonly dataset: string }>>;
interface CandidateProfile {
  readonly bindings: Bindings;
}
export type CandidateEntry =
  | { readonly id: string; readonly kind: "dataset"; readonly resources: readonly CandidateResource[] }
  | { readonly id: string; readonly kind: "model"; readonly profiles: readonly CandidateProfile[] };

export function resourceProbes(resource: CandidateResource): readonly Probe[] {
  if (resource.probes?.length) return resource.probes;
  if (resource.kind === "file" || resource.kind === "directory") return [{ kind: resource.kind, url: resource.url }];
  throw new Error("A service needs explicit probes: " + resource.url);
}

export function probeKey(probe: Probe): string {
  return probe.kind + " " + probe.url;
}

export function verifiedEntries(entries: readonly CandidateEntry[], successes: ReadonlySet<string>): readonly CandidateEntry[] {
  const datasets = new Map<string, CandidateEntry>();
  for (const entry of entries) {
    if (entry.kind !== "dataset") continue;
    const resources = entry.resources.filter(resource => resourceProbes(resource).every(probe => successes.has(probeKey(probe))));
    if (resources.length) datasets.set(entry.id, { ...entry, resources });
  }
  return entries.flatMap((entry): CandidateEntry[] => {
    if (entry.kind === "dataset") {
      const verified = datasets.get(entry.id);
      return verified ? [verified] : [];
    }
    return [{ ...entry, profiles: entry.profiles.filter(profile =>
      Object.values(profile.bindings).every(binding => datasets.has(binding.dataset))) }];
  });
}

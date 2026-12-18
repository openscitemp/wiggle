import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import type { DeepReadonly } from "ts-essentials";
import {
    declaredResourceRoutes,
    sourceCatalogSchema,
    validateCatalog,
    type SourceCatalog,
} from "../../src/data/catalog/index.ts";
import { downloadExtension } from "../../src/common/download-format.ts";
import type { Probe } from "./probe.ts";

type Catalog = DeepReadonly<SourceCatalog>;
export type Entry = Catalog["entries"][number];
type Resource = Extract<Entry, { kind: "dataset" }>["resources"][number];
export type Check = Probe & { readonly datasets: ReadonlySet<string> };
type VerificationGroup = {
    readonly probe: Probe;
    readonly origin: string;
    members: number;
};

export function parseCatalog(source: string): Catalog {
    const catalog: unknown = JSON.parse(source);
    validateCatalog(sourceCatalogSchema, catalog);
    const ids = new Set<string>();

    for (const { id } of catalog.entries) {
        assert(!ids.has(id), `Duplicate entry ID ${id}`);
        ids.add(id);
    }

    return catalog;
}

function candidateRoutes(resource: Resource) {
    const routes = declaredResourceRoutes(resource);
    if (resource.verificationGroup)
        return resource.probes?.length
            ? routes.filter(({ probeIndex }) => probeIndex !== undefined)
            : routes;

    const primaryUrl = new URL(resource.url).href;
    const stricterPrimary =
        resource.kind === "file" &&
        resource.probes?.some(
            ({ kind, url }) =>
                (kind === "range" || kind === "tiff") &&
                new URL(url).href === primaryUrl,
        );

    return stricterPrimary
        ? routes.filter(({ probeIndex }) => probeIndex !== undefined)
        : routes;
}

function resourceProbes(resource: Resource): readonly Probe[] {
    return candidateRoutes(resource).map(({ kind, url }) => ({ kind, url }));
}

function decoderEligibleResource(resource: Resource): Resource | undefined {
    const original = candidateRoutes(resource);
    const eligible = original.filter((probe) =>
        downloadExtension(resource, probe),
    );

    if (!eligible.length) return;
    if (eligible.length === original.length) return resource;
    const kept = new Set(eligible.map(({ probeIndex }) => probeIndex));
    const probes = resource.probes?.filter((_, index) => kept.has(index)) ?? [];
    if (resource.kind === "file" && !downloadExtension(resource, resource))
        return { ...resource, kind: "service", probes };

    return { ...resource, probes };
}

export function decoderEligibleEntries(
    entries: readonly Entry[],
): readonly Entry[] {
    const eligible = entries.flatMap((entry): Entry[] => {
        if (entry.kind === "model") return [entry];
        const resources = entry.resources
            .map(decoderEligibleResource)
            .filter((resource) => resource !== undefined);

        return resources.length ? [{ ...entry, resources }] : [];
    });

    const canonicals = new Set(
        canonicalGroups({ version: 2, entries: eligible }).keys(),
    );

    return eligible.map((entry) => {
        if (entry.kind === "model") return entry;
        const resources = entry.resources.map((resource) => {
            const group = resource.verificationGroup;
            if (!group || canonicals.has(group)) return resource;
            const [canonicalProbe] = resourceProbes(resource);
            assert(canonicalProbe);
            canonicals.add(group);

            return { ...resource, canonicalProbe };
        });

        return { ...entry, resources };
    });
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
                else
                    checks.set(key, {
                        ...probe,
                        datasets: new Set([entry.id]),
                    });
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
            assert(
                !owner,
                `Duplicate catalog ID ${id} in ${owner} and ${filename}`,
            );
            owners.set(id, filename);
        }
    }

    return catalogs;
}

export function sourceCatalogDigest(
    parts: readonly { filename: string; sha256: string }[],
): string {
    const sources = parts.map(({ filename: name, sha256 }) => ({
        name,
        sha256,
    }));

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

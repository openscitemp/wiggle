import { validateCatalog, verifiedCatalogSchema } from "./catalog-schema.ts";

type ObjectRecord = Readonly<Record<string, unknown>>;
type ProbeKind = "file" | "directory" | "json" | "range" | "tiff";
export type Probe = Readonly<{ kind: ProbeKind; url: string }>;
export type Resource = ObjectRecord &
    Readonly<{
        kind: "file" | "directory" | "service";
        url: string;
        formats: readonly string[];
        provider: string;
        references: readonly string[];
        metadata?: ObjectRecord;
        probes?: readonly Probe[];
        verificationGroup?: string;
        canonicalProbe?: Probe;
    }>;
type Identity = ObjectRecord &
    Readonly<{
        id: string;
        name: string;
        categories: readonly (readonly string[])[];
    }>;
type Binding = ObjectRecord & Readonly<{ dataset: string }>;
type Profile = ObjectRecord &
    Readonly<{ id: string; bindings: Readonly<Record<string, Binding>> }>;
export type Dataset = Identity &
    Readonly<{ kind: "dataset"; resources: readonly Resource[] }>;
export type Model = Identity &
    Readonly<{
        kind: "model";
        profiles: readonly Profile[];
        inputs: readonly (ObjectRecord & Readonly<{ id: string }>)[];
        outputs: readonly ObjectRecord[];
        parameters: readonly ObjectRecord[];
    }>;
export type CatalogEntry = Dataset | Model;
export type CatalogSummary = Readonly<{
    sourceSha256: string;
    datasets: number;
    models: number;
    resources: number;
}>;
export type EntrySummary = Readonly<
    Pick<CatalogEntry, "id" | "name" | "kind" | "categories">
>;
export type Catalog = Readonly<{
    summary: CatalogSummary;
    entries: readonly CatalogEntry[];
    byId: ReadonlyMap<string, CatalogEntry>;
}>;

function requireValue(condition: unknown, at: string): asserts condition {
    if (!condition) throw new TypeError(`Invalid catalog metadata at ${at}`);
}

function validateModelInputs(model: Model): void {
    const inputs = new Set(model.inputs.map(({ id }) => id));
    requireValue(
        inputs.size === model.inputs.length,
        `${model.id}.inputs (duplicated input)`,
    );

    for (const profile of model.profiles) {
        const bindings = Object.keys(profile.bindings);
        requireValue(
            bindings.length === inputs.size &&
                bindings.every((input) => inputs.has(input)),
            `${model.id}.${profile.id}.bindings (expected declared inputs)`,
        );
    }
}

function checkBindings(
    models: readonly Model[],
    byId: ReadonlyMap<string, CatalogEntry>,
): void {
    for (const model of models) {
        for (const profile of model.profiles) {
            for (const { dataset } of Object.values(profile.bindings)) {
                requireValue(
                    byId.get(dataset)?.kind === "dataset",
                    `${model.id}.${profile.id}.bindings (${dataset})`,
                );
            }
        }
    }
}

export function parseCatalog(value: unknown): Catalog {
    validateCatalog(verifiedCatalogSchema, value);
    const { entries, sourceSha256 } = value as {
        entries: readonly CatalogEntry[];
        sourceSha256: string;
    };

    const byId = new Map<string, CatalogEntry>();
    const models: Model[] = [];
    let datasets = 0;
    let resources = 0;

    for (const entry of entries) {
        requireValue(!byId.has(entry.id), `${entry.id}.id (duplicate)`);

        if (entry.kind === "dataset") {
            datasets++;
            resources += entry.resources.length;
        } else {
            validateModelInputs(entry);
            models.push(entry);
        }

        byId.set(entry.id, entry);
    }

    requireValue(datasets > 0, "entries (empty dataset catalog)");
    checkBindings(models, byId);

    return {
        summary: { sourceSha256, datasets, models: models.length, resources },
        entries,
        byId,
    };
}

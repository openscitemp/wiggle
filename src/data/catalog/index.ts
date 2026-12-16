import * as v from "valibot";

export const catalogLimit = 32 * 1024 * 1024;

const nonblank = v.pipe(
    v.string(),
    v.check((value) => !!value.trim()),
);

const url = v.pipe(
    v.string("Expected anonymous HTTPS"),
    v.check((value) => {
        const address = URL.parse(value);

        return (
            address?.protocol === "https:" &&
            !address.username &&
            !address.password
        );
    }, "Expected anonymous HTTPS"),
);

const probe = v.looseObject({
    kind: v.picklist(
        ["file", "directory", "json", "range", "tiff"],
        "Unknown probe kind",
    ),
    url,
});

const resourceFields = {
    kind: v.picklist(["file", "directory", "service"]),
    url,
    probes: v.exactOptional(v.array(probe)),
    verificationGroup: v.exactOptional(
        v.pipe(
            v.string(),
            v.check(
                (value) => !!value && value === value.trim(),
                "Invalid verificationGroup",
            ),
        ),
    ),
    canonicalProbe: v.exactOptional(probe),
};

function resourceSchema<T extends v.ObjectEntries>(extra: T) {
    return v.pipe(
        v.looseObject({ ...extra, ...resourceFields }),
        v.check(
            ({ kind, probes }) => kind !== "service" || !!probes?.length,
            "Expected explicit service probes",
        ),
        v.check(
            ({ verificationGroup, probes }) =>
                !verificationGroup || (probes?.length ?? 0) <= 1,
            "Expected one probe for grouped resource",
        ),
        v.check(
            ({ verificationGroup, canonicalProbe }) =>
                !canonicalProbe || !!verificationGroup,
            "canonicalProbe requires a verificationGroup",
        ),
    );
}

const sourceResource = resourceSchema({});

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

const verifiedResource = resourceSchema({
    formats: v.array(nonblank),
    provider: nonblank,
    references: v.array(url),
    metadata: v.exactOptional(v.custom<ObjectRecord>(isRecord)),
});

function bindingMap<T extends v.GenericSchema>(binding: T) {
    return v.custom<Record<string, v.InferInput<T>>>(
        (value) =>
            isRecord(value) &&
            Object.values(value).every((item) => v.is(binding, item)),
        "Invalid dataset binding",
    );
}

const sourceProfile = v.looseObject({
    bindings: bindingMap(
        v.looseObject({ dataset: v.pipe(v.string(), v.nonEmpty()) }),
    ),
});

const verifiedProfile = v.looseObject({
    id: nonblank,
    bindings: bindingMap(v.looseObject({ dataset: nonblank })),
});

const sourceDataset = v.looseObject({
    kind: v.literal("dataset"),
    id: nonblank,
    resources: v.pipe(v.array(sourceResource), v.nonEmpty()),
});

const sourceModel = v.looseObject({
    kind: v.literal("model"),
    id: nonblank,
    profiles: v.array(sourceProfile),
});

const verifiedIdentity = {
    id: nonblank,
    name: nonblank,
    categories: v.array(v.array(nonblank)),
};

const field = v.looseObject({ id: nonblank });
const verifiedDataset = v.looseObject({
    ...verifiedIdentity,
    kind: v.literal("dataset"),
    resources: v.pipe(v.array(verifiedResource), v.nonEmpty()),
});

const verifiedModel = v.looseObject({
    ...verifiedIdentity,
    kind: v.literal("model"),
    profiles: v.array(verifiedProfile),
    inputs: v.array(field),
    outputs: v.array(field),
    parameters: v.array(field),
});

export const sourceCatalogSchema = v.looseObject({
    version: v.literal(2),
    entries: v.array(v.variant("kind", [sourceDataset, sourceModel])),
});
const verifiedCatalogSchema = v.looseObject({
    version: v.literal(2),
    sourceSha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
    entries: v.array(v.variant("kind", [verifiedDataset, verifiedModel])),
});

export type SourceCatalog = v.InferInput<typeof sourceCatalogSchema>;

export function validateCatalog<T extends v.GenericSchema>(
    schema: T,
    value: unknown,
): asserts value is v.InferInput<T> {
    // Preserve the original object, including provider-specific keys.
    const result = v.safeParse(schema, value, { abortEarly: true });
    if (result.success) return;
    const [issue] = result.issues;
    const path = (issue.path ?? [])
        .map(({ key }, index) =>
            typeof key === "number"
                ? `[${key}]`
                : `${index ? "." : ""}${String(key)}`,
        )
        .join("");

    throw new TypeError(
        `Invalid catalog metadata at ${path || "catalog"}: ${issue.message}`,
    );
}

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

export function declaredResourceRoutes({
    kind,
    url,
    probes,
}: Pick<Resource, "kind" | "url" | "probes">) {
    const routes: Array<Probe & { probeIndex: number | undefined }> = (
        probes ?? []
    ).map((probe, probeIndex) => ({ ...probe, probeIndex }));

    if (kind === "file" || (kind === "directory" && !routes.length))
        routes.unshift({ kind, url, probeIndex: undefined });

    return routes;
}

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

export function parseVerifiedCatalog(value: unknown): Catalog {
    validateCatalog(verifiedCatalogSchema, value);
    const { entries, sourceSha256 } = value;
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

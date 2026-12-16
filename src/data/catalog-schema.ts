import * as v from "valibot";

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
    probes: v.optional(v.array(probe)),
    verificationGroup: v.optional(
        v.pipe(
            v.string(),
            v.check(
                (value) => !!value && value === value.trim(),
                "Invalid verificationGroup",
            ),
        ),
    ),
    canonicalProbe: v.optional(probe),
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
    metadata: v.optional(v.custom(isRecord)),
});

function bindingMap(binding: v.GenericSchema) {
    return v.custom<Record<string, unknown>>(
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
export const verifiedCatalogSchema = v.looseObject({
    version: v.literal(2),
    sourceSha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
    entries: v.array(v.variant("kind", [verifiedDataset, verifiedModel])),
});

export function validateCatalog(schema: v.GenericSchema, value: unknown): void {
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

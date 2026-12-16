import { DataError } from "../protocol.ts";

/** @public */
export type CoverageAxis =
    | Readonly<{ values: readonly (number | string)[] }>
    | Readonly<{ start: number; stop: number; num: number }>;
/** @public */
export type CoverageRange = Readonly<{
    axisNames: readonly string[];
    shape: readonly number[];
    values: readonly (number | null)[];
}>;
export type Coverage = Readonly<{
    domainType: string;
    axes: Readonly<Record<string, CoverageAxis>>;
    referencing: readonly Readonly<{
        coordinates: readonly string[];
        system: Readonly<Record<string, unknown>>;
    }>[];
    parameters: Readonly<Record<string, unknown>>;
    ranges: Readonly<Record<string, CoverageRange>>;
    sampleTimeLabel?: string | undefined;
}>;

const cellLimit = 100_000;
const horizontalSystems = ["GeographicCRS", "GeocentricCRS", "ProjectedCRS"];
const referenceSystems = [
    ...horizontalSystems,
    "VerticalCRS",
    "TemporalRS",
    "IdentifierRS",
];

function requireCoverage(condition: unknown, field: string): asserts condition {
    if (!condition)
        throw new DataError(
            "unsupported-response",
            `Unsupported or invalid inline CoverageJSON ${field}.`,
        );
}

function object(value: unknown, field: string): Record<string, unknown> {
    requireCoverage(
        value && typeof value === "object" && !Array.isArray(value),
        field,
    );

    return value as Record<string, unknown>;
}

function cardinality(axis: CoverageAxis | undefined): number | undefined {
    if (!axis) return undefined;

    return "values" in axis ? axis.values.length : axis.num;
}

function regularAxis(
    { start, stop, num }: Record<string, unknown>,
    name: string,
): CoverageAxis {
    requireCoverage(
        typeof start === "number" && Number.isFinite(start),
        `axis ${name} bounds`,
    );
    requireCoverage(
        typeof stop === "number" && Number.isFinite(stop),
        `axis ${name} bounds`,
    );
    requireCoverage(
        typeof num === "number" &&
            Number.isSafeInteger(num) &&
            num > 0 &&
            num <= cellLimit &&
            (num !== 1 || start === stop),
        `axis ${name} bounds`,
    );

    return { start, stop, num };
}

function parseAxis(name: string, raw: unknown): CoverageAxis {
    const axis = object(raw, `axis ${name}`);
    requireCoverage(
        axis.dataType === undefined || axis.dataType === "primitive",
        `axis ${name} primitive type`,
    );
    requireCoverage(axis.coordinates === undefined, `axis ${name} coordinates`);
    const { values } = axis;

    if (Array.isArray(values)) {
        requireCoverage(
            values.length > 0 &&
                values.length <= cellLimit &&
                values.every(
                    (value) =>
                        typeof value === typeof values[0] &&
                        (typeof value === "string"
                            ? value.length > 0
                            : Number.isFinite(value)),
                ),
            `axis ${name} values`,
        );

        return { values: values as (number | string)[] };
    }

    return regularAxis(axis, name);
}

function checkCoordinate(
    coordinate: string,
    axis: CoverageAxis,
    systemType: string,
    horizontal: boolean,
): void {
    if (["x", "y", "z"].includes(coordinate)) {
        requireCoverage(
            horizontal || (coordinate === "z" && systemType === "VerticalCRS"),
            `spatial reference for ${coordinate}`,
        );
        requireCoverage(
            !("values" in axis) ||
                axis.values.every((value) => typeof value === "number"),
            `numeric coordinates for ${coordinate}`,
        );
    }

    if (coordinate === "t")
        requireCoverage(
            systemType === "TemporalRS",
            "temporal reference for t",
        );
}

function referenceSystem(raw: unknown) {
    const system = object(raw, "reference system");
    requireCoverage(
        typeof system.type === "string" &&
            referenceSystems.includes(system.type),
        "reference system type",
    );
    const horizontal = horizontalSystems.includes(system.type);

    if (horizontal || system.type === "VerticalCRS") {
        requireCoverage(
            typeof system.id === "string" && system.id,
            "spatial reference system identifier",
        );
    }

    return { system, type: system.type, horizontal };
}

function checkReference(
    raw: unknown,
    axes: Coverage["axes"],
    referenced: Set<string>,
) {
    const reference = object(raw, "reference");
    const { coordinates } = reference;
    requireCoverage(
        Array.isArray(coordinates) && coordinates.length > 0,
        "reference coordinates",
    );
    const { system, type, horizontal } = referenceSystem(reference.system);

    for (const coordinate of coordinates as unknown[]) {
        requireCoverage(typeof coordinate === "string", "reference coordinate");
        const axis = Object.hasOwn(axes, coordinate)
            ? axes[coordinate]
            : undefined;

        requireCoverage(
            axis && !referenced.has(coordinate),
            "reference coordinate",
        );
        checkCoordinate(coordinate, axis, type, horizontal);
        referenced.add(coordinate);
    }

    return { coordinates: coordinates as string[], system };
}

function parseReferences(
    raw: unknown,
    axes: Coverage["axes"],
    axisCount: number,
    fixedTimeLabel?: string,
) {
    requireCoverage(
        Array.isArray(raw) && raw.length > 0 && raw.length <= axisCount,
        "referencing",
    );
    const referenced = new Set<string>();
    const referencing = raw.map((reference) =>
        checkReference(reference, axes, referenced),
    );

    if (Object.hasOwn(axes, "x") || Object.hasOwn(axes, "y")) {
        requireCoverage(
            referencing.some(
                ({ coordinates }) =>
                    coordinates.includes("x") && coordinates.includes("y"),
            ),
            "shared x/y reference",
        );
    }

    let sampleTimeLabel: string | undefined;

    for (const [name, axis] of Object.entries(axes)) {
        if (referenced.has(name)) continue;
        requireCoverage(
            name === "t" && matchesFixedTime(axis, fixedTimeLabel),
            `missing reference for ${name}`,
        );
        sampleTimeLabel = fixedTimeLabel;
    }

    return { referencing, sampleTimeLabel };
}

function matchesFixedTime(axis: CoverageAxis, label?: string): boolean {
    return (
        label !== undefined &&
        "values" in axis &&
        axis.values.length === 1 &&
        axis.values[0] === label
    );
}

function rangeShape(
    axisNames: unknown,
    shape: unknown,
    axes: Coverage["axes"],
    name: string,
): asserts axisNames is string[] {
    requireCoverage(
        Array.isArray(axisNames) &&
            axisNames.length > 0 &&
            new Set(axisNames).size === axisNames.length,
        `range ${name} axes`,
    );
    requireCoverage(
        Array.isArray(shape) && shape.length === axisNames.length,
        `range ${name} shape`,
    );

    for (const [index, axis] of (axisNames as unknown[]).entries()) {
        requireCoverage(
            typeof axis === "string" && Object.hasOwn(axes, axis),
            `range ${name} axes`,
        );
        requireCoverage(
            shape[index] === cardinality(axes[axis]),
            `range ${name} shape`,
        );
    }
}

function parseRanges(
    rawRanges: unknown,
    axes: Coverage["axes"],
    parameters: Coverage["parameters"],
): Coverage["ranges"] {
    const rangeEntries = Object.entries(object(rawRanges, "ranges"));
    requireCoverage(rangeEntries.length > 0, "range count");
    let cells = 0;

    return Object.fromEntries(
        rangeEntries.map(([name, raw]): [string, CoverageRange] => {
            const range = object(raw, `range ${name}`);
            const { axisNames, shape, values, dataType } = range;
            requireCoverage(
                range.type === "NdArray" &&
                    (dataType === "integer" || dataType === "float") &&
                    Object.hasOwn(parameters, name),
                `range ${name} type`,
            );
            rangeShape(axisNames, shape, axes, name);
            const dimensions = shape as number[];
            const length = dimensions.reduce(
                (product, size) => product * size,
                1,
            );

            cells += length;
            requireCoverage(
                cells <= cellLimit &&
                    Array.isArray(values) &&
                    values.length === length &&
                    values.every(
                        (value) =>
                            value === null ||
                            (Number.isFinite(value) &&
                                (dataType === "float" ||
                                    Number.isSafeInteger(value))),
                    ),
                `range ${name} values`,
            );

            return [
                name,
                {
                    axisNames,
                    shape: dimensions,
                    values: values as (number | null)[],
                },
            ];
        }),
    );
}

export function parseCoverage(
    value: unknown,
    fixedTimeLabel?: string,
): Coverage {
    const root = object(value, "document");
    requireCoverage(root.type === "Coverage", "type");
    const domain = object(root.domain, "domain");
    const { domainType } = domain;
    requireCoverage(
        domain.type === "Domain" &&
            (domainType === "Grid" ||
                domainType === "Point" ||
                domainType === "PointSeries" ||
                domainType === "VerticalProfile"),
        "domain type",
    );
    const axisEntries = Object.entries(object(domain.axes, "axes"));
    requireCoverage(
        axisEntries.length > 0 && axisEntries.length <= 6,
        "axis count",
    );
    const axes = Object.fromEntries(
        axisEntries.map(([name, raw]) => [name, parseAxis(name, raw)]),
    );

    const references = parseReferences(
        domain.referencing,
        axes,
        axisEntries.length,
        fixedTimeLabel,
    );

    const parameters = object(root.parameters, "parameters");
    const ranges = parseRanges(root.ranges, axes, parameters);

    return { domainType, axes, parameters, ranges, ...references };
}

/** Read an inline numeric cell using the range's declared row-major axis order. */
export function coverageValue(
    coverage: Coverage,
    parameter: string,
    indices: Readonly<Record<string, number>>,
): number | null {
    const range = Object.hasOwn(coverage.ranges, parameter)
        ? coverage.ranges[parameter]
        : undefined;

    if (!range || Object.keys(indices).length !== range.axisNames.length) {
        throw new DataError(
            "invalid-selection",
            "Select a coverage parameter and one index per axis.",
        );
    }

    const offset = range.axisNames.reduce((offset, axis, index) => {
        const coordinate = indices[axis];
        const size = range.shape[index];

        if (
            !Object.hasOwn(indices, axis) ||
            coordinate === undefined ||
            size === undefined ||
            !Number.isSafeInteger(coordinate) ||
            coordinate < 0 ||
            coordinate >= size
        ) {
            throw new DataError(
                "invalid-selection",
                "A coverage index is outside its axis.",
            );
        }

        return offset * size + coordinate;
    }, 0);

    const value = range.values[offset];
    if (value === undefined)
        throw new DataError(
            "invalid-selection",
            "The coverage cell does not exist.",
        );

    return value;
}

import { CsvError, parse } from "csv-parse/browser/esm/sync";
import { DataError } from "./protocol.ts";

export type Table = Readonly<{
    columns: readonly string[];
    rows: readonly (readonly string[])[];
    truncated: boolean;
}>;
export type Bounds = readonly [
    west: number,
    south: number,
    east: number,
    north: number,
];
type Position = readonly [number, number] | readonly [number, number, number];
/** @public */
export type Geometry =
    | Readonly<{ type: "Point"; coordinates: Position }>
    | Readonly<{
          type: "MultiPoint" | "LineString";
          coordinates: readonly Position[];
      }>
    | Readonly<{
          type: "MultiLineString" | "Polygon";
          coordinates: readonly (readonly Position[])[];
      }>
    | Readonly<{
          type: "MultiPolygon";
          coordinates: readonly (readonly (readonly Position[])[])[];
      }>
    | Readonly<{ type: "GeometryCollection"; geometries: readonly Geometry[] }>;
/** @public */
export type Feature = Readonly<{
    type: "Feature";
    geometry: Geometry | null;
    properties: Readonly<Record<string, unknown>> | null;
    id?: string | number | undefined;
}>;
export type Features = Readonly<{
    type: "FeatureCollection";
    features: readonly Feature[];
    bounds: Bounds | null;
}>;

function invalid(message: string): never {
    throw new DataError("unsupported-response", message);
}

function tableRecords(
    text: string,
    complete: boolean,
    delimiter: "," | "\t",
    limit: number,
): string[][] {
    const records: string[][] = [];
    const previewFull = new Error("Table preview is full.");

    try {
        parse(text, {
            delimiter,
            record_delimiter: ["\r\n", "\n", "\r"],
            relax_column_count: true,
            raw: true,
            on_record(value: unknown) {
                const { record, raw } = value as {
                    record: string[];
                    raw: string;
                };

                if (
                    (complete || /[\r\n]$/u.test(raw)) &&
                    (record.length !== 1 || record[0] !== "")
                ) {
                    records.push(record);
                    if (records.length > limit + 1) throw previewFull;
                }

                return null;
            },
        });
    } catch (error) {
        if (error !== previewFull) checkTableError(error, complete);
    }

    return records;
}

function checkTableError(error: unknown, complete: boolean): void {
    if (error instanceof CsvError && error.code === "CSV_QUOTE_NOT_CLOSED") {
        if (complete)
            invalid("The delimited table ends inside a quoted field.");

        return;
    }

    invalid("Invalid quoting in the delimited table.");
}

export function parseTable(
    bytes: Uint8Array,
    complete: boolean,
    delimiter: "," | "\t",
    limit: number,
): Table {
    let text: string;

    try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
            stream: !complete,
        });
    } catch {
        return invalid("The delimited table is not UTF-8 text.");
    }

    return tablePreview(
        tableRecords(text, complete, delimiter, limit),
        limit,
        !complete,
    );
}

function tablePreview(
    records: readonly string[][],
    limit: number,
    incomplete: boolean,
): Table {
    const [columns, ...rows] = records;

    if (
        !columns ||
        columns.some((column) => !column.trim()) ||
        new Set(columns).size !== columns.length
    ) {
        invalid(
            "The delimited table needs a complete header with distinct column names.",
        );
    }

    const selected = rows.slice(0, limit);
    if (selected.some((row) => row.length !== columns.length))
        invalid("A delimited row does not match the header.");

    return {
        columns,
        rows: selected,
        truncated: incomplete || rows.length > limit,
    };
}

function object(value: unknown): Record<string, unknown> {
    if (typeof value !== "object" || !value || Array.isArray(value))
        invalid("Expected a GeoJSON object.");

    return value as Record<string, unknown>;
}

function array<T>(value: unknown, item: (entry: unknown) => T, min = 0): T[] {
    if (!Array.isArray(value) || value.length < min)
        invalid("Invalid GeoJSON coordinate or feature array.");

    return value.map(item);
}

function wgs84Object(value: unknown): Record<string, unknown> {
    const item = object(value);
    if (Object.hasOwn(item, "crs"))
        invalid("GeoJSON retrieval requires WGS 84 longitude and latitude.");

    return item;
}

function featureId(id: unknown): Feature["id"] {
    if (
        id === undefined ||
        typeof id === "string" ||
        (typeof id === "number" && Number.isFinite(id))
    )
        return id;

    return invalid("Invalid GeoJSON feature ID.");
}

export function parseFeatures(value: unknown): Features {
    const root = wgs84Object(value);
    const features = root.type === "FeatureCollection" ? root.features : [root];
    if (!Array.isArray(features) || features.length > 5_000)
        invalid(
            "The GeoJSON response exceeds the feature budget or has no feature list.",
        );
    let count = 0;
    let west = Infinity;
    let east = -Infinity;
    let south = Infinity;
    let north = -Infinity;

    function position(value: unknown): Position {
        if (++count > 50_000)
            invalid("The GeoJSON response exceeds the coordinate budget.");
        if (
            !Array.isArray(value) ||
            value.length < 2 ||
            value.length > 3 ||
            !value.every(Number.isFinite)
        )
            invalid("Invalid GeoJSON position.");
        const coordinates = value as unknown as Position;
        const [lon, lat] = coordinates;
        if (Math.abs(lon) > 180 || Math.abs(lat) > 90)
            invalid(
                "GeoJSON coordinates are outside WGS 84 longitude and latitude.",
            );
        west = Math.min(west, lon);
        east = Math.max(east, lon);
        south = Math.min(south, lat);
        north = Math.max(north, lat);

        return coordinates;
    }

    const line = (value: unknown) => array(value, position, 2);

    const ring = (value: unknown) => {
        const points = array(value, position, 4);
        const [first] = points;
        const last = points.at(-1);

        if (
            !first ||
            !last ||
            first.length !== last.length ||
            first.some((part, i) => part !== last[i])
        ) {
            invalid("A GeoJSON linear ring must close.");
        }

        return points;
    };

    const polygon = (value: unknown) => array(value, ring, 1);

    function nestedGeometry(value: unknown, depth: number): Geometry {
        if (depth > 8)
            invalid("GeoJSON geometry nesting exceeds the supported depth.");

        return geometry(wgs84Object(value), depth);
    }

    function geometry(item: Record<string, unknown>, depth: number): Geometry {
        const { type, coordinates } = item;

        switch (type) {
            case "Point":
                return { type, coordinates: position(coordinates) };
            case "MultiPoint":
                return { type, coordinates: array(coordinates, position, 1) };
            case "LineString":
                return { type, coordinates: line(coordinates) };
            case "MultiLineString":
                return { type, coordinates: array(coordinates, line, 1) };
            case "Polygon":
                return { type, coordinates: polygon(coordinates) };
            case "MultiPolygon":
                return { type, coordinates: array(coordinates, polygon, 1) };
            case "GeometryCollection":
                return {
                    type,
                    geometries: array(item.geometries, (entry) =>
                        nestedGeometry(entry, depth + 1),
                    ),
                };
            default:
                return invalid("Unknown GeoJSON geometry type.");
        }
    }

    const parsed = array(features, (value): Feature => {
        const item = object(value);
        if (item.type !== "Feature" || Object.hasOwn(item, "crs"))
            invalid("Expected a WGS 84 GeoJSON feature.");

        return {
            type: "Feature",
            id: featureId(item.id),
            geometry:
                item.geometry === null
                    ? null
                    : nestedGeometry(item.geometry, 0),
            properties:
                item.properties === null ? null : object(item.properties),
        };
    });

    return {
        type: "FeatureCollection",
        features: parsed,
        bounds: count ? [west, south, east, north] : null,
    };
}

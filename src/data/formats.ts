import { DataError } from "./protocol.ts";

export type Table = Readonly<{
  columns: readonly string[];
  rows: readonly (readonly string[])[];
  truncated: boolean;
}>;
export type Bounds = readonly [west: number, south: number, east: number, north: number];
type Position = readonly number[];
export type Geometry =
  | Readonly<{ type: "Point"; coordinates: Position }>
  | Readonly<{ type: "MultiPoint" | "LineString"; coordinates: readonly Position[] }>
  | Readonly<{ type: "MultiLineString" | "Polygon"; coordinates: readonly (readonly Position[])[] }>
  | Readonly<{ type: "MultiPolygon"; coordinates: readonly (readonly (readonly Position[])[])[] }>
  | Readonly<{ type: "GeometryCollection"; geometries: readonly Geometry[] }>;
export type Feature = Readonly<{ type: "Feature"; geometry: Geometry | null;
  properties: Readonly<Record<string, unknown>> | null; id?: string | number }>;
export type Features = Readonly<{ type: "FeatureCollection"; features: readonly Feature[]; bounds: Bounds | null }>;

function invalid(message: string): never {
  throw new DataError("unsupported-response", message);
}

export function parseTable(bytes: Uint8Array, complete: boolean, delimiter: "," | "\t", limit: number): Table {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: !complete }); }
  catch { return invalid("The delimited table is not UTF-8 text."); }
  const records: string[][] = [];
  let fields: string[] = [];
  let field = "";
  let state: "start" | "plain" | "quoted" | "closed" = "start";
  function endField() {
    fields.push(field);
    field = "";
    state = "start";
  }
  function endRecord() {
    endField();
    if (fields.length !== 1 || fields[0] !== "") records.push(fields);
    fields = [];
  }
  let consumed = 0;
  for (; consumed < text.length && records.length <= limit + 1; consumed++) {
    const character = text[consumed];
    if (state === "quoted") {
      if (character === '"' && text[consumed + 1] === '"') {
        field += '"';
        consumed++;
      } else if (character === '"') state = "closed";
      else field += character;
    } else if (character === delimiter) endField();
    else if (character === "\n" || character === "\r") {
      endRecord();
      if (character === "\r" && text[consumed + 1] === "\n") consumed++;
    } else if (character === '"' && state === "start") state = "quoted";
    else {
      if (state === "closed" || character === '"') invalid("Invalid quoting in the delimited table.");
      state = "plain";
      field += character;
    }
  }
  if (complete && consumed === text.length) {
    if (state === "quoted") invalid("The delimited table ends inside a quoted field.");
    if (state !== "start" || fields.length) endRecord();
  }
  const [columns, ...rows] = records;
  if (!columns || columns.some(column => !column.trim()) || new Set(columns).size !== columns.length) {
    invalid("The delimited table needs a complete header with distinct column names.");
  }
  const selected = rows.slice(0, limit);
  if (selected.some(row => row.length !== columns.length)) invalid("A delimited row does not match the header.");
  return { columns, rows: selected, truncated: !complete || rows.length > limit || consumed < text.length };
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || !value || Array.isArray(value)) invalid("Expected a GeoJSON object.");
  return value as Record<string, unknown>;
}

function array<T>(value: unknown, item: (entry: unknown) => T, min = 0): T[] {
  if (!Array.isArray(value) || value.length < min) invalid("Invalid GeoJSON coordinate or feature array.");
  return value.map(item);
}

export function parseFeatures(value: unknown): Features {
  const root = object(value);
  const features = root.type === "FeatureCollection" ? root.features : [root];
  if (Object.hasOwn(root, "crs")) invalid("GeoJSON retrieval requires WGS 84 longitude and latitude.");
  if (!Array.isArray(features) || features.length > 5_000) invalid("The GeoJSON response exceeds the feature budget or has no feature list.");
  let count = 0;
  let west = Infinity;
  let east = -Infinity;
  let south = Infinity;
  let north = -Infinity;
  function position(value: unknown): Position {
    if (++count > 50_000) invalid("The GeoJSON response exceeds the coordinate budget.");
    if (!Array.isArray(value) || value.length < 2 || value.length > 3 || !value.every(Number.isFinite)) invalid("Invalid GeoJSON position.");
    const [lon, lat] = value;
    if (Math.abs(lon) > 180 || Math.abs(lat) > 90) invalid("GeoJSON coordinates are outside WGS 84 longitude and latitude.");
    west = Math.min(west, lon); east = Math.max(east, lon);
    south = Math.min(south, lat); north = Math.max(north, lat);
    return value;
  }
  const line = (value: unknown) => array(value, position, 2);
  const ring = (value: unknown) => {
    const points = array(value, position, 4);
    if (points[0].length !== points.at(-1)?.length || points[0].some((part, i) => part !== points.at(-1)?.[i])) {
      invalid("A GeoJSON linear ring must close.");
    }
    return points;
  };
  const polygon = (value: unknown) => array(value, ring, 1);
  function geometry(value: unknown, depth = 0): Geometry {
    if (depth > 8) invalid("GeoJSON geometry nesting exceeds the supported depth.");
    const item = object(value);
    if (Object.hasOwn(item, "crs")) invalid("GeoJSON retrieval requires WGS 84 longitude and latitude.");
    const { type, coordinates } = item;
    switch (type) {
      case "Point": return { type, coordinates: position(coordinates) };
      case "MultiPoint": return { type, coordinates: array(coordinates, position, 1) };
      case "LineString": return { type, coordinates: line(coordinates) };
      case "MultiLineString": return { type, coordinates: array(coordinates, line, 1) };
      case "Polygon": return { type, coordinates: polygon(coordinates) };
      case "MultiPolygon": return { type, coordinates: array(coordinates, polygon, 1) };
      case "GeometryCollection": return { type, geometries: array(item.geometries, entry => geometry(entry, depth + 1)) };
      default: return invalid("Unknown GeoJSON geometry type.");
    }
  }
  const parsed = array(features, (value): Feature => {
    const item = object(value);
    if (item.type !== "Feature" || Object.hasOwn(item, "crs")) invalid("Expected a WGS 84 GeoJSON feature.");
    const { id } = item;
    if (id !== undefined && typeof id !== "string" && (typeof id !== "number" || !Number.isFinite(id))) invalid("Invalid GeoJSON feature ID.");
    return { type: "Feature", id, geometry: item.geometry === null ? null : geometry(item.geometry),
      properties: item.properties === null ? null : object(item.properties) };
  });
  return { type: "FeatureCollection", features: parsed, bounds: count ? [west, south, east, north] : null };
}

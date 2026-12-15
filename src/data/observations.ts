import { createDriverFactory, type DriverProvider } from "../common/drivers.ts";
import { detachFetcher, type Fetcher } from "../common/fetch.ts";
import { optionalText, record, text } from "../common/validation.ts";
import type { DriverDefinition } from "./protocols.ts";

export interface ObservationColumn {
  missingValue?: number;
  name: string;
  units: string;
}

export interface ObservationSource {
  adapter: DriverDefinition;
  categories: string[];
  citationUrl: string;
  description: string;
  id: string;
  name: string;
  provider: string;
  url: string;
}

export interface ObservationManifest {
  sources: ObservationSource[];
}

export interface NumericTable {
  columns: ObservationColumn[];
  preamble: string;
  rows: (number | null)[][];
}

export interface PointFeature extends Record<string, unknown> {
  geometry: { coordinates: number[]; type: "Point" };
  properties: Record<string, unknown>;
  type: "Feature";
}

export interface PointCollection extends Record<string, unknown> {
  features: PointFeature[];
  type: "FeatureCollection";
}

export interface CoopsData extends Record<string, unknown> {
  data: (Record<string, unknown> & { t: string; v: string })[];
  metadata: Record<string, unknown>;
}

export type ObservationData =
  | { data: NumericTable; type: "numeric-table" }
  | { data: PointFeature | PointCollection; type: "geojson" }
  | { data: CoopsData; type: "coops" };

function finite(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} must be finite.`);
  return value;
}

function strings(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${label} must be a non-empty array.`);
  const values = value.map((entry, index) => text(entry, `${label}[${index}]`));
  if (new Set(values).size !== values.length) throw new Error(`${label} contains duplicates.`);
  return values;
}

function numericTableDecoder(definition: DriverDefinition): Decoder {
  const header = optionalText(definition.header, "numeric-table.header");
  const delimiter = definition.delimiter;
  if (delimiter !== "whitespace" && delimiter !== "tab") {
    throw new Error("numeric-table.delimiter must be whitespace or tab.");
  }
  if (!Array.isArray(definition.columns) || definition.columns.length === 0) {
    throw new Error("numeric-table.columns must be a non-empty array.");
  }
  const columns = definition.columns.map((value, index): ObservationColumn => {
    const column = record(value, `numeric-table.columns[${index}]`);
    return {
      name: text(column.name, "Column name"),
      units: text(column.units, "Column units"),
      missingValue: column.missingValue === undefined ? undefined : finite(column.missingValue, "Missing value"),
    };
  });
  if (new Set(columns.map(column => column.name)).size !== columns.length) {
    throw new Error("numeric-table column names must be unique.");
  }
  return async response => {
    const lines = (await response.text()).split(/\r?\n/u);
    const start = header === undefined ? 0 : lines.findIndex(line => line.trim() === header) + 1;
    if (header !== undefined && start === 0) throw new Error("The numeric table header was not found.");
    const preamble = [...lines.slice(0, start), ...lines.slice(start).filter(line => line.trim().startsWith("#"))]
      .join("\n");
    const rows: (number | null)[][] = [];
    for (const [index, line] of lines.entries()) {
      if (index < start || !line.trim() || line.trim().startsWith("#")) continue;
      const fields = delimiter === "tab" ? line.split("\t") : line.trim().split(/\s+/u);
      if (fields.length !== columns.length) throw new Error(`Numeric table line ${index + 1} has the wrong column count.`);
      rows.push(fields.map((field, column) => {
        if (field.trim() === "") return null;
        if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u.test(field.trim())) {
          throw new Error(`Invalid number on table line ${index + 1}, column ${column + 1}.`);
        }
        const number = finite(Number(field), `Table line ${index + 1}`);
        return number === columns[column]?.missingValue ? null : number;
      }));
    }
    if (rows.length === 0) throw new Error("The numeric table contains no data rows.");
    return { type: "numeric-table", data: { columns, preamble, rows } };
  };
}

function pointFeature(value: unknown): PointFeature {
  const feature = record(value, "GeoJSON feature");
  const geometry = record(feature.geometry, "GeoJSON geometry");
  const properties = record(feature.properties, "GeoJSON properties");
  const coordinates = geometry.coordinates;
  if (feature.type !== "Feature" || geometry.type !== "Point"
    || !Array.isArray(coordinates) || coordinates.length < 2 || coordinates.length > 3
    || !coordinates.every(coordinate => typeof coordinate === "number" && Number.isFinite(coordinate))
    || Math.abs(coordinates[0] as number) > 180 || Math.abs(coordinates[1] as number) > 90) {
    throw new Error("Expected a GeoJSON point with finite WGS84 coordinates.");
  }
  return { ...feature, type: "Feature", geometry: { ...geometry, type: "Point", coordinates: coordinates as number[] }, properties };
}

async function geojsonDecoder(response: Response): Promise<ObservationData> {
  const value = record(await response.json(), "GeoJSON response");
  if (value.type === "Feature") return { type: "geojson", data: pointFeature(value) };
  if (value.type !== "FeatureCollection" || !Array.isArray(value.features)) {
    throw new Error("Expected a GeoJSON Feature or FeatureCollection.");
  }
  return { type: "geojson", data: { ...value, type: "FeatureCollection", features: value.features.map(pointFeature) } };
}

async function coopsDecoder(response: Response): Promise<ObservationData> {
  const value = record(await response.json(), "CO-OPS response");
  if (value.error !== undefined) {
    throw new Error(`CO-OPS: ${text(record(value.error, "CO-OPS error").message, "CO-OPS error message")}`);
  }
  const metadata = record(value.metadata, "CO-OPS metadata");
  if (!Array.isArray(value.data)) throw new Error("CO-OPS data must be an array.");
  const data = value.data.map((entry, index) => {
    const row = record(entry, `CO-OPS data[${index}]`);
    const time = text(row.t, "CO-OPS time");
    const isoTime = `${time.replace(" ", "T")}Z`;
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u.test(time) || !Number.isFinite(Date.parse(isoTime))
      || new Date(isoTime).toISOString().slice(0, 16) !== isoTime.slice(0, 16)) {
      throw new Error("Invalid CO-OPS time.");
    }
    if (typeof row.v !== "string" || (row.v !== "" && (row.v.trim() === "" || !Number.isFinite(Number(row.v))))) {
      throw new Error("CO-OPS value must be a numeric string or an empty missing value.");
    }
    return { ...row, t: time, v: row.v };
  });
  return { type: "coops", data: { ...value, metadata, data } };
}

type Decoder = (response: Response) => Promise<ObservationData>;
const providers: readonly DriverProvider<DriverDefinition, [], Decoder>[] = [
  { type: "numeric-table", create: numericTableDecoder },
  { type: "geojson", create: () => geojsonDecoder },
  { type: "coops", create: () => coopsDecoder },
];
const decoderFor = createDriverFactory(providers, "observation adapter");

export function parseObservationManifest(value: unknown): ObservationManifest {
  const manifest = record(value, "Observation manifest");
  if (!Array.isArray(manifest.sources)) throw new Error("Observation manifest sources must be an array.");
  const sources = manifest.sources.map((entry, index): ObservationSource => {
    const source = record(entry, `Observation source[${index}]`);
    const value = record(source.adapter, "Observation adapter");
    const adapter = { ...value, type: text(value.type, "Observation adapter.type") };
    decoderFor(adapter);
    return {
      id: text(source.id, "Source id"),
      name: text(source.name, "Source name"),
      provider: text(source.provider, "Source provider"),
      categories: strings(source.categories, "Source categories"),
      citationUrl: text(source.citationUrl, "Source citationUrl"),
      description: text(source.description, "Source description"),
      url: text(source.url, "Source url"),
      adapter,
    };
  });
  if (new Set(sources.map(source => source.id)).size !== sources.length) {
    throw new Error("Observation source ids must be unique.");
  }
  return { sources };
}

async function request(url: URL, fetcher: Fetcher, signal?: AbortSignal): Promise<Response> {
  signal?.throwIfAborted();
  const response = await fetcher(url, { signal, mode: "cors", credentials: "omit", cache: "no-store" });
  if (!response.ok) throw new Error(`Observation request ${url.href} failed with HTTP ${response.status}.`);
  return response;
}

export async function loadObservationManifest(
  url: URL,
  fetcher: Fetcher = fetch,
  signal?: AbortSignal,
): Promise<ObservationManifest> {
  return parseObservationManifest(await (await request(url, detachFetcher(fetcher), signal)).json());
}

export async function loadObservationSource(
  source: ObservationSource,
  manifestUrl: URL,
  fetcher: Fetcher = fetch,
  signal?: AbortSignal,
): Promise<ObservationData> {
  const decode = decoderFor(source.adapter);
  return decode(await request(new URL(source.url, manifestUrl), detachFetcher(fetcher), signal));
}

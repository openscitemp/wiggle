import type {
  DataSourceDefinition, GeoTiffAdapterDefinition, OverviewDefinition, RasterSourceDefinition, TerrainManifest,
} from "./protocols.ts";
import type { Bounds } from "../domain/geo.ts";

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string.`);
  return value;
}

function optionalText(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : text(value, label);
}

function positive(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number.`);
  }
  return value;
}

function integer(value: unknown, label: string): number {
  const number = positive(value, label);
  if (!Number.isInteger(number)) throw new Error(`${label} must be an integer.`);
  return number;
}

function bounds(value: unknown, label: string): Bounds {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(Number.isFinite)) {
    throw new Error(`${label} must contain four finite coordinates.`);
  }
  const [west, south, east, north] = value as number[];
  if (west === undefined || south === undefined || east === undefined || north === undefined
    || west >= east || south >= north) throw new Error(`${label} is not ordered.`);
  return [west, south, east, north];
}

function tileLatitude(value: unknown, label: string): "north" | "south" | undefined {
  if (value === undefined || value === "north" || value === "south") return value;
  throw new Error(`${label} must be north or south.`);
}

function probe(value: unknown, label: string): [longitude: number, latitude: number] {
  if (!Array.isArray(value) || value.length !== 2 || !value.every(Number.isFinite)) {
    throw new Error(`${label} must contain longitude and latitude.`);
  }
  const [longitude, latitude] = value as number[];
  if (longitude === undefined || latitude === undefined || Math.abs(longitude) > 180 || Math.abs(latitude) > 90) {
    throw new Error(`${label} is outside WGS84 geographic bounds.`);
  }
  return [longitude, latitude];
}

function clientDefinition(value: unknown, label: string): DataSourceDefinition {
  const client = record(value, label);
  const type = text(client.type, `${label}.type`);
  if (type === "url") {
    return { type, url: text(client.url, `${label}.url`), bounds: bounds(client.bounds, `${label}.bounds`) };
  }
  if (type === "template") {
    return {
      type,
      url: text(client.url, `${label}.url`),
      tileSizeDegrees: integer(client.tileSizeDegrees, `${label}.tileSizeDegrees`),
      tileLatitude: tileLatitude(client.tileLatitude, `${label}.tileLatitude`),
    };
  }
  if (type === "s3") {
    return {
      type,
      endpoint: text(client.endpoint, `${label}.endpoint`),
      key: text(client.key, `${label}.key`),
      tileSizeDegrees: integer(client.tileSizeDegrees, `${label}.tileSizeDegrees`),
      tileLatitude: tileLatitude(client.tileLatitude, `${label}.tileLatitude`),
    };
  }
  throw new Error(`${label}.type is unsupported.`);
}

function adapterDefinition(value: unknown, label: string): GeoTiffAdapterDefinition {
  const adapter = record(value, label);
  if (adapter.type !== "geotiff") throw new Error(`${label}.type is unsupported.`);
  if (adapter.zeroIsNoData !== undefined && typeof adapter.zeroIsNoData !== "boolean") {
    throw new Error(`${label}.zeroIsNoData must be a boolean.`);
  }
  if (adapter.wholeFile !== undefined && typeof adapter.wholeFile !== "boolean") {
    throw new Error(`${label}.wholeFile must be a boolean.`);
  }
  return { type: "geotiff", wholeFile: adapter.wholeFile, zeroIsNoData: adapter.zeroIsNoData };
}

function sourceDefinition(value: unknown, label: string): RasterSourceDefinition {
  const source = record(value, label);
  return {
    name: text(source.name, `${label}.name`),
    citationUrl: text(source.citationUrl, `${label}.citationUrl`),
    surface: optionalText(source.surface, `${label}.surface`),
    notice: optionalText(source.notice, `${label}.notice`),
    arcSeconds: positive(source.arcSeconds, `${label}.arcSeconds`),
    probe: probe(source.probe, `${label}.probe`),
    client: clientDefinition(source.client, `${label}.client`),
    adapter: adapterDefinition(source.adapter, `${label}.adapter`),
  };
}

export function parseManifest(value: unknown): TerrainManifest {
  const manifest = record(value, "Terrain manifest");
  const overviewValue = record(manifest.overview, "Terrain manifest overview");
  const source = sourceDefinition(overviewValue, "Terrain manifest overview");
  if (overviewValue.horizontalCrs !== "EPSG:4326" || overviewValue.verticalDatum !== "EGM2008"
    || overviewValue.units !== "m") {
    throw new Error("Terrain must use EPSG:4326 coordinates and EGM2008 elevations in metres.");
  }
  const overview: OverviewDefinition = {
    ...source,
    horizontalCrs: "EPSG:4326",
    verticalDatum: "EGM2008",
    units: "m",
    width: integer(overviewValue.width, "Terrain manifest overview.width"),
    height: integer(overviewValue.height, "Terrain manifest overview.height"),
    resolutionArcMinutes: positive(
      overviewValue.resolutionArcMinutes,
      "Terrain manifest overview.resolutionArcMinutes",
    ),
  };
  if (!Array.isArray(manifest.sources)) throw new Error("Terrain manifest sources must be an array.");
  return {
    overview,
    sources: manifest.sources.map((entry, index) => sourceDefinition(entry, `Terrain manifest sources[${index}]`)),
  };
}

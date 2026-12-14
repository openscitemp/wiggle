import type {
  DriverDefinition, OverviewDefinition, RasterSourceDefinition, TerrainManifest,
} from "./protocols.ts";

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

function driverDefinition(value: unknown, label: string): DriverDefinition {
  const definition = record(value, label);
  return { ...definition, type: text(definition.type, `${label}.type`) };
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
    client: driverDefinition(source.client, `${label}.client`),
    adapter: driverDefinition(source.adapter, `${label}.adapter`),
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

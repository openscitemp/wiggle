import type {
  DriverDefinition, OverviewDefinition, RasterSourceDefinition, SnowObservationManifest,
  SnowObservationSourceDefinition, TerrainManifest,
} from "./protocols.ts";
import { optionalText, positive, positiveInteger, record, text } from "../common/validation.ts";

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
    width: positiveInteger(overviewValue.width, "Terrain manifest overview.width"),
    height: positiveInteger(overviewValue.height, "Terrain manifest overview.height"),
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

export function parseSnowObservationManifest(value: unknown): SnowObservationManifest {
  const manifest = record(value, "Snow observation manifest");
  if (!Array.isArray(manifest.sources) || manifest.sources.length === 0) {
    throw new Error("Snow observation manifest sources must be a non-empty array.");
  }
  return { sources: manifest.sources.map((entry, index): SnowObservationSourceDefinition => {
    const label = `Snow observation manifest sources[${index}]`;
    const source = record(entry, label);
    return {
      ...source,
      type: text(source.type, `${label}.type`),
      name: text(source.name, `${label}.name`),
      citationUrl: text(source.citationUrl, `${label}.citationUrl`),
      surface: optionalText(source.surface, `${label}.surface`),
      notice: optionalText(source.notice, `${label}.notice`),
      arcSeconds: positive(source.arcSeconds, `${label}.arcSeconds`),
    };
  }) };
}

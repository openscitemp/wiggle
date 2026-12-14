import { ATLANTIC, type GeoPoint } from "../domain/geo.ts";
import { scalarAt } from "../fields/coordinates.ts";
import {
  FieldError, MAX_LOCAL_FILE_BYTES, type FieldAxis, type FieldLayer, type FieldMetadata, type FieldReadRequest,
  type FieldSource, type FieldVariable, type ScientificFieldService,
} from "../fields/protocols.ts";
import type { ViewName } from "./ui-url.ts";

export async function fieldSource(file: File | undefined, url: string): Promise<FieldSource> {
  if (file) {
    if (file.size > MAX_LOCAL_FILE_BYTES) throw new FieldError("size-limit", "Scientific files may not exceed 100 MB.");
    return { kind: "file", bytes: await file.arrayBuffer(), name: file.name };
  }
  if (!url.trim()) throw new FieldError("invalid-request", "Choose a file or enter a data URL.");
  const source = new URL(url.trim(), document.baseURI);
  if (!["http:", "https:"].includes(source.protocol)) throw new FieldError("invalid-request", "Use an HTTP or HTTPS URL.");
  return { kind: "url", url: source.href };
}

export function axisText(axis: FieldAxis, index: number): string {
  const coordinate = axis.coordinates?.[index];
  if (coordinate === undefined) return `Index ${index}`;
  return [coordinate, axis.units, axis.calendar].filter(value => value !== undefined).join(" ");
}

export function sliceAxes(variable?: FieldVariable): FieldAxis[] {
  return variable?.axes.filter(axis => axis.role !== "x" && axis.role !== "y" && axis.length > 1) ?? [];
}

export interface FieldControls {
  variable?: FieldVariable;
  indices: Record<string, number>;
  contours: boolean;
}

export function fieldRequest(metadata: FieldMetadata, view: ViewName, controls: FieldControls): FieldReadRequest {
  if (metadata.defaultKind === "features") return { kind: "features" };
  if (metadata.defaultKind === "points") return { kind: "points", width: 1000, height: 500 };
  const { variable, indices, contours } = controls;
  const request: FieldReadRequest = {
    variableId: variable?.id,
    indices: Object.fromEntries(sliceAxes(variable).map(axis =>
      [axis.name, Math.min(axis.length - 1, indices[axis.name] ?? 0)])),
    width: 720,
  };
  if (view === "section") return {
    ...request, kind: "section",
    bounds: [ATLANTIC.west, ATLANTIC.latitude - 1, ATLANTIC.east, ATLANTIC.latitude + 1],
  };
  return {
    ...request, kind: contours ? "contours" : "scalar", contourLevels: contours ? [] : undefined,
    bounds: [-180, -90, 180, 90], height: 360,
  };
}

export function fieldReading({ metadata, batch }: FieldLayer, point: GeoPoint) {
  if (batch?.kind !== "scalar") return;
  const value = scalarAt(batch, point.longitude, point.latitude);
  return {
    name: `${metadata?.name ?? "Layer"} · ${batch.width}×${batch.height} overview`,
    value: value === undefined ? "No data at this location"
      : `${value.toLocaleString("en", { maximumFractionDigits: 3 })}${batch.units ? ` ${batch.units}` : ""}`,
  };
}

export function nativeSize(metadata: FieldMetadata, variable?: FieldVariable): string {
  const grid = metadata.topology;
  const width = "width" in grid ? grid.width : variable?.axes.find(axis => axis.role === "x")?.length;
  const height = "height" in grid ? grid.height : variable?.axes.find(axis => axis.role === "y")?.length;
  return width && height ? ` · ${width}×${height} native grid` : "";
}

export async function openLayer(
  service: ScientificFieldService, file: File | undefined, url: string, signal: AbortSignal,
) {
  const source = await fieldSource(file, url);
  signal.throwIfAborted();
  const opened = await service.open(source, signal);
  if (signal.aborted) {
    await service.close(opened.fieldId);
    signal.throwIfAborted();
  }
  return { ...opened, url: source.kind === "url" ? source.url : undefined };
}

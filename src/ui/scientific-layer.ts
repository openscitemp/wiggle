import { ATLANTIC } from "../domain/geo.ts";
import {
  FieldError, MAX_LOCAL_FILE_BYTES, type FieldAxis, type FieldMetadata, type FieldReadRequest, type FieldProbe, type FieldBatch,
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
  if (metadata.defaultKind === "points") return { kind: "points" };
  const { variable, indices, contours } = controls;
  const request: FieldReadRequest = {
    variableId: variable?.id,
    indices: Object.fromEntries(sliceAxes(variable).map(axis =>
      [axis.name, Math.min(axis.length - 1, indices[axis.name] ?? 0)])),
  };
  if (view === "section") return {
    ...request, kind: "section",
    bounds: [ATLANTIC.west, ATLANTIC.latitude - 1, ATLANTIC.east, ATLANTIC.latitude + 1],
  };
  return {
    ...request, kind: contours ? "contours" : "scalar", contourLevels: contours ? [] : undefined,
  };
}

export function fieldReading(sample: FieldProbe): string {
  return sample.value === null ? "No data at this location"
    : `${sample.value.toLocaleString("en", { maximumSignificantDigits: 8 })}${sample.units ? ` ${sample.units}` : ""}`;
}

export function sharedScalarRange(batches: FieldBatch[]): FieldBatch[] {
  const visible = batches.filter(batch => batch.kind === "scalar").filter(batch => batch.mask.includes(1));
  if (visible.length === 0) return batches;
  const min = Math.min(...visible.map(batch => batch.min));
  const max = Math.max(...visible.map(batch => batch.max));
  return batches.map(batch => batch.kind === "scalar" ? { ...batch, min, max } : batch);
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

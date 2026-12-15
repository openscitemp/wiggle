import type { Bounds } from "../domain/geo.ts";

export const MAX_LOCAL_FILE_BYTES = 100 * 1_024 * 1_024;

export type ExternalFieldSource =
  | { bytes: ArrayBuffer; kind: "file"; name: string }
  | { kind: "url"; url: string };

export type FieldSource = ExternalFieldSource | { kind: "provider"; id: string };

export type AxisRole = "time" | "vertical" | "x" | "y" | "other";

export interface FieldAxis {
  calendar?: string;
  coordinates?: readonly number[];
  length: number;
  name: string;
  positive?: "up" | "down";
  role: AxisRole;
  units?: string;
}

export type FieldTopology =
  // Affine origins identify the first sample center; integer grid indices identify samples.
  | { affine: [x0: number, y0: number, dx: number, dy: number]; crs: string; height: number; kind: "regular"; width: number }
  | { crs: string; height: number; kind: "affine";
    transform: [x0: number, xx: number, xy: number, y0: number, yx: number, yy: number]; width: number }
  | { crs: string; height: number; kind: "curvilinear"; latitudes: Float64Array; longitudes: Float64Array; width: number }
  | { crs: string; height: number; kind: "staggered"; width: number }
  | { crs: string; kind: "mesh" }
  | { crs: string; kind: "points" };

export interface FieldVariable {
  axes: readonly FieldAxis[];
  id: string;
  kind: "scalar" | "vector-component";
  name: string;
  units?: string;
}

export interface FieldMetadata {
  defaultKind: "features" | "points" | "scalar";
  format: "arcgis" | "derived" | "geotiff" | "geojson" | "las" | "laz" | "copc" | "netcdf" | "shapefile" | "zarr";
  id: string;
  name: string;
  provenance: readonly { id: string; label: string; url?: string }[];
  topology: FieldTopology;
  variables: readonly FieldVariable[];
}

export interface FieldLayerStyle {
  colorRange?: readonly [minimum: number, maximum: number];
  colors?: readonly [minimum: string, middle: string, maximum: string];
  interpolation?: "linear" | "nearest";
  opacity?: number;
}

export interface CoordinateMapper {
  readonly bounds: Bounds;
  readonly topology: FieldTopology;
  pixelAt(longitude: number, latitude: number): [column: number, row: number];
}

export interface ScalarGrid {
  height: number;
  mask: Uint8Array;
  values: Float32Array;
  width: number;
}

export interface FieldSampler {
  readonly mapper: CoordinateMapper;
  sampleGrid(
    longitudes: Float64Array,
    latitudes: Float64Array,
    sample: number,
    signal?: AbortSignal,
    resampling?: "linear" | "nearest",
  ): Promise<ScalarGrid>;
}

export interface FieldSelection {
  indices?: Readonly<Record<string, number>>;
  variableId?: string;
  vectorVariableId?: string;
}

export interface FieldProbeRequest extends FieldSelection {
  latitude: number;
  longitude: number;
}

export interface FieldProbe {
  column?: number;
  row?: number;
  units?: string;
  value: number | null;
}

export interface FieldViewport {
  bounds: readonly Bounds[];
  height: number;
  width: number;
}

export interface FieldReadRequest extends FieldSelection {
  bounds?: Bounds;
  contourLevels?: readonly number[];
  height?: number;
  kind?: "scalar" | "vector" | "contours" | "features" | "points" | "section";
  width?: number;
  resampling?: "linear" | "nearest";
}

export interface ScalarTile {
  /** Outer geographic pixel bounds; samples lie at pixel centers. */
  bounds: Bounds;
  generation: number;
  height: number;
  kind: "scalar";
  mask: Uint8Array;
  max: number;
  min: number;
  topology: FieldTopology;
  units?: string;
  values: Float32Array;
  width: number;
}

export interface VectorTile {
  bounds: Bounds;
  east: Float32Array;
  generation: number;
  height: number;
  kind: "vector";
  mask: Uint8Array;
  north: Float32Array;
  topology: FieldTopology;
  units?: string;
  width: number;
}

export interface LineBatch {
  generation: number;
  kind: "lines";
  positions: Float32Array;
  values?: Float32Array;
}

export interface PointBatch {
  generation: number;
  kind: "points";
  positions: Float32Array;
  values?: Float32Array;
}

export interface SectionBatch {
  generation: number;
  kind: "section";
  units?: string;
  values: Float32Array;
  x: Float64Array;
  y: Float64Array;
}

export type FieldBatch = LineBatch | PointBatch | ScalarTile | SectionBatch | VectorTile;

export interface FieldLayer {
  batch?: FieldBatch;
  id: string;
  metadata?: FieldMetadata;
  style?: FieldLayerStyle;
}

export interface FieldDataset {
  readonly metadata: FieldMetadata;
  close(): void;
  probe?(request: FieldProbeRequest, signal?: AbortSignal): Promise<FieldProbe>;
  read(request: FieldReadRequest, generation: number, signal?: AbortSignal): Promise<FieldBatch>;
}

export interface OpenFieldResult {
  fieldId: number;
  metadata: FieldMetadata;
}

export interface ScientificFieldService {
  close(fieldId: number): Promise<void>;
  open(source: FieldSource, signal?: AbortSignal): Promise<OpenFieldResult>;
  probe(fieldId: number, request: FieldProbeRequest, signal?: AbortSignal): Promise<FieldProbe>;
  read(fieldId: number, request: FieldReadRequest, signal?: AbortSignal): Promise<FieldBatch>;
}

export class FieldError extends Error {
  constructor(
    readonly code: "cancelled" | "decode" | "invalid-metadata" | "invalid-request" | "size-limit" | "transport" | "unsupported",
    message: string,
  ) {
    super(message);
    this.name = "FieldError";
  }
}

export function fieldBatchBytes(batch: FieldBatch): number {
  if (batch.kind === "scalar") return batch.values.byteLength + batch.mask.byteLength;
  if (batch.kind === "vector") return batch.east.byteLength + batch.north.byteLength + batch.mask.byteLength;
  if (batch.kind === "lines") return batch.positions.byteLength + (batch.values?.byteLength ?? 0);
  if (batch.kind === "points") return batch.positions.byteLength + (batch.values?.byteLength ?? 0);
  return batch.values.byteLength + batch.x.byteLength + batch.y.byteLength;
}

export function fieldBatchTransfer(batch: FieldBatch): Transferable[] {
  if (batch.kind === "scalar") return [batch.values.buffer, batch.mask.buffer];
  if (batch.kind === "vector") return [batch.east.buffer, batch.north.buffer, batch.mask.buffer];
  if (batch.kind === "lines") return [batch.positions.buffer, ...(batch.values ? [batch.values.buffer] : [])];
  if (batch.kind === "points") return [batch.positions.buffer, ...(batch.values ? [batch.values.buffer] : [])];
  return [batch.values.buffer, batch.x.buffer, batch.y.buffer];
}

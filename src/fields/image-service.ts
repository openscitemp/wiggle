import { fromArrayBuffer } from "geotiff";
import { record, text } from "../common/validation.ts";
import { WORLD } from "../domain/geo.ts";
import { contoursFromRaster } from "./contours.ts";
import { rasterTopology } from "./coordinates.ts";
import { GeoTiffSampler } from "./geotiff-grid.ts";
import { FieldError, type FieldBatch, type FieldDataset, type FieldMetadata, type FieldProbe,
  type FieldProbeRequest, type FieldReadRequest, type FieldSelection } from "./protocols.ts";
import { readBoundedResponse } from "./sources.ts";

interface Dimension { name: string; unit?: string; values: number[]; }
interface Variable { attributes?: { _FillValue?: number }; description?: string; dimensions: Dimension[]; name: string; unit?: string; }

async function responseFor(url: URL, signal?: AbortSignal): Promise<Response> {
  try {
    const response = await fetch(url, { cache: "no-store", credentials: "omit", signal });
    if (!response.ok) throw new FieldError("transport", `Image service returned HTTP ${response.status}.`);
    return response;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof FieldError) throw error;
    throw new FieldError("transport", `Image service could not be reached: ${String(error)}`);
  }
}

export async function imageServiceDocument(url: URL, limit: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await responseFor(url, signal);
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(await readBoundedResponse(response, limit, "Image service metadata")));
    const doc = record(value, "Image service response");
    if (doc.error) throw new FieldError("transport", text(record(doc.error, "Service error").message, "Service error message"));
    signal?.throwIfAborted();
    return doc;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof FieldError) throw error;
    throw new FieldError("invalid-metadata", `Invalid image service metadata: ${String(error)}`);
  }
}

function variablesFrom(doc: Record<string, unknown>): Variable[] {
  try {
    const values = record(doc.multidimensionalInfo, "Multidimensional metadata").variables;
    if (!Array.isArray(values) || values.length === 0 || values.length > 512) throw new Error("Expected 1 to 512 image service variables.");
    const variables = values.map((value: unknown): Variable => {
      const variable = record(value, "Image service variable");
      const unit = variable.unit === undefined || variable.unit === "" ? undefined : text(variable.unit, "Variable units");
      const attributes = record(variable.attributes ?? {}, "Variable attributes");
      const fill = attributes._FillValue;
      if (fill !== undefined && (typeof fill !== "number" || !Number.isFinite(fill))) throw new Error("Missing-value markers must be finite numbers.");
      if (!Array.isArray(variable.dimensions) || variable.dimensions.length === 0 || variable.dimensions.length > 8) throw new Error("Expected 1 to 8 explicit slice dimensions.");
      const dimensions = variable.dimensions.map((value: unknown): Dimension => {
        const dimension = record(value, "Slice dimension");
        const coordinates = dimension.values;
        if (!Array.isArray(coordinates) || coordinates.length === 0 || coordinates.length > 512
          || !coordinates.every(value => typeof value === "number" && Number.isFinite(value))) throw new Error("Slice coordinates must be explicit finite numbers (1 to 512).");
        return { name: text(dimension.name, "Dimension name"), values: coordinates as number[],
          unit: dimension.unit === undefined || dimension.unit === "" ? undefined : text(dimension.unit, "Dimension units") };
      });
      if (new Set(dimensions.map(dimension => dimension.name)).size !== dimensions.length) throw new Error("Duplicate image service dimensions.");
      return { name: text(variable.name, "Variable name"), unit, dimensions, attributes: { _FillValue: fill } };
    });
    if (new Set(variables.map(variable => variable.name)).size !== variables.length) throw new Error("Duplicate image service variables.");
    return variables;
  } catch (error) { throw new FieldError("invalid-metadata", `Invalid image service variables: ${String(error)}`); }
}

export class ImageServiceDataset implements FieldDataset {
  readonly metadata: FieldMetadata;
  private readonly lifetime = new AbortController();

  private constructor(private readonly url: URL, private readonly variables: Variable[]) {
    this.metadata = { defaultKind: "scalar", format: "arcgis", id: url.href, name: "Scientific image service",
      provenance: [{ id: url.href, label: url.href, url: url.href }], topology: { crs: "EPSG:4326", kind: "mesh" },
      variables: variables.map(variable => ({ id: variable.name, kind: "scalar", name: variable.name, units: variable.unit,
        axes: variable.dimensions.map(dimension => ({ name: dimension.name, length: dimension.values.length,
          coordinates: dimension.values.slice(), role: "other", units: dimension.unit })) })) };
  }

  static async open(source: string, signal?: AbortSignal): Promise<ImageServiceDataset> {
    const url = new URL(source);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new FieldError("invalid-request", "Image services require a public HTTP(S) URL.");
    url.search = "";
    url.hash = "";
    url.pathname = url.pathname.replace(/\/+$/u, "") + "/";
    const query = new URL("multidimensionalInfo", url);
    query.searchParams.set("f", "json");
    return new ImageServiceDataset(url, variablesFrom(await imageServiceDocument(query, 2 * 1024 * 1024, signal)));
  }

  close(): void { this.lifetime.abort(); }

  private selection(selection: FieldSelection): { variable: Variable; mosaicRule: string } {
    const variable = selection.variableId === undefined ? this.variables[0] : this.variables.find(value => value.name === selection.variableId);
    if (!variable) throw new FieldError("invalid-request", "Unknown image service variable.");
    if (Object.keys(selection.indices ?? {}).some(name => !variable.dimensions.some(dimension => dimension.name === name))) {
      throw new FieldError("invalid-request", "Unknown image service slice dimension.");
    }
    return { variable, mosaicRule: JSON.stringify({ multidimensionalDefinition: variable.dimensions.map(dimension => {
      const index = selection.indices?.[dimension.name] ?? 0;
      if (!Number.isSafeInteger(index) || index < 0 || index >= dimension.values.length) {
        throw new FieldError("invalid-request", `Invalid image service ${dimension.name} index.`);
      }
      return { variableName: variable.name, dimensionName: dimension.name, values: [dimension.values[index]], isSlice: true };
    }) }) };
  }

  async probe(request: FieldProbeRequest, signal?: AbortSignal): Promise<FieldProbe> {
    signal = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    signal.throwIfAborted();
    if (!Number.isFinite(request.longitude) || !Number.isFinite(request.latitude)
      || Math.abs(request.longitude) > 180 || Math.abs(request.latitude) > 90) throw new FieldError("invalid-request", "Invalid image service inspection location.");
    const { variable, mosaicRule } = this.selection(request);
    const url = new URL("getSamples", this.url);
    url.search = new URLSearchParams({ f: "json", geometryType: "esriGeometryPoint", returnFirstValueOnly: "true", mosaicRule,
      geometry: JSON.stringify({ x: request.longitude, y: request.latitude, spatialReference: { wkid: 4326 } }) }).toString();
    const doc = await imageServiceDocument(url, 65536, signal);
    if (!Array.isArray(doc.samples) || doc.samples.length > 1) throw new FieldError("invalid-metadata", "Image service inspection did not select one native sample.");
    const sample: unknown = doc.samples[0];
    if (doc.samples.length !== 0 && (sample === null || typeof sample !== "object" || Array.isArray(sample))) {
      throw new FieldError("invalid-metadata", "Image service returned an invalid native sample.");
    }
    const raw = doc.samples.length === 0 ? null : record(sample, "Native sample").value;
    const value = raw === null || raw === "NoData" ? NaN : Number(raw);
    if (raw !== null && raw !== "NoData" && (typeof raw !== "number" && typeof raw !== "string"
      || typeof raw === "string" && raw.trim() === "" || !Number.isFinite(value))) {
      throw new FieldError("invalid-metadata", "Image service returned an invalid native value.");
    }
    const fill = variable.attributes?._FillValue;
    return { units: variable.unit, value: Number.isFinite(value) && value !== fill
      && (fill === undefined || value !== Math.fround(fill)) ? value : null };
  }

  async read(request: FieldReadRequest, generation: number, signal?: AbortSignal): Promise<FieldBatch> {
    signal = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    signal.throwIfAborted();
    if (request.kind && request.kind !== "scalar" && request.kind !== "contours") throw new FieldError("unsupported", "Image services provide scalar or contour rasters.");
    const { variable, mosaicRule } = this.selection(request);
    const bounds = structuredClone(request.bounds ?? WORLD);
    const width = request.width ?? 1024;
    const height = request.height ?? 512;
    if (bounds.length !== 4 || !bounds.every(Number.isFinite) || bounds[0] < -180 || bounds[2] > 180
      || bounds[1] < -90 || bounds[3] > 90 || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]
      || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width * height > 4_194_304) {
      throw new FieldError("invalid-request", "Image services require ordered geographic bounds and at most 4,194,304 cells.");
    }
    const url = new URL("exportImage", this.url);
    url.search = new URLSearchParams({ bbox: bounds.join(","), bboxSR: "4326", imageSR: "4326", adjustAspectRatio: "false",
      size: `${width},${height}`, format: "tiff", pixelType: "F32", f: "image", mosaicRule,
      renderingRule: JSON.stringify({ rasterFunction: "None" }),
      interpolation: request.resampling === "nearest" ? "RSP_NearestNeighbor" : "RSP_BilinearInterpolation" }).toString();
    const response = await responseFor(url, signal);
    const bytes = await readBoundedResponse(response);
    const tiff = await fromArrayBuffer(bytes.buffer, signal).catch((error: unknown) => {
      signal.throwIfAborted();
      throw new FieldError("decode", `Image service did not return a valid GeoTIFF: ${String(error)}`);
    });
    try {
      const image = await tiff.getImage();
      const actual = new GeoTiffSampler(image).mapper.topology;
      const topology = rasterTopology(bounds, width, height);
      if (image.getWidth() !== width || image.getHeight() !== height || image.getSamplesPerPixel() !== 1
        || actual.kind !== "regular" || actual.crs !== topology.crs
        || actual.affine.some((value, index) => Math.abs(value - topology.affine[index]) > 1e-7)) {
        throw new FieldError("invalid-metadata", "Image service raster does not match its requested geographic sample grid.");
      }
      const raster = await image.readRasters({ samples: [0], interleave: true, signal });
      if (!(raster instanceof Float32Array) || raster.length !== width * height) {
        throw new FieldError("invalid-metadata", "Image service must return the requested Float32 samples and sample count.");
      }
      const values = raster;
      const mask = new Uint8Array(values.length);
      const noData = image.getGDALNoData();
      const markers = [noData, variable.attributes?._FillValue].flatMap(value => value === null || value === undefined ? [] : [Math.fround(value)]);
      let min = Infinity;
      let max = -Infinity;
      for (let index = 0; index < values.length; index++) {
        const value = values[index];
        if (!Number.isFinite(value) || markers.includes(value)) { values[index] = NaN; continue; }
        mask[index] = 1;
        min = Math.min(min, value);
        max = Math.max(max, value);
      }
      signal.throwIfAborted();
      const tile = { bounds, generation, height, kind: "scalar" as const, mask, width, values, units: variable.unit, topology,
        min: Number.isFinite(min) ? min : 0, max: Number.isFinite(max) ? max : 0 };
      return request.kind === "contours" || request.contourLevels ? contoursFromRaster(tile, request.contourLevels ?? [], generation) : tile;
    } finally { await tiff.close(); }
  }
}

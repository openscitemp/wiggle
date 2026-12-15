import { fromArrayBuffer, fromUrl } from "geotiff";
import { publicUrl, type Bounds, type Resource } from "./catalog.ts";
import type { DatasetDriver, Payload, Selection } from "./data.ts";
import { bodyBytes, responseFor } from "./transport.ts";

import { supportsResource } from "./dataset-protocol.ts";

function orderedBounds(bounds: readonly number[]): bounds is Bounds {
  return bounds.length === 4 && bounds.every(Number.isFinite) && bounds[0] < bounds[2] && bounds[1] < bounds[3];
}

async function readRaster(resource: Resource, selection: Selection, signal: AbortSignal): Promise<Payload> {
  const decoder = resource.metadata?.decoder as { wholeFile?: boolean; zeroIsNoData?: boolean } | undefined;
  const file = decoder?.wholeFile === true
    ? await fromArrayBuffer((await bodyBytes(await responseFor(resource.url, signal), 100 * 1024 * 1024, signal)).buffer, signal)
    : await fromUrl(publicUrl(resource.url), { cacheSize: 32, blockSize: 65_536, allowFullFile: false }, signal);
  try {
    const image = await file.getImage();
    const keys = image.getGeoKeys();
    const code = keys?.ProjectedCSTypeGeoKey ?? keys?.GeographicTypeGeoKey;
    const declared = resource.metadata?.horizontalCrs;
    const crs = typeof code === "number" && code > 0 && code !== 32767 ? "EPSG:" + code : declared;
    if (typeof crs !== "string" || declared && declared !== crs) throw new TypeError("Raster CRS is missing or inconsistent.");
    if (selection.bounds && (selection.crs ?? "EPSG:4326") !== crs) throw new TypeError("Raster window must use the source CRS.");
    const bounds = selection.bounds ?? image.getBoundingBox();
    if (!orderedBounds(bounds)) throw new RangeError("Invalid raster bounds.");
    const shape = selection.shape ?? [512, 512] as const;
    const [height, width] = shape;
    if (!shape.every(Number.isSafeInteger) || height < 1 || width < 1 || height * width > 4_194_304) {
      throw new RangeError("Raster window exceeds the cell budget.");
    }
    const band = selection.coordinates?.band ?? 0;
    if (typeof band !== "number" || !Number.isSafeInteger(band) || band < 0 || band >= image.getSamplesPerPixel()) {
      throw new RangeError("Raster band is unavailable.");
    }
    const raster = await file.readRasters({
      bbox: [...bounds], height, width, interleave: true, samples: [band], fillValue: Number.NaN, signal,
    });
    if (Array.isArray(raster)) throw new Error("Expected one interleaved raster band.");
    const noData = image.getGDALNoData();
    const values = Float32Array.from(raster);
    const mask = Uint8Array.from(values, value => Number.isFinite(value)
      && (noData === null || value !== Math.fround(noData)) && (!decoder?.zeroIsNoData || value !== 0) ? 1 : 0);
    const units = resource.metadata?.units;
    return { kind: "grid", values, mask, bounds, shape, crs, units: typeof units === "string" ? units : undefined };
  } finally { await file.close(); }
}

interface Feature { readonly type: "Feature"; readonly geometry: unknown }
function isFeature(value: unknown): value is Feature {
  return !!value && typeof value === "object" && "type" in value && value.type === "Feature" && "geometry" in value;
}

async function readFeatures(resource: Resource, selection: Selection, signal: AbortSignal): Promise<Payload> {
  if (selection.crs && selection.crs !== "EPSG:4326" || selection.bounds || selection.variable !== "features") {
    throw new TypeError("The GeoJSON reader provides whole feature collections in EPSG:4326.");
  }
  const bytes = await bodyBytes(await responseFor(resource.url, signal), 16 * 1024 * 1024, signal);
  const document: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!document || typeof document !== "object" || !("type" in document)
    || document.type !== "FeatureCollection" || "crs" in document || !("features" in document)
    || !Array.isArray(document.features) || !document.features.every(isFeature)) {
    throw new TypeError("Expected an RFC 7946 feature collection.");
  }
  return { kind: "features", crs: "EPSG:4326", features: document.features };
}

export const directDriver: DatasetDriver = {
  supports: supportsResource,
  read(resource, selection, signal) {
    signal.throwIfAborted();
    if (!supportsResource(resource)) throw new TypeError("Unsupported dataset resource.");
    if (resource.formats.includes("geotiff")) return readRaster(resource, selection, signal);
    if (resource.formats.includes("geojson")) return readFeatures(resource, selection, signal);
    return import("./netcdf-driver.ts").then(({ readNetcdf }) => readNetcdf(resource, selection, signal));
  },
};

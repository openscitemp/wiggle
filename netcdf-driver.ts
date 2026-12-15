import initialize, { open } from "@fieldglass/wasm";
import type { Resource } from "./catalog.ts";
import type { Payload, Selection } from "./data.ts";
import { bodyBytes, responseFor } from "./transport.ts";

let initialized: ReturnType<typeof initialize> | undefined;
const world = [-180, -90, 180, 90] as const;

export async function readNetcdf(resource: Resource, selection: Selection, signal: AbortSignal): Promise<Payload> {
  if (selection.crs && selection.crs !== "EPSG:4326") throw new TypeError("NetCDF windows use EPSG:4326.");
  const bytes = await bodyBytes(await responseFor(resource.url, signal), 100 * 1024 * 1024, signal);
  await (initialized ??= initialize().catch((error: unknown) => {
    initialized = undefined;
    throw error;
  }));
  signal.throwIfAborted();
  const dataset = open(bytes);
  try {
    const variable = dataset.variables().find(candidate => candidate.name === selection.variable);
    if (!variable) throw new Error("No drawable NetCDF variable: " + selection.variable);
    const dimensions = new Set(variable.dims.map(dimension => dimension.name));
    if (Object.keys(selection.coordinates ?? {}).some(name => !dimensions.has(name))) {
      throw new RangeError("Unknown NetCDF dimension.");
    }
    const sliceIndices = Uint32Array.from(variable.dims, dimension => {
      const index = selection.coordinates?.[dimension.name] ?? 0;
      if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= dimension.length) {
        throw new RangeError("Invalid index for dimension " + dimension.name);
      }
      return index;
    });
    const field = dataset.decodeSlice({
      variable: variable.index, xDim: variable.defaultXDim, yDim: variable.defaultYDim, sliceIndices,
    }, { dtype: "f32" });
    try {
      if (field.georef().kind === "latlon") {
        for (const alongDim of [variable.defaultXDim, variable.defaultYDim]) {
          const { coordinates } = dataset.decodeLine({ variable: variable.index, alongDim, sliceIndices }, { dtype: "f32" });
          if (!coordinates || coordinates.length < 3) continue;
          const first = coordinates[0];
          const last = coordinates[coordinates.length - 1];
          const tolerance = 2e-7 * Math.max(1, Math.abs(first), Math.abs(last));
          if (coordinates.some((value, index) => !Number.isFinite(value)
            || Math.abs(value - (first + (last - first) * index / (coordinates.length - 1))) > tolerance)) {
            throw new Error("Irregular geographic axes need a coordinate-aware reader.");
          }
        }
      }
      const bounds = selection.bounds ?? world;
      const [west, south, east, north] = bounds;
      const shape = selection.shape ?? [256, 512] as const;
      const [height, width] = shape;
      if (![west, south, east, north].every(Number.isFinite) || west < -180 || east > 180 || south < -90 || north > 90
        || west >= east || south >= north || !shape.every(Number.isSafeInteger) || width < 2 || height < 2
        || width * height > 4_194_304) throw new RangeError("Invalid or oversized NetCDF window.");
      const halfX = (east - west) / (2 * width);
      const halfY = (north - south) / (2 * height);
      const warped = dataset.warp(field, {
        bilinear: true, bounds: [south + halfY, north - halfY, west + halfX, east - halfX], width, height,
      });
      const units = field.units() ?? undefined;
      return { kind: "grid", shape, crs: "EPSG:4326", bounds, units, values: warped.values, mask: warped.mask };
    } finally { field.close(); }
  } finally { dataset.close(); }
}

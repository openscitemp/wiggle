import type { Resource } from "./catalog.ts";
import type { Bounds } from "./formats.ts";
import { DataError } from "./protocol.ts";

function validBounds(value: readonly number[]): value is Bounds {
  return value.length === 4 && value.every(Number.isFinite)
    && value[0] >= -180 && value[2] <= 180 && value[1] >= -90 && value[3] <= 90
    && value[0] < value[2] && value[1] < value[3];
}

export function geoMetSelection(resource: Resource, declaredUrl: string, kind: "features" | "coverage", bounds?: Bounds, limit?: number) {
  const selected = bounds !== undefined || limit !== undefined;
  const url = new URL(declaredUrl);
  const collection = resource.metadata?.collectionID;
  const protocol = kind === "features" ? "OGC API Features" : "OGC API Coverages";
  const endpoint = kind === "features" ? "items" : "coverage";
  const path = typeof collection === "string" && /^[\w.:-]+$/u.test(collection)
    && (url.pathname === `/collections/${collection}/${endpoint}` || url.pathname === `/collections/${encodeURIComponent(collection)}/${endpoint}`);
  if (url.origin !== "https://api.weather.gc.ca" || resource.metadata?.protocol !== protocol || !path || url.searchParams.getAll("f").join() !== "json") {
    if (!selected) return { url: declaredUrl };
    throw new DataError("invalid-selection", "Spatial selection requires a declared GeoMet collection route.");
  }
  if (selected && (url.searchParams.has("bbox-crs") || (bounds !== undefined && (!Array.isArray(bounds) || !validBounds(bounds))))) {
    throw new DataError("invalid-selection", "Select a WGS 84 bounding box ordered west, south, east, north without a different bbox CRS.");
  }
  const existing = url.searchParams.getAll("bbox");
  if (bounds && (kind === "coverage" || existing.length)) {
    const declared = existing.length === 1 ? existing[0].split(",").map(value => value.trim() ? Number(value) : NaN) : [];
    if (!validBounds(declared) || bounds[0] < declared[0] || bounds[1] < declared[1] || bounds[2] > declared[2] || bounds[3] > declared[3]) {
      throw new DataError("invalid-selection", "Choose a window contained within the declared sample bounding box.");
    }
  }
  if (kind === "features") {
    const choices = url.searchParams.getAll("limit");
    const declaredLimit = choices.length === 1 ? Number(choices[0]) : NaN;
    const count = limit ?? declaredLimit;
    if (!Number.isSafeInteger(declaredLimit) || declaredLimit < 1 || !Number.isSafeInteger(count) || count < 1 || count > 100
      || (count > declaredLimit && !bounds)) {
      throw new DataError("invalid-selection", "Use a bounding box when requesting more features than the declared sample, up to 100.");
    }
    if (bounds) url.searchParams.set("bbox", bounds.join(","));
    if (limit !== undefined) url.searchParams.set("limit", String(count));
    return { url: selected ? url.href : declaredUrl, featureLimit: count };
  }
  if (bounds) url.searchParams.set("bbox", bounds.join(","));
  const dates = url.searchParams.getAll("datetime");
  const fixedTimeLabel = dates.length === 1 && /^\d{4}(?:-(?:0[1-9]|1[0-2]))?$/u.test(dates[0]) ? dates[0] : undefined;
  return { url: selected ? url.href : declaredUrl, fixedTimeLabel };
}

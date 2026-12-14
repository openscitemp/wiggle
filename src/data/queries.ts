import { axis, type Bounds } from "../domain/geo.ts";
import type { ElevationFrame, TerrainModel } from "./protocols.ts";

export function sampleBounds(
  terrain: TerrainModel,
  bounds: Bounds,
  width: number,
  height: number,
  edges: boolean,
  signal?: AbortSignal,
): Promise<ElevationFrame> {
  const [west, south, east, north] = bounds;
  const spacingArcSeconds = 3_600 * Math.max(
    (east - west) / (width - Number(edges)),
    (north - south) / (height - Number(edges)),
  );
  return terrain.sample({
    longitudes: Float64Array.from(axis(west, east, width, edges)),
    latitudes: Float64Array.from(axis(north, south, height, edges)),
    spacingArcSeconds,
  }, signal);
}

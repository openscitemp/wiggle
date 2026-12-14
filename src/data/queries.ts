import { axis, type Bounds } from "../domain/geo.ts";
import type { ElevationFrame, ElevationGridQuery, ElevationQuery, ProgressReporter, TerrainModel } from "./protocols.ts";
import type { TerrainDataset } from "./terrain-dataset.ts";

export function boundsQuery(bounds: Bounds, width: number, height: number, edges: boolean): ElevationQuery {
  const [west, south, east, north] = bounds;
  const spacingArcSeconds = 3_600 * Math.max(
    (east - west) / (width - Number(edges)),
    (north - south) / (height - Number(edges)),
  );
  return {
    longitudes: Float64Array.from(axis(west, east, width, edges)),
    latitudes: Float64Array.from(axis(north, south, height, edges)),
    spacingArcSeconds,
  };
}

export function sampleBounds(
  terrain: TerrainModel, bounds: Bounds, width: number, height: number, edges: boolean, signal?: AbortSignal,
): Promise<ElevationFrame> {
  return terrain.sample(boundsQuery(bounds, width, height, edges), signal);
}

export async function sampleCoverageGrid(
  terrain: Pick<TerrainDataset, "sample" | "sources">, grid: ElevationGridQuery,
  signal?: AbortSignal, progress?: ProgressReporter,
): Promise<ElevationFrame> {
  const { bounds, width, height, edges } = grid;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= Number(edges)
    || height <= Number(edges) || width * height > 4_194_304) {
    throw new Error("Invalid elevation grid dimensions.");
  }
  const query = boundsQuery(bounds, width, height, edges);
  // Fine sources may cover only land, so allow coarser sources to fill their gaps.
  if (terrain.sources.slice(1).some(source => source.arcSeconds > query.spacingArcSeconds)) query.spacingArcSeconds = 0;
  const sample = () => terrain.sample(query, signal, progress);
  try {
    return await sample();
  } catch (error) {
    if (signal?.aborted) throw error;
    await new Promise<void>((resolve, reject) => {
      const abort = (): void => {
        clearTimeout(timer);
        reject(signal?.reason instanceof Error ? signal.reason : new DOMException("Grid read aborted.", "AbortError"));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", abort);
        resolve();
      }, 1_100);
      signal?.addEventListener("abort", abort, { once: true });
    });
    signal?.throwIfAborted();
    return sample();
  }
}

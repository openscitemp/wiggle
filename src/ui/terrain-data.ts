import { CACHE_VERSION } from "../common/version.ts";
import { createWorkerDataLoader, type TerrainModel } from "../data/index.ts";
import { ATLANTIC, atlanticLongitudes, type GeoPoint } from "../domain/geo.ts";

export const sourceStatesKey = ["terrain-source-states"] as const;

async function connectTerrainData() {
  const loader = createWorkerDataLoader();
  let terrain: TerrainModel;
  try { terrain = await loader.loadTerrain(new URL(`manifests/terrain.json?v=${CACHE_VERSION}`, document.baseURI)); }
  catch (error) { await loader.dispose(); throw error; }

  function overviewReading(point: GeoPoint) {
    return { elevation: terrain.elevationAt(point.longitude, point.latitude), source: terrain.overview };
  }
  return {
    bounds: { minWaterLevel: terrain.minWaterLevel, maxWaterLevel: terrain.maxWaterLevel },
    terrain,
    fields: loader.fields,
    scenarios: loader.scenarios,
    dispose: () => loader.dispose(),
    terrainSources: terrain.sources.slice(1),
    overviewReading,
    async inspect(point: GeoPoint, signal: AbortSignal) {
      const result = await terrain.sample({
        longitudes: Float64Array.of(point.longitude), latitudes: Float64Array.of(point.latitude), spacingArcSeconds: 0,
      }, signal);
      return {
        elevation: result.values[0] ?? terrain.elevationAt(point.longitude, point.latitude),
        source: terrain.sources[result.provenance[0] ?? 0] ?? terrain.overview,
      };
    },
    async profile(signal: AbortSignal) {
      const longitudes = Float64Array.from(atlanticLongitudes(15 / 3_600));
      const result = await terrain.sample({ longitudes, latitudes: Float64Array.of(ATLANTIC.latitude), spacingArcSeconds: 15 }, signal);
      return { longitudes, heights: result.values };
    },
    sources: () => terrain.sourceStates(),
    toggleSource: (index: number, enabled: boolean) => terrain.setSourceEnabled(index, enabled),
  };
}

export type TerrainData = Awaited<ReturnType<typeof connectTerrainData>>;
export type TerrainSourceState = Awaited<ReturnType<TerrainData["sources"]>>[number];

let connection: Promise<TerrainData> | undefined;

export function loadTerrainData(): Promise<TerrainData> {
  return connection ??= connectTerrainData().catch((error: unknown) => {
    connection = undefined;
    throw error;
  });
}

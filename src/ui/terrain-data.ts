import { CACHE_VERSION } from "../common/version.ts";
import { connectData } from "../data/worker-client.ts";
import { ATLANTIC, atlanticLongitudes, type GeoPoint } from "../domain/geo.ts";
import { snowReading } from "../domain/snow.ts";
import { duringLoad } from "./loading.ts";
import { mountViews, type ViewCallbacks, type ViewSurfaces } from "./view-adapter.ts";

export const sourceStatesKey = ["terrain-source-states"] as const;

async function connectTerrainData() {
  let bootstrapping = true;
  const { terrain, snow } = await connectData(
    new URL(`manifests/terrain.json?v=${CACHE_VERSION}`, document.baseURI),
    new URL(`manifests/snow.json?v=${CACHE_VERSION}`, document.baseURI),
    work => bootstrapping ? duringLoad(work) : work(() => undefined),
  ).finally(() => { bootstrapping = false; });
  const initialSnowSource = snow.sources[0];
  if (snow.times.length === 0 || !initialSnowSource) throw new Error("The snow source has no available data.");

  function overviewReading(point: GeoPoint) {
    return { elevation: terrain.elevationAt(point.longitude, point.latitude), source: terrain.overview };
  }
  return {
    bounds: { minWaterLevel: terrain.minWaterLevel, maxWaterLevel: terrain.maxWaterLevel, snowDays: snow.times.length },
    terrainSources: terrain.sources.slice(1),
    times: snow.times,
    initialSnowSource,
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
    snowOverview: (time: string, signal: AbortSignal) => snow.overview(time, signal),
    async snowAt(time: string, point: GeoPoint, signal: AbortSignal) {
      return snowReading(await snow.at(time, point, signal));
    },
    mountViews: (surfaces: ViewSurfaces, callbacks: ViewCallbacks) => mountViews(surfaces, terrain, callbacks),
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

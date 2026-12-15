import { CrossSectionView } from "./cross-section.ts";
import { FlatMapView } from "./flat-map.ts";
import { GlobeView } from "./globe.ts";
import type { ViewFactories } from "./protocols.ts";
import { defaultTerrainAppearance, type TerrainAppearanceProvider } from "./terrain-appearance.ts";

export function createViewFactories(appearance: TerrainAppearanceProvider = defaultTerrainAppearance): ViewFactories {
  return {
    flat: (target, context) => new FlatMapView(target, context.terrain, context.landmarks, context.select,
      context.detailLimit, context.reportError, context.refreshSources, context.viewportChanged, context.displayLoading, appearance.flat, context.clearError),
    globe: (target, marker, context) => new GlobeView(target, marker, context.terrain, context.landmarks, context.select,
      context.detailLimit, context.reportError, context.refreshSources, context.viewportChanged, context.displayLoading, appearance.globe, context.clearError),
    section: (target, context) => new CrossSectionView(target, context.select, appearance.section),
  };
}

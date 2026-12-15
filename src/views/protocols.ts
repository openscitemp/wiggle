import type { TerrainModel } from "../data/protocols.ts";
import type { GeoPoint } from "../domain/geo.ts";
import type { FieldLayer, FieldViewport } from "../fields/protocols.ts";

export interface FieldRenderer {
  setField(layer: FieldLayer): void;
  dispose(): void;
}

export interface MapRenderer extends FieldRenderer {
  draw(waterLevel: number | undefined, selection: GeoPoint): void;
  focus(point: GeoPoint): void | Promise<void>;
  reset(): void;
  setActive(active: boolean): void;
  sourcesChanged(): void;
  viewport(): FieldViewport | undefined;
  zoom(factor: number): void;
}

export interface FlatRenderer extends MapRenderer {
  setProjection(name: string): void;
}

export interface SectionRenderer extends FieldRenderer {
  draw(waterLevel: number | undefined, longitude: number, elevation: number): void;
  setSamples(longitudes: Float64Array, heights: Float32Array): void;
}

export interface DisplayProgress {
  ready: number;
  total: number;
}

export interface RendererContext {
  terrain: TerrainModel;
  landmarks: GeoPoint[];
  select: (point: GeoPoint) => void;
  displayLoading: (loading: boolean, progress?: DisplayProgress) => void;
  detailLimit: (reached: boolean, resolution: number) => void;
  reportError: (error: unknown) => void;
  clearError: () => void;
  refreshSources: () => void;
  viewportChanged: (moving: boolean) => void;
}

export interface ViewFactories {
  flat(target: HTMLElement, context: RendererContext): FlatRenderer;
  globe(target: HTMLElement, marker: HTMLElement, context: RendererContext): MapRenderer;
  section(target: HTMLCanvasElement, context: RendererContext): SectionRenderer;
}

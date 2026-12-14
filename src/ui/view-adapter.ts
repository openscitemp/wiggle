import type { FieldLayer, FieldViewport } from "../fields/protocols.ts";
import type { TerrainModel } from "../data/protocols.ts";
import type { GeoPoint } from "../domain/geo.ts";
import { CrossSectionView } from "../views/cross-section.ts";
import { FlatMapView } from "../views/flat-map.ts";
import { GlobeView } from "../views/globe.ts";
import { beginDisplayWork } from "./loading.ts";
import { activeWaterLevel, landmarks, type UiState } from "./ui-url.ts";

export interface ViewSurfaces {
  flat: HTMLElement;
  globe: { surface: HTMLElement; marker: HTMLElement };
  section: HTMLCanvasElement;
  stage: HTMLElement;
}

export interface ViewCallbacks {
  select: (point: GeoPoint) => void;
  detailLimit: (view: "flat" | "globe", reached: boolean, resolution: number) => void;
  reportError: (view: UiState["view"], error: unknown) => void;
  refreshSources: () => void;
  viewportChanged: (view: "flat" | "globe", moving: boolean) => void;
}

export function mountViews(surfaces: ViewSurfaces, terrain: TerrainModel,
  { select, detailLimit, reportError, refreshSources, viewportChanged }: ViewCallbacks) {
  let latest: { state: UiState; elevation: number } | undefined;
  let displayWork: ReturnType<typeof beginDisplayWork> | undefined;
  const finishDrawing = (): void => {
    displayWork?.finish();
    displayWork = undefined;
  };
  const displayLoading = (view: UiState["view"], loading: boolean): void => {
    if (view !== latest?.state.view) return;
    if (loading) displayWork ??= beginDisplayWork();
    else finishDrawing();
  };
  const flat = new FlatMapView(surfaces.flat, terrain, landmarks, select,
    (reached, resolution) => detailLimit("flat", reached, resolution), error => reportError("flat", error), refreshSources,
    moving => viewportChanged("flat", moving), loading => displayLoading("flat", loading));
  const globe = new GlobeView(surfaces.globe.surface, surfaces.globe.marker, terrain, landmarks, select,
    (reached, resolution) => detailLimit("globe", reached, resolution), error => reportError("globe", error), refreshSources,
    moving => viewportChanged("globe", moving), loading => displayLoading("globe", loading));
  const section = new CrossSectionView(surfaces.section, select);
  let frame = 0;
  const draw = (): void => {
    frame = 0;
    if (!latest) return;
    const { state, elevation } = latest;
    const waterLevel = activeWaterLevel(state);
    try {
      if (state.view === "section") section.draw(waterLevel, state.point.longitude, elevation);
      else ({ flat, globe })[state.view].draw(waterLevel, state.point);
    } catch (error) {
      reportError(state.view, error);
    }
  };
  const redraw = (): void => {
    if (frame === 0) frame = requestAnimationFrame(draw);
  };
  const observer = new ResizeObserver(() => {
    redraw();
    if (latest?.state.view !== "section" && latest) viewportChanged(latest.state.view, false);
  });
  observer.observe(surfaces.stage);
  return {
    viewport(view: UiState["view"]): FieldViewport | undefined {
      return view === "section" ? undefined : ({ flat, globe })[view].viewport();
    },
    update(state: UiState, elevation: number): void {
      const previous = latest?.state;
      latest = { state, elevation };
      if (state.view !== previous?.view) {
        finishDrawing();
        flat.setActive(state.view === "flat");
        globe.setActive(state.view === "globe");
      }
      if (state.projection !== (previous?.projection ?? "equirectangular")) flat.setProjection(state.projection);
      redraw();
    },
    setSamples(longitudes: Float64Array, heights: Float32Array): void {
      section.setSamples(longitudes, heights);
      redraw();
    },
    setField(layer: FieldLayer): void {
      if (!latest) return;
      const { view } = latest.state;
      if (view === "section") {
        section.setField(layer);
        if (!layer.batch) redraw();
      } else ({ flat, globe })[view].setField(layer);
    },
    sourcesChanged(): void {
      flat.sourcesChanged();
      globe.sourcesChanged();
      section.setSamples(new Float64Array(), new Float32Array());
    },
    focus(point: GeoPoint): void {
      flat.focus(point);
      void globe.focus(point).catch((error: unknown) => reportError("globe", error));
    },
    navigate(view: UiState["view"], factor?: number): void {
      if (view === "section") return;
      if (factor === undefined) ({ flat, globe })[view].reset();
      else ({ flat, globe })[view].zoom(factor);
    },
    dispose(): void {
      cancelAnimationFrame(frame);
      observer.disconnect();
      finishDrawing();
      latest = undefined;
      flat.dispose();
      globe.dispose();
      section.dispose();
    },
  };
}
export type ViewAdapter = ReturnType<typeof mountViews>;

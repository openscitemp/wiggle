import type { FieldLayer, FieldViewport } from "../fields/protocols.ts";
import type { TerrainModel } from "../data/protocols.ts";
import type { GeoPoint } from "../domain/geo.ts";
import { createViewFactories } from "../views/providers.ts";
import type { DisplayProgress, FieldRenderer, RendererContext, ViewFactories } from "../views/protocols.ts";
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
  clearError?: (view: UiState["view"]) => void;
  refreshSources: () => void;
  viewportChanged: (view: "flat" | "globe", moving: boolean) => void;
}

export function mountViews(surfaces: ViewSurfaces, terrain: TerrainModel,
  { select, detailLimit, reportError, clearError, refreshSources, viewportChanged }: ViewCallbacks,
  factories: ViewFactories = createViewFactories()) {
  let disposed = false;
  const reportViewError = (view: UiState["view"], error: unknown): void => {
    if (!disposed) reportError(view, error);
  };
  let latest: { state: UiState; elevation: number } | undefined;
  let displayWork: ReturnType<typeof beginDisplayWork> | undefined;
  const finishDrawing = (): void => {
    displayWork?.finish();
    displayWork = undefined;
  };
  const displayLoading = (view: UiState["view"], loading: boolean, progress?: DisplayProgress): void => {
    if (view !== latest?.state.view) return;
    if (!loading) {
      finishDrawing();
      return;
    }
    displayWork ??= beginDisplayWork();
    displayWork.coverage(progress?.ready ?? 0, progress?.total ?? 0);
  };
  const context = (view: UiState["view"]): RendererContext => ({
    terrain, landmarks, select, refreshSources,
    displayLoading: (loading, progress) => displayLoading(view, loading, progress),
    detailLimit: (reached, resolution) => { if (view !== "section") detailLimit(view, reached, resolution); },
    reportError: error => reportViewError(view, error),
    clearError: () => { if (!disposed) clearError?.(view); },
    viewportChanged: moving => { if (view !== "section") viewportChanged(view, moving); },
  });
  const mounted: FieldRenderer[] = [];
  const create = <Renderer extends FieldRenderer>(factory: () => Renderer): Renderer => {
    try {
      const renderer = factory();
      mounted.push(renderer);
      return renderer;
    } catch (error) {
      disposed = true;
      for (const renderer of mounted.reverse()) renderer.dispose();
      throw error;
    }
  };
  const flat = create(() => factories.flat(surfaces.flat, context("flat")));
  const globe = create(() => factories.globe(surfaces.globe.surface, surfaces.globe.marker, context("globe")));
  const section = create(() => factories.section(surfaces.section, context("section")));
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
      reportViewError(state.view, error);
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
      for (const [view, renderer] of [["flat", flat], ["globe", globe]] as const) {
        try {
          void Promise.resolve(renderer.focus(point)).catch((error: unknown) => reportViewError(view, error));
        } catch (error) {
          reportViewError(view, error);
        }
      }
    },
    navigate(view: UiState["view"], factor?: number): void {
      if (view === "section") return;
      if (factor === undefined) ({ flat, globe })[view].reset();
      else ({ flat, globe })[view].zoom(factor);
    },
    dispose(): void {
      disposed = true;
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

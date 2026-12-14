import type { QueryClient } from "@tanstack/react-query";
import { createStore } from "zustand/vanilla";
import type { GeoPoint } from "../domain/geo.ts";
import type { FieldLayer } from "../fields/protocols.ts";
import { fieldReading } from "./scientific-layer.ts";
import { duringLoad } from "./loading.ts";
import { selectPoint, type UiStore } from "./state.ts";
import { sourceStatesKey, type TerrainData } from "./terrain-data.ts";
import { initialPoint, type ViewName } from "./ui-url.ts";
import type { ViewAdapter, ViewSurfaces } from "./view-adapter.ts";

interface ControllerState {
  reading: ReturnType<TerrainData["overviewReading"]>;
  readingError?: string;
  fieldReadings: Record<string, { name: string; value: string }>;
  limits: Record<"flat" | "globe", { reached: boolean; resolution: number }>;
  errors: Partial<Record<ViewName, string>>;
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const pointKey = ({ longitude, latitude }: GeoPoint) => ["terrain-point", longitude, latitude] as const;

export function createTerrainController(data: TerrainData, ui: UiStore, queries: QueryClient) {
  const status = createStore<ControllerState>()(() => ({
    reading: data.overviewReading(ui.getState().point),
    limits: { flat: { reached: false, resolution: 0 }, globe: { reached: false, resolution: 0 } },
    fieldReadings: {}, errors: {},
  }));
  const layers = new Map<string, FieldLayer>();
  function readings(): ControllerState["fieldReadings"] {
    const result: ControllerState["fieldReadings"] = {};
    for (const layer of layers.values()) {
      const sample = fieldReading(layer, ui.getState().point);
      if (sample) result[layer.id] = sample;
    }
    return result;
  }
  let views: ViewAdapter | undefined;
  let inspection: { point: GeoPoint; reading?: ControllerState["reading"] } | undefined;
  let profile: AbortController | undefined;
  let profileReady = false;

  const refreshSources = (): void => { void queries.invalidateQueries({ queryKey: sourceStatesKey }); };
  function cancelInspection(): void {
    if (inspection) void queries.cancelQueries({ queryKey: pointKey(inspection.point), exact: true });
    inspection = undefined;
  }
  function selectedReading(): ControllerState["reading"] {
    const { point, widgets, view } = ui.getState();
    if (data.terrainSources.length === 0 || (view !== "section" && !widgets.includes("inspect"))) {
      cancelInspection();
    } else if (!inspection || point.longitude !== inspection.point.longitude || point.latitude !== inspection.point.latitude) {
      cancelInspection();
      status.setState({ readingError: undefined });
      const pending: NonNullable<typeof inspection> = inspection = { point };
      void queries.fetchQuery({
        queryKey: pointKey(point),
        queryFn: ({ signal }) => duringLoad(() => data.inspect(point, signal)),
        gcTime: 0,
      }).then(reading => {
        if (inspection !== pending) return;
        pending.reading = reading;
        sync();
        refreshSources();
      }).catch((error: unknown) => {
        if (inspection !== pending) return;
        status.setState({ readingError: message(error) });
        refreshSources();
      });
    }
    return inspection?.reading ?? data.overviewReading(point);
  }
  function setViewError(view: ViewName, error: unknown): void {
    if (views) status.setState(state => ({ errors: { ...state.errors, [view]: message(error) } }));
  }
  function syncProfile(view: ViewName): void {
    if (view !== "section") {
      profile?.abort();
      profile = undefined;
      return;
    }
    if (profile || profileReady || status.getState().errors.section) return;
    const request = profile = new AbortController();
    void duringLoad(() => data.profile(request.signal)).then(({ longitudes, heights }) => {
      if (profile !== request) return;
      profileReady = true;
      views?.setSamples(longitudes, heights);
    }).catch((error: unknown) => {
      if (profile === request) setViewError("section", error);
    }).finally(() => {
      if (profile !== request) return;
      profile = undefined;
      refreshSources();
    });
  }
  function sync(): void {
    if (!views) return;
    const state = ui.getState();
    const reading = selectedReading();
    status.setState({ reading, fieldReadings: readings() });
    views.update(state, reading.elevation);
    syncProfile(state.view);
  }
  return {
    status,
    mount(surfaces: ViewSurfaces): () => void {
      views = data.mountViews(surfaces, {
        select: point => selectPoint(ui, point),
        detailLimit: (view, reached, resolution) => {
          if (views) status.setState(state => ({ limits: { ...state.limits, [view]: { reached, resolution } } }));
        },
        reportError: setViewError,
        refreshSources,
      });
      const point = ui.getState().point;
      if (point !== initialPoint) views.focus(point);
      const unsubscribe = ui.subscribe((next, previous) => {
        if (next.view !== previous.view) {
          for (const id of layers.keys()) views?.setField({ id });
          layers.clear();
        }
        sync();
      });
      sync();
      return () => {
        unsubscribe();
        layers.clear();
        cancelInspection();
        profile?.abort();
        profile = undefined;
        profileReady = false;
        const mountedViews = views;
        views = undefined;
        mountedViews?.dispose();
      };
    },
    setField(layer: FieldLayer, view: ViewName): void {
      if (!views || view !== ui.getState().view) return;
      views.setField(layer);
      if (layer.batch) layers.set(layer.id, layer);
      else layers.delete(layer.id);
      status.setState({ fieldReadings: readings() });
    },
    setOpacity(id: string, opacity: number): void {
      const layer = layers.get(id);
      if (!layer) return;
      const updated = { ...layer, style: { ...layer.style, opacity } };
      views?.setField(updated);
      layers.set(id, updated);
    },
    sourcesChanged(): void {
      cancelInspection();
      profile?.abort();
      profile = undefined;
      profileReady = false;
      status.setState({ errors: {}, readingError: undefined });
      views?.sourcesChanged();
      sync();
    },
    focus(point: GeoPoint): void { selectPoint(ui, point); views?.focus(point); },
    restoreFocus(point: GeoPoint): void { views?.focus(point); },
    navigate(factor?: number): void { views?.navigate(ui.getState().view, factor); },
  };
}
export type TerrainController = ReturnType<typeof createTerrainController>;

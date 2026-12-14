import type { QueryClient } from "@tanstack/react-query";
import { createStore } from "zustand/vanilla";
import type { GeoPoint } from "../domain/geo.ts";
import { duringLoad } from "./loading.ts";
import { selectPoint, type UiStore } from "./state.ts";
import { sourceStatesKey, type TerrainData } from "./terrain-data.ts";
import { initialPoint, type ViewName } from "./ui-url.ts";
import type { ViewAdapter, ViewSurfaces } from "./view-adapter.ts";

interface ControllerState {
  reading: ReturnType<TerrainData["overviewReading"]>;
  readingError?: string;
  snowReading: string;
  snowStatus: string;
  snowSource: TerrainData["initialSnowSource"];
  snowAsset?: string;
  limits: Record<"flat" | "globe", { reached: boolean; resolution: number }>;
  errors: Partial<Record<ViewName, string>>;
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const pointKey = ({ longitude, latitude }: GeoPoint) => ["terrain-point", longitude, latitude] as const;
type SnowCoverage = Awaited<ReturnType<TerrainData["snowOverview"]>>;

export function createTerrainController(data: TerrainData, ui: UiStore, queries: QueryClient) {
  const status = createStore<ControllerState>()(() => ({
    reading: data.overviewReading(ui.getState().point),
    snowReading: "Off", snowStatus: "Off", snowSource: data.initialSnowSource,
    limits: { flat: { reached: false, resolution: 0 }, globe: { reached: false, resolution: 0 } },
    errors: {},
  }));
  let views: ViewAdapter | undefined;
  let inspection: { point: GeoPoint; reading?: ControllerState["reading"] } | undefined;
  let profile: AbortController | undefined;
  let profileReady = false;
  let snowController: AbortController | undefined;
  let coverage: SnowCoverage | undefined;
  let snowInspection: { point: GeoPoint; controller: AbortController; reading?: string } | undefined;
  let snowFailures = 0;
  let snowRetryTimer: ReturnType<typeof setTimeout> | undefined;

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
  function cancelSnowInspection(): void {
    snowInspection?.controller.abort();
    snowInspection = undefined;
  }
  function syncSnowReading(): void {
    const { widgets, point, snowDay } = ui.getState();
    if (!widgets.includes("inspect")) {
      cancelSnowInspection();
      return;
    }
    if (!widgets.includes("snow")) { status.setState({ snowReading: "Off" }); return; }
    if (!coverage) {
      status.setState({ snowReading: coverage === null ? "No observation for this date"
        : snowFailures > 0 ? "Data temporarily unavailable" : "Loading observation…" });
      return;
    }
    const time = data.times[snowDay - 1];
    if (!time) return;
    if (!snowInspection || point.longitude !== snowInspection.point.longitude || point.latitude !== snowInspection.point.latitude) {
      cancelSnowInspection();
      const pending: NonNullable<typeof snowInspection> = snowInspection = { point, controller: new AbortController() };
      void data.snowAt(time.key, point, pending.controller.signal).then(reading => {
        if (snowInspection !== pending) return;
        pending.reading = reading;
        syncSnowReading();
      }).catch(() => {
        if (snowInspection !== pending) return;
        pending.reading = "Land cover undetermined";
        syncSnowReading();
      });
    }
    status.setState({ snowReading: snowInspection?.reading ?? "Reading coverage…" });
  }
  function applySnow(next: SnowCoverage | undefined): void {
    coverage = next;
    cancelSnowInspection();
    status.setState({ snowAsset: next?.assetUrl, snowSource: next?.source ?? data.initialSnowSource });
    views?.setSnow(next ?? undefined);
  }
  function cancelSnow(): void {
    snowController?.abort();
    snowController = undefined;
    clearTimeout(snowRetryTimer);
    snowRetryTimer = undefined;
    snowFailures = 0;
  }
  function syncSnow(): void {
    const { widgets, snowDay } = ui.getState();
    if (!widgets.includes("snow")) {
      status.setState({ snowStatus: "Off", snowReading: "Off" });
      return;
    }
    if (coverage !== undefined || snowController || snowRetryTimer !== undefined) { syncSnowReading(); return; }
    const time = data.times[snowDay - 1];
    if (!time) return;
    const controller = snowController = new AbortController();
    status.setState({ snowStatus: "Loading snow coverage…" });
    syncSnowReading();
    void duringLoad(() => data.snowOverview(time.key, controller.signal)).then(result => {
      if (snowController !== controller) return;
      snowController = undefined;
      snowFailures = 0;
      status.setState({ snowStatus: result
        ? `Ready · ${360 / result.width}° map · ${result.nativeArcSeconds / 3_600}° source`
        : "No observation in the archive" });
      applySnow(result);
      syncSnowReading();
    }).catch(() => {
      if (snowController !== controller) return;
      snowController = undefined;
      const delay = Math.min(60_000, 1_000 * 2 ** snowFailures++);
      status.setState({ snowStatus: `Source unavailable · retrying in ${Math.ceil(delay / 1_000)}s` });
      syncSnowReading();
      snowRetryTimer = setTimeout(() => { snowRetryTimer = undefined; syncSnow(); }, delay);
    });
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
    status.setState({ reading });
    views.update(state, reading.elevation);
    syncProfile(state.view);
    syncSnow();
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
        if (next.snowDay !== previous.snowDay || next.widgets.includes("snow") !== previous.widgets.includes("snow")) {
          cancelSnow();
          applySnow(undefined);
        }
        sync();
      });
      sync();
      return () => {
        unsubscribe();
        cancelInspection();
        profile?.abort();
        profile = undefined;
        profileReady = false;
        cancelSnow();
        cancelSnowInspection();
        coverage = undefined;
        const mountedViews = views;
        views = undefined;
        mountedViews?.dispose();
      };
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

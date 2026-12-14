import { createStore } from "zustand/vanilla";
import type { GeoPoint } from "../domain/geo.ts";
import { initialPoint, onTransect, readUiState, uiUrl, type UiBounds, type UiState, type ViewName, type WidgetName } from "./ui-url.ts";

export function createUiStore(search = "", bounds?: UiBounds) {
  return createStore<UiState>()(() => readUiState(search, bounds));
}
export type UiStore = ReturnType<typeof createUiStore>;

export function changeView(store: UiStore, view: ViewName): void {
  const point = store.getState().point;
  store.setState({ view, point: view === "section" && !onTransect(point) ? initialPoint : point });
}

export function selectPoint(store: UiStore, point: GeoPoint): void {
  if (!Number.isFinite(point.longitude) || !Number.isFinite(point.latitude)
    || Math.abs(point.longitude) > 180 || Math.abs(point.latitude) > 90) return;
  store.setState(state => ({ point, view: state.view === "section" && !onTransect(point) ? "flat" : state.view }));
}

export function toggleWidget(store: UiStore, widget: WidgetName, enabled: boolean): void {
  store.setState(state => state.widgets.includes(widget) === enabled ? state : {
    widgets: enabled ? [...state.widgets, widget] : state.widgets.filter(name => name !== widget),
  });
}

export function connectHistory(
  store: UiStore,
  browser: Pick<Window, "location" | "history" | "addEventListener" | "removeEventListener">,
  bounds?: UiBounds,
  restoreFocus?: (point: GeoPoint) => void,
): () => void {
  let restoring = false;
  const unsubscribe = store.subscribe((state, previous) => {
    if (restoring) return;
    const current = new URL(browser.location.href);
    const url = uiUrl(state, current);
    if (url.href === uiUrl(previous, current).href) return;
    const discrete = state.view !== previous.view || state.projection !== previous.projection
      || state.widgets.join(",") !== previous.widgets.join(",")
      || state.point.longitude !== previous.point.longitude || state.point.latitude !== previous.point.latitude;
    browser.history[discrete ? "pushState" : "replaceState"](browser.history.state, "", url);
  });
  const restore = (): void => {
    restoring = true;
    try {
      const previous = store.getState().point;
      const state = readUiState(browser.location.search, bounds);
      store.setState(state, true);
      if (state.point.longitude !== previous.longitude || state.point.latitude !== previous.latitude) restoreFocus?.(state.point);
    } finally {
      restoring = false;
    }
  };
  browser.addEventListener("popstate", restore);
  return () => {
    unsubscribe();
    browser.removeEventListener("popstate", restore);
  };
}

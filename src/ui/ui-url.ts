import { ATLANTIC, type GeoPoint } from "../domain/geo.ts";

export type ViewName = "flat" | "globe" | "section";
export type ProjectionName = "equirectangular" | "equal-earth";
export type WidgetName = "water" | "snow" | "inspect" | "projection" | "navigation";
export const widgetNames: WidgetName[] = ["water", "snow", "inspect", "projection", "navigation"];
export const landmarks: GeoPoint[] = [
  { name: "Mid-Atlantic Ridge", longitude: -35, latitude: ATLANTIC.latitude },
  { name: "Carolina shelf", longitude: -76, latitude: ATLANTIC.latitude },
  { name: "Western Atlantic basin", longitude: -60, latitude: ATLANTIC.latitude },
  { name: "Mariana Trench", longitude: 142.2, latitude: 11.3 },
  { name: "Golden Gate", longitude: -122.4784, latitude: 37.818 },
  { name: "Swiss Alps", longitude: 7.962, latitude: 46.548 },
  { name: "Mount Everest", longitude: 86.925, latitude: 27.9881 },
  { name: "New York", type: "city", longitude: -74, latitude: 40.71 },
  { name: "Rotterdam", type: "city", longitude: 4.48, latitude: 51.92 },
  { name: "Mumbai", type: "city", longitude: 72.88, latitude: 19.08 },
  { name: "Jakarta", type: "city", longitude: 106.85, latitude: -6.18 },
  { name: "Sydney", type: "city", longitude: 151.21, latitude: -33.87 },
];
export const initialPoint = landmarks[0]!;

export interface UiState {
  view: ViewName;
  water: number;
  point: GeoPoint;
  projection: ProjectionName;
  snowDay: number;
  widgets: WidgetName[];
}

export interface UiBounds {
  minWaterLevel: number;
  maxWaterLevel: number;
  snowDays: number;
}

export function onTransect(point: GeoPoint): boolean {
  return point.latitude === ATLANTIC.latitude && point.longitude >= ATLANTIC.west && point.longitude <= ATLANTIC.east;
}

export function widgetAvailable(widget: WidgetName, view: ViewName): boolean {
  return widget === "projection" ? view === "flat" : widget !== "navigation" || view !== "section";
}

function finiteParam(params: URLSearchParams, key: string, fallback: number): number {
  const value = params.get(key);
  return value !== null && value.trim() !== "" && Number.isFinite(Number(value)) ? Number(value) : fallback;
}

export function readUiState(search: string, bounds?: UiBounds): UiState {
  const params = new URLSearchParams(search);
  const mode = params.get("view");
  const view = mode === "globe" || mode === "section" ? mode : "flat";
  const longitude = finiteParam(params, "lon", NaN);
  const latitude = finiteParam(params, "lat", NaN);
  let point = Math.abs(longitude) <= 180 && Math.abs(latitude) <= 90
    ? landmarks.find(place => place.longitude === longitude && place.latitude === latitude) ?? { longitude, latitude }
    : initialPoint;
  if (view === "section" && !onTransect(point)) point = initialPoint;
  const water = Math.round(finiteParam(params, "water", 0));
  const day = Math.round(finiteParam(params, "day", 15));
  return {
    view, point,
    water: bounds ? Math.min(bounds.maxWaterLevel, Math.max(bounds.minWaterLevel, water)) : water,
    projection: params.get("projection") === "equal-earth" ? "equal-earth" : "equirectangular",
    snowDay: Math.max(1, Math.min(bounds?.snowDays ?? Infinity, day)),
    widgets: [...new Set((params.get("widgets") ?? "").split(","))]
      .filter((name): name is WidgetName => widgetNames.includes(name as WidgetName)),
  };
}

export function uiUrl(state: UiState, current: URL): URL {
  const url = new URL(current);
  const initial = state.point.longitude === initialPoint.longitude && state.point.latitude === initialPoint.latitude;
  const values = {
    view: state.view === "flat" ? "" : state.view,
    water: state.water === 0 ? "" : String(state.water),
    lon: initial ? "" : String(state.point.longitude),
    lat: initial ? "" : String(state.point.latitude),
    projection: state.projection === "equirectangular" ? "" : state.projection,
    day: state.snowDay === 15 ? "" : String(state.snowDay),
    widgets: state.widgets.join(","),
  };
  for (const [key, value] of Object.entries(values)) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  return url;
}

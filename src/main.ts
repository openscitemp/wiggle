import "ol/ol.css";
import "cesium/Build/Cesium/Widgets/widgets.css";
import { CACHE_VERSION } from "./common/version.ts";
import { connectData } from "./data/worker-client.ts";
import type { SnowCoverage, SnowModel, SourceMetadata, TerrainModel } from "./data/protocols.ts";
import { ATLANTIC, atlanticLongitudes, axis, type GeoPoint } from "./domain/geo.ts";
import { snowIndex } from "./domain/snow.ts";
import { mountCacheReset, registerCacheWorker } from "./ui/cache-control.ts";
import { duringLoad } from "./ui/loading.ts";
import { mountSourceControls } from "./ui/source-controls.ts";
import { mountWidgetDock, type ViewName } from "./ui/widgets.ts";
import { CrossSectionView } from "./views/cross-section.ts";
import { FlatMapView } from "./views/flat-map.ts";
import { GlobeView } from "./views/globe.ts";

const MANIFEST_URL = new URL(`manifests/terrain.json?v=${CACHE_VERSION}`, document.baseURI);
const SNOW_MANIFEST_URL = new URL(`manifests/snow.json?v=${CACHE_VERSION}`, document.baseURI);
const landmarks: GeoPoint[] = [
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
const signedMetres = new Intl.NumberFormat("en", { maximumFractionDigits: 0, signDisplay: "exceptZero" });
const distanceMetres = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
const snowDate = new Intl.DateTimeFormat("en", { day: "numeric", month: "long", timeZone: "UTC" });

interface Reading {
  elevation: number;
  source: SourceMetadata;
}

function required<ElementType extends HTMLElement>(id: string): ElementType {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing interface element: #${id}`);
  return element as ElementType;
}

function coordinate(value: number, negative: string, positive: string): string {
  return `${Math.abs(value).toFixed(2)}° ${value < 0 ? negative : positive}`;
}

function resolutionText(arcSeconds: number): string {
  return arcSeconds < 60 ? `${arcSeconds}″` : `${arcSeconds / 60}′`;
}

function isView(value: string | undefined): value is ViewName {
  return value === "flat" || value === "globe" || value === "section";
}

function start(terrain: TerrainModel, snow: SnowModel): void {
  let mode: ViewName = "flat";
  let waterLevel = 0;
  let selection = landmarks[0];
  let inspection: { point: GeoPoint; reading?: Reading } | undefined;
  let profileRequest: Promise<void> | undefined;
  let snowController: AbortController | undefined;
  let snowCoverage: SnowCoverage | undefined;
  let snowFailures = 0;
  let snowRetryTimer: number | undefined;
  let snowSimulationDay = 15;
  let frame = 0;

  const number = required<HTMLInputElement>("water-number");
  const range = required<HTMLInputElement>("water-range");
  const place = required<HTMLSelectElement>("place");
  const stage = required<HTMLElement>("stage");
  const inspector = required<HTMLElement>("inspect-widget");
  const sourceLink = required<HTMLAnchorElement>("sample-source");
  const surface = required<HTMLElement>("sample-surface");
  const notice = required<HTMLElement>("sample-notice");
  const detailLimit = required<HTMLElement>("detail-limit");
  const snowDay = required<HTMLInputElement>("snow-day");
  const snowDateLabel = required<HTMLOutputElement>("snow-date");
  const snowStatus = required<HTMLElement>("snow-status");
  const snowToggle = required<HTMLInputElement>("snow-toggle");
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-view]"));
  const limits = {
    flat: { reached: false, resolutionArcSeconds: 0 },
    globe: { reached: false, resolutionArcSeconds: 0 },
  };
  const flat = new FlatMapView(required("flat-map"), terrain, snow, landmarks, select,
    (reached, resolutionArcSeconds) => setDetailLimit("flat", reached, resolutionArcSeconds));
  const globe = new GlobeView(required("map-panel"), terrain, landmarks, select, duringLoad,
    (reached, resolutionArcSeconds) => setDetailLimit("globe", reached, resolutionArcSeconds));
  const section = new CrossSectionView(required<HTMLCanvasElement>("profile"), select);
  const maps = { flat, globe };
  const updateWidgets = mountWidgetDock(required("widget-menu"), required("terrain-widgets"), redraw);
  const refreshSources = mountSourceControls(required("source-controls"), terrain, () => {
    inspection = undefined;
    profileRequest = undefined;
    flat.sourcesChanged();
    globe.sourcesChanged();
    if (mode === "section") changeView(mode);
    redraw();
  }, { input: snowToggle, source: snow.source, status: snowStatus });
  required<HTMLAnchorElement>("snow-source").href = snow.source.citationUrl;
  required<HTMLAnchorElement>("snow-model").href = snow.modelCitationUrl;

  for (const input of [number, range]) {
    input.min = String(terrain.minWaterLevel);
    input.max = String(terrain.maxWaterLevel);
    input.value = "0";
  }
  landmarks.forEach((landmark, index) => place.add(new Option(landmark.name, String(index))));
  place.value = "0";

  function setDetailLimit(view: "flat" | "globe", reached: boolean, resolutionArcSeconds: number): void {
    limits[view] = { reached, resolutionArcSeconds };
    if (mode === view) renderDetailLimit();
  }

  function renderDetailLimit(): void {
    const limit = mode === "section" ? undefined : limits[mode];
    if (limit) {
      detailLimit.textContent = `Maximum detail reached · ${resolutionText(limit.resolutionArcSeconds)}`;
    }
    detailLimit.hidden = !limit?.reached;
  }

  function selectedReading(): Reading {
    const needsDetail = terrain.sources.length > 1 && (mode === "section" || !inspector.hidden);
    if (needsDetail && inspection?.point !== selection) {
      const pending: { point: GeoPoint; reading?: Reading } = inspection = { point: selection };
      const query = {
        longitudes: Float64Array.of(selection.longitude),
        latitudes: Float64Array.of(selection.latitude),
        spacingArcSeconds: 0,
      };
      void duringLoad(() => terrain.sample(query)).then(result => {
        const provenance = result.provenance[0] ?? 0;
        pending.reading = {
          elevation: result.values[0] ?? terrain.elevationAt(selection.longitude, selection.latitude),
          source: terrain.sources[provenance] ?? terrain.overview,
        };
        if (inspection === pending) redraw();
      }).catch(() => undefined).finally(() => void refreshSources());
    }
    return inspection?.point === selection && inspection.reading
      ? inspection.reading
      : { elevation: terrain.elevationAt(selection.longitude, selection.latitude), source: terrain.overview };
  }

  function draw(): void {
    frame = 0;
    const { longitude, latitude } = selection;
    const { elevation, source } = selectedReading();
    const resolution = resolutionText(source.arcSeconds);
    const clearance = elevation - waterLevel;
    const distance = Math.abs(clearance);
    required("coordinates").textContent = `${coordinate(latitude, "S", "N")}, ${coordinate(longitude, "W", "E")}`;
    required("sample-grid").textContent = `Elevation (${resolution})`;
    required("sample-height").textContent = `${signedMetres.format(elevation)} m`;
    sourceLink.textContent = source.name;
    sourceLink.href = source.citationUrl;
    surface.textContent = source.surface ?? "";
    surface.hidden = source.surface === undefined;
    notice.textContent = source.notice ?? "";
    notice.hidden = source.notice === undefined;
    renderSnowReading(elevation);
    required("sample-status").textContent = clearance < 0 ? "Submerged" : clearance > 0 ? "Exposed" : "Waterline";
    required("sample-clearance").textContent = clearance === 0
      ? "At the water level"
      : `${distance < 1 ? "<1" : distanceMetres.format(distance)} m ${clearance < 0 ? "below" : "above"} water`;
    if (mode === "section") section.draw(waterLevel, longitude, elevation);
    else maps[mode].draw(waterLevel, selection);
    syncSnow();
  }

  function redraw(): void {
    if (frame === 0) frame = requestAnimationFrame(draw);
  }

  function select(point: GeoPoint): void {
    selection = point;
    const index = landmarks.indexOf(point);
    place.value = index < 0 ? "" : String(index);
    redraw();
  }

  function changeView(next: ViewName): void {
    mode = next;
    renderDetailLimit();
    if (next === "section" && (selection.latitude !== ATLANTIC.latitude
      || selection.longitude < ATLANTIC.west || selection.longitude > ATLANTIC.east)) select(landmarks[0]);
    if (next === "section") {
      profileRequest ??= duringLoad(async () => {
        const longitudes = Float64Array.from(atlanticLongitudes(15 / 3_600));
        const result = await terrain.sample({
          longitudes,
          latitudes: Float64Array.of(ATLANTIC.latitude),
          spacingArcSeconds: 15,
        });
        section.setSamples(longitudes, result.values);
      }).then(redraw).catch(() => {
        profileRequest = undefined;
        void refreshSources();
      });
    }
    required("flat-map").hidden = next !== "flat";
    required("map-panel").hidden = next !== "globe";
    required("section-panel").hidden = next !== "section";
    for (const tab of tabs) tab.setAttribute("aria-pressed", String(tab.dataset.view === next));
    updateWidgets(next);
    redraw();
  }

  function setWaterLevel(value: number, updateNumber = true): void {
    waterLevel = Math.min(terrain.maxWaterLevel, Math.max(terrain.minWaterLevel, Math.round(value)));
    range.value = String(waterLevel);
    if (updateNumber) number.value = String(waterLevel);
    redraw();
  }

  function applySnow(coverage: SnowCoverage | undefined): void {
    snowCoverage = coverage;
    flat.setSnow(coverage);
    globe.setSnow(coverage);
    section.setSnow(coverage);
    redraw();
  }

  function renderSnowReading(elevation: number): void {
    const reading = required("sample-snow");
    if (!snowToggle.checked) {
      reading.textContent = "Off";
      return;
    }
    if (!snowCoverage) {
      reading.textContent = snowFailures > 0 ? "Data temporarily unavailable" : "Loading climate normals…";
      return;
    }
    if (elevation <= waterLevel) {
      reading.textContent = "Not modeled over water";
      return;
    }
    const cell = snowIndex(snowCoverage, selection.longitude, selection.latitude);
    const equivalent = snowCoverage.snowWaterEquivalent[cell] ?? 0;
    if (!(equivalent >= 1)) {
      reading.textContent = "Snow-free";
      return;
    }
    const persistent = (snowCoverage.persistent[cell] ?? 0) > 0;
    reading.textContent = `${persistent ? "Persistent" : "Seasonal"} snow · ${Math.round(equivalent)} kg/m² SWE`
      + ` · ${snowCoverage.snowDays[cell] ?? 0} days/year`;
  }

  function syncSnow(): void {
    if (!snowToggle.checked) {
      snowController?.abort();
      snowController = undefined;
      window.clearTimeout(snowRetryTimer);
      snowRetryTimer = undefined;
      snowFailures = 0;
      snowStatus.textContent = "Off";
      if (snowCoverage) applySnow(undefined);
      return;
    }
    if (snowCoverage || snowController || snowRetryTimer !== undefined) return;
    const controller = snowController = new AbortController();
    snowStatus.textContent = "Loading climate normals and simulating…";
    const query = {
      dayOfYear: snowSimulationDay,
      longitudes: Float64Array.from(axis(-180, 180, snow.width, false)),
      latitudes: Float64Array.from(axis(90, -90, snow.height, false)),
    };
    void snow.sample(query, controller.signal).then(result => {
      if (controller.signal.aborted || snowController !== controller) return;
      snowFailures = 0;
      snowStatus.textContent = `Ready · ${360 / snow.width}° working grid`;
      applySnow({ ...result, width: snow.width, height: snow.height });
    }).catch(error => {
      if (controller.signal.aborted) return;
      console.error("Snow simulation failed.", error);
      snowFailures++;
      const delay = Math.min(60_000, 1_000 * 2 ** (snowFailures - 1));
      snowStatus.textContent = `Climate source unavailable · retrying in ${Math.ceil(delay / 1_000)}s`;
      snowRetryTimer = window.setTimeout(() => {
        snowRetryTimer = undefined;
        redraw();
      }, delay);
    }).finally(() => {
      if (snowController === controller) snowController = undefined;
      redraw();
    });
  }

  function setSnowDay(day: number): void {
    snowSimulationDay = Math.max(1, Math.min(365, Math.round(day)));
    snowDay.value = String(snowSimulationDay);
    snowDateLabel.value = snowDate.format(new Date(Date.UTC(2001, 0, snowSimulationDay)));
    snowController?.abort();
    snowController = undefined;
    window.clearTimeout(snowRetryTimer);
    snowRetryTimer = undefined;
    snowFailures = 0;
    applySnow(undefined);
  }

  for (const tab of tabs) tab.addEventListener("click", () => {
    if (isView(tab.dataset.view)) changeView(tab.dataset.view);
  });
  required<HTMLSelectElement>("projection").addEventListener("change", event => {
    flat.setProjection((event.currentTarget as HTMLSelectElement).value);
  });
  required("zoom-in").addEventListener("click", () => mode !== "section" && maps[mode].zoom(1.35));
  required("zoom-out").addEventListener("click", () => mode !== "section" && maps[mode].zoom(1 / 1.35));
  required("reset-view").addEventListener("click", () => mode !== "section" && maps[mode].reset());
  range.addEventListener("input", () => setWaterLevel(range.valueAsNumber));
  snowDay.addEventListener("input", () => setSnowDay(snowDay.valueAsNumber));
  number.addEventListener("input", () => {
    if (number.validity.valid && Number.isFinite(number.valueAsNumber)) setWaterLevel(number.valueAsNumber, false);
  });
  number.addEventListener("change", () => setWaterLevel(Number.isFinite(number.valueAsNumber)
    ? number.valueAsNumber : waterLevel));
  place.addEventListener("change", () => {
    const point = landmarks[Number(place.value)];
    if (!point) return;
    if (mode === "section" && point.latitude !== ATLANTIC.latitude) changeView("flat");
    select(point);
    flat.focus(point);
    void globe.focus(point);
  });
  new ResizeObserver(redraw).observe(stage);
  required<HTMLButtonElement>("tools-toggle").disabled = false;
  for (const tab of tabs) tab.disabled = false;
  changeView(mode);
  setSnowDay(snowSimulationDay);
}

mountCacheReset(required<HTMLButtonElement>("clear-caches"));
void registerCacheWorker().catch(console.error);

try {
  const { terrain, snow } = await connectData(MANIFEST_URL, SNOW_MANIFEST_URL, duringLoad);
  start(terrain, snow);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const alert = required("error");
  alert.textContent = `Wiggle could not open the Earth view. ${message}`;
  alert.hidden = false;
  console.error(error);
}

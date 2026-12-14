import "ol/ol.css";
import "cesium/Build/Cesium/Widgets/widgets.css";
import { CACHE_VERSION } from "./common/version.ts";
import { connectData } from "./data/worker-client.ts";
import type {
  CoverageFrame, CoverageSample, SourceMetadata, TemporalCoverageDataset, TerrainModel,
} from "./data/protocols.ts";
import { ATLANTIC, atlanticLongitudes, type GeoPoint } from "./domain/geo.ts";
import { snowReading } from "./domain/snow.ts";
import { mountCacheReset, registerCacheWorker } from "./ui/cache-control.ts";
import { duringLoad } from "./ui/loading.ts";
import { mountSourceControls } from "./ui/source-controls.ts";
import { mountWidgetDock, type ViewName } from "./ui/widgets.ts";
import { CrossSectionView } from "./views/cross-section.ts";
import { FlatMapView } from "./views/flat-map.ts";
import { GlobeView } from "./views/globe.ts";

const MANIFEST_URL = new URL(`manifests/terrain.json?v=${CACHE_VERSION}`, document.baseURI);
const SNOW_OBSERVATION_MANIFEST_URL = new URL(
  `manifests/snow-observations.json?v=${CACHE_VERSION}`,
  document.baseURI,
);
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

function start(
  terrain: TerrainModel,
  observationsReady: Promise<TemporalCoverageDataset>,
): void {
  let observations: TemporalCoverageDataset | null = null;
  let observationError: Error | null = null;
  let mode: ViewName = "flat";
  let waterLevel = 0;
  let selection = landmarks[0];
  let inspection: { point: GeoPoint; reading?: Reading } | undefined;
  let profileRequest: Promise<void> | undefined;
  let observationController: AbortController | undefined;
  let snowObservation: CoverageFrame | null | undefined;
  let observationInspection: { point: GeoPoint; controller: AbortController; sample?: CoverageSample } | undefined;
  let observationFailures = 0;
  let observationRetryTimer: number | undefined;
  let observationTimeIndex = 0;
  let activeObservationSource: SourceMetadata = {
    name: "Satellite snow observations", citationUrl: SNOW_OBSERVATION_MANIFEST_URL.href, arcSeconds: 0,
  };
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
  const observationTime = required<HTMLInputElement>("snow-observation-time");
  const observationDateLabel = required<HTMLOutputElement>("snow-observation-date");
  const observationStatus = required<HTMLElement>("snow-observation-status");
  const observationToggle = required<HTMLInputElement>("snow-observation-toggle");
  const observationAsset = required<HTMLAnchorElement>("snow-observation-asset");
  observationTime.disabled = true;
  observationStatus.textContent = "Loading sources…";
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-view]"));
  const limits = {
    flat: { reached: false, resolutionArcSeconds: 0 },
    globe: { reached: false, resolutionArcSeconds: 0 },
  };
  const flat = new FlatMapView(required("flat-map"), terrain, landmarks, select,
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
  }, { input: observationToggle, source: () => activeObservationSource, status: observationStatus });
  const observationSource = required<HTMLAnchorElement>("snow-observation-source");
  renderObservationSource();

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
    renderSnowObservation();
    required("sample-status").textContent = clearance < 0 ? "Submerged" : clearance > 0 ? "Exposed" : "Waterline";
    required("sample-clearance").textContent = clearance === 0
      ? "At the water level"
      : `${distance < 1 ? "<1" : distanceMetres.format(distance)} m ${clearance < 0 ? "below" : "above"} water`;
    if (mode === "section") section.draw(waterLevel, longitude, elevation);
    else maps[mode].draw(waterLevel, selection);
    syncSnowObservation();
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

  function applySnowObservation(coverage: CoverageFrame | null | undefined): void {
    snowObservation = coverage;
    if (coverage) {
      activeObservationSource = coverage.source;
      renderObservationSource();
    }
    observationInspection?.controller.abort();
    observationInspection = undefined;
    observationAsset.hidden = !coverage;
    if (coverage) observationAsset.href = coverage.assetUrl;
    flat.setSnowObservation(coverage ?? undefined);
    globe.setSnowObservation(coverage ?? undefined);
    section.setSnowObservation(coverage ?? undefined);
    redraw();
  }

  function renderObservationSource(): void {
    observationSource.textContent = activeObservationSource.name;
    observationSource.href = activeObservationSource.citationUrl;
  }

  function renderSnowObservation(): void {
    const reading = required("sample-snow-observation");
    if (!observationToggle.checked) {
      reading.textContent = "Off";
      return;
    }
    const dataset = observations;
    if (!dataset) {
      reading.textContent = observationError ? "Observations unavailable" : "Loading sources…";
      return;
    }
    if (!snowObservation) {
      reading.textContent = snowObservation === null ? "No observation for this date"
        : observationFailures > 0 ? "Data temporarily unavailable" : "Loading observation…";
      return;
    }
    if (inspector.hidden) return;
    if (observationInspection?.point !== selection) {
      observationInspection?.controller.abort();
      const controller = new AbortController();
      const pending: NonNullable<typeof observationInspection> = observationInspection = { point: selection, controller };
      const time = dataset.times[observationTimeIndex];
      if (!time) throw new Error("The selected snow time is unavailable.");
      void dataset.at(time.key, selection, controller.signal).then(sample => {
        pending.sample = sample;
        if (observationInspection === pending) redraw();
      }).catch(error => {
        if (controller.signal.aborted) return;
        console.error("Snow observation could not be sampled.", error);
        pending.sample = { status: "unknown" };
        if (observationInspection === pending) redraw();
      });
    }
    const sample = observationInspection?.sample;
    reading.textContent = sample === undefined ? "Reading coverage…" : snowReading(sample);
  }

  function cancelObservationRequest(): void {
    observationController?.abort();
    observationController = undefined;
    window.clearTimeout(observationRetryTimer);
    observationRetryTimer = undefined;
    observationFailures = 0;
  }

  function syncSnowObservation(): void {
    const dataset = observations;
    if (!dataset) {
      cancelObservationRequest();
      observationStatus.textContent = observationError ? "Unavailable" : "Loading sources…";
      if (snowObservation !== undefined) applySnowObservation(undefined);
      return;
    }
    if (!observationToggle.checked) {
      cancelObservationRequest();
      observationStatus.textContent = "Off";
      if (snowObservation !== undefined) applySnowObservation(undefined);
      return;
    }
    if (snowObservation !== undefined || observationController || observationRetryTimer !== undefined) return;
    const controller = observationController = new AbortController();
    const time = dataset.times[observationTimeIndex];
    if (!time) throw new Error("The selected snow time is unavailable.");
    observationStatus.textContent = "Loading satellite observation…";
    void dataset.overview(time.key, controller.signal).then(result => {
      if (controller.signal.aborted || observationController !== controller) return;
      observationFailures = 0;
      observationStatus.textContent = result
        ? `Ready · ${360 / result.width}° map · ${result.nativeArcSeconds / 3_600}° source`
        : "No observation in the archive";
      applySnowObservation(result);
    }).catch(error => {
      if (controller.signal.aborted) return;
      console.error("Snow observation could not be loaded.", error);
      observationFailures++;
      const delay = Math.min(60_000, 1_000 * 2 ** (observationFailures - 1));
      observationStatus.textContent = `Source unavailable · retrying in ${Math.ceil(delay / 1_000)}s`;
      observationRetryTimer = window.setTimeout(() => {
        observationRetryTimer = undefined;
        redraw();
      }, delay);
    }).finally(() => {
      if (observationController === controller) observationController = undefined;
      redraw();
    });
  }

  function setObservationTime(position: number): void {
    const dataset = observations;
    if (!dataset) return;
    observationTimeIndex = Math.max(0, Math.min(dataset.times.length - 1, Math.round(position) - 1));
    observationTime.value = String(observationTimeIndex + 1);
    const time = dataset.times[observationTimeIndex];
    if (!time) throw new Error("The selected snow time is unavailable.");
    observationDateLabel.value = time.label;
    cancelObservationRequest();
    applySnowObservation(undefined);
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
  observationTime.addEventListener("input", () => setObservationTime(observationTime.valueAsNumber));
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
  void observationsReady.then(dataset => {
    const source = dataset.sources[0];
    if (!source || dataset.times.length === 0) throw new Error("The snow observation source has no available data.");
    observations = dataset;
    activeObservationSource = source;
    renderObservationSource();
    observationTime.max = String(dataset.times.length);
    observationTime.disabled = false;
    observationStatus.textContent = "Off";
    setObservationTime(dataset.times.length);
  }).catch((error: unknown) => {
    observationError = error instanceof Error ? error : new Error(String(error));
    observationStatus.title = observationError.message;
    observationStatus.textContent = "Unavailable";
    redraw();
  });
}

mountCacheReset(required<HTMLButtonElement>("clear-caches"));
void registerCacheWorker().catch(console.error);

try {
  const { terrain, snowObservations } = await connectData(
    MANIFEST_URL,
    SNOW_OBSERVATION_MANIFEST_URL,
    duringLoad,
  );
  start(terrain, snowObservations);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const alert = required("error");
  alert.textContent = `Wiggle could not open the Earth view. ${message}`;
  alert.hidden = false;
  console.error(error);
}

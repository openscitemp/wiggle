import { FlatView } from "./flat-view.js?v=6";
import { GlobeView } from "./globe-view.js?v=6";
import { SectionView } from "./section-view.js?v=6";
import { ATLANTIC, loadAtlantic, Terrain } from "./terrain.js?v=6";
import { duringLoad } from "./loading.js";

const byId = (id) => document.getElementById(id);
const terrainSource = new URL("./terrain/etopo-2022.json?v=6", import.meta.url);
const landmarks = [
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
const signedMeters = new Intl.NumberFormat("en", { maximumFractionDigits: 0, signDisplay: "exceptZero" });
const distanceMeters = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
const coordinate = (value, negative, positive) =>
  `${Math.abs(value).toFixed(2)}° ${value < 0 ? negative : positive}`;

function start(terrain) {
  let mode = "flat";
  let waterLevel = 0;
  let selection = landmarks[0];
  let inspected;
  let profileRequest;
  let frame = 0;

  const number = byId("water-number");
  const range = byId("water-range");
  const place = byId("place");
  const stage = byId("stage");
  const tools = byId("terrain-tools");
  const tabs = Array.from(document.querySelectorAll("[data-view]"));
  for (const input of [number, range]) {
    input.min = terrain.minWaterLevel;
    input.max = terrain.maxWaterLevel;
    input.value = 0;
  }
  for (const [i, landmark] of landmarks.entries()) {
    place.add(new Option(landmark.name, String(i)));
  }
  place.value = "0";

  function onTransect({ longitude, latitude }) {
    return latitude === ATLANTIC.latitude && longitude >= ATLANTIC.west && longitude <= ATLANTIC.east;
  }

  function measure() {
    if (terrain.sources.length > 1 && (mode === "section" || tools.matches(":popover-open"))
      && inspected?.point !== selection) {
      const sample = inspected = { point: selection };
      const { longitude, latitude } = selection;
      terrain.inspect(longitude, latitude).then(reading => {
        sample.reading = reading;
        if (inspected === sample) redraw();
      }, () => {});
    }
    return (inspected?.point === selection && inspected.reading)
      || { elevation: terrain.elevationAt(selection.longitude, selection.latitude), source: terrain.overview };
  }

  function draw() {
    frame = 0;
    const { longitude, latitude } = selection;
    const { elevation: value, source } = measure();
    const resolution = source.arcSeconds < 60 ? `${source.arcSeconds}″` : `${source.arcSeconds / 60}′`;
    const clearance = value - waterLevel;
    const distance = Math.abs(clearance);
    byId("coordinates").textContent = `${coordinate(latitude, "S", "N")}, ${coordinate(longitude, "W", "E")}`;
    byId("sample-grid").textContent = `Elevation (${resolution})`;
    byId("sample-height").textContent = `${signedMeters.format(value)} m`;
    byId("sample-source").textContent = source.name;
    byId("sample-status").textContent = clearance < 0 ? "Submerged" : clearance > 0 ? "Exposed" : "Waterline";
    byId("sample-clearance").textContent = clearance === 0
      ? "At the water level"
      : `${distance < 1 ? "<1" : distanceMeters.format(distance)} m ${clearance < 0 ? "below" : "above"} water`;
    if (mode === "section") section.draw(waterLevel, longitude, value);
    else maps[mode].draw(waterLevel, selection);
  }

  function redraw() {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  function select(point) {
    selection = point;
    const landmarkIndex = landmarks.indexOf(point);
    place.value = landmarkIndex === -1 ? "" : String(landmarkIndex);
    redraw();
  }

  const maps = {
    flat: new FlatView(byId("flat-map"), terrain, landmarks, select),
    globe: new GlobeView(byId("map-panel"), terrain, landmarks, select),
  };
  const section = new SectionView(byId("profile"), terrain, select);
  new ResizeObserver(redraw).observe(stage);
  const viewport = window.visualViewport;
  // The browser receives pinch gestures when its page is already magnified.
  const updatePageZoom = () => stage.classList.toggle("browser-zoomed", (viewport?.scale ?? 1) > 1.01);
  viewport?.addEventListener("resize", updatePageZoom);
  updatePageZoom();

  function changeView(next) {
    mode = next;
    const isSection = next === "section";
    if (isSection && !onTransect(selection)) {
      select(landmarks[0]);
    }
    if (isSection && terrain.sources.length > 1) {
      profileRequest ??= loadAtlantic(terrain).then(samples => {
        section.setSamples(samples);
        redraw();
      });
    }
    byId("flat-map").hidden = next !== "flat";
    byId("map-panel").hidden = next !== "globe";
    byId("section-panel").hidden = !isSection;
    byId("zoom-controls").hidden = isSection;
    byId("projection-control").hidden = next !== "flat";
    for (const tab of tabs) tab.setAttribute("aria-pressed", String(tab.dataset.view === next));
    redraw();
  }

  function setWaterLevel(next, updateNumber = true) {
    waterLevel = Math.min(terrain.maxWaterLevel, Math.max(terrain.minWaterLevel, Math.round(next)));
    range.value = waterLevel;
    if (updateNumber) number.value = waterLevel;
    redraw();
  }

  for (const tab of tabs) tab.addEventListener("click", () => changeView(tab.dataset.view));
  tools.addEventListener("toggle", redraw);
  byId("projection").addEventListener("change", (event) => maps.flat.setProjection(event.target.value));
  byId("zoom-in").addEventListener("click", () => maps[mode]?.zoom(1.35));
  byId("zoom-out").addEventListener("click", () => maps[mode]?.zoom(1 / 1.35));
  byId("reset-view").addEventListener("click", () => maps[mode]?.reset());
  range.addEventListener("input", () => setWaterLevel(range.valueAsNumber));
  number.addEventListener("input", () => {
    if (number.validity.valid && Number.isFinite(number.valueAsNumber)) setWaterLevel(number.valueAsNumber, false);
  });
  number.addEventListener("change", () => {
    setWaterLevel(Number.isFinite(number.valueAsNumber) ? number.valueAsNumber : waterLevel);
  });
  place.addEventListener("change", () => {
    if (place.value === "") return;
    const point = landmarks[Number(place.value)];
    if (mode === "section" && point.latitude !== ATLANTIC.latitude) changeView("flat");
    select(point);
    maps.flat.focus(point);
    maps.globe.focus(point);
  });

  const attribution = new Map(terrain.sources.map(source => [source.name, source]));
  for (const { name, citationUrl, notice } of attribution.values()) {
    const item = document.createElement("li");
    const link = document.createElement("a");
    link.textContent = name;
    link.href = citationUrl;
    item.append(link);
    if (notice) item.append(` · ${notice}`);
    byId("source").append(item);
  }
  byId("controls").disabled = false;
  byId("tools-toggle").disabled = false;
  for (const tab of tabs) tab.disabled = false;
  changeView(mode);
}

try {
  await duringLoad(async () => start(await Terrain.load(terrainSource, duringLoad)));
} catch (error) {
  byId("error").textContent = `Wiggle could not open the Earth view. ${error.message}`;
  byId("error").hidden = false;
  console.error(error);
}

import "ol/ol.css";
import "cesium/Build/Cesium/Widgets/widgets.css";
import type { TerrainModel } from "../src/data/protocols.ts";
import { mountViews, type ViewAdapter, type ViewSurfaces } from "../src/ui/view-adapter.ts";
import { readUiState, type ViewName } from "../src/ui/ui-url.ts";
import { createViewFactories } from "../src/views/providers.ts";
import { defaultTerrainAppearance, type TerrainAppearanceProvider } from "../src/views/terrain-appearance.ts";

const heights = Float32Array.of(-4_000, -500, 500, 4_000, -3_000, -250, 250, 3_000);
const overview = { arcSeconds: 324_000, citationUrl: "https://example.test/terrain", name: "Fixture terrain" };
const terrain = Object.freeze<TerrainModel>({
  heights, info: { width: 4, height: 2, horizontalCrs: "EPSG:4326", verticalDatum: "EGM2008", units: "m" }, overview, sources: [overview], minWaterLevel: -4_000, maxWaterLevel: 4_000,
  elevationAt: () => 500,
  match: () => Promise.resolve(null),
  sample: query => Promise.resolve({ values: new Float32Array(query.longitudes.length).fill(500),
    provenance: new Uint16Array(query.longitudes.length) }),
  sampleGrid: query => Promise.resolve({ values: new Float32Array(query.width * query.height).fill(500),
    provenance: new Uint16Array(query.width * query.height) }),
  setSourceEnabled: () => Promise.resolve([]), sourceStates: () => Promise.resolve([]),
});
let state = readUiState("?widgets=water&water=100");
const errors: string[] = [];
const counts = { flat: 0, globe: 0, draw: 0, disposed: 0, materialUpdates: 0, materialDisposed: 0, selected: 0 };
let views: ViewAdapter | undefined;
let surfaces: ViewSurfaces;
let loading = false;

function element<Type extends HTMLElement>(selector: string): Type {
  const result = document.querySelector<Type>(selector);
  if (!result) throw new Error(`Missing test surface ${selector}`);
  return result;
}

async function show(view: ViewName): Promise<void> {
  state = { ...state, view };
  surfaces.flat.hidden = view !== "flat";
  surfaces.globe.surface.hidden = view !== "globe";
  surfaces.section.hidden = view !== "section";
  views?.update(state, 500);
  await waitForPaint(view, 20);
}

async function waitForPaint(view: ViewName, readyFrames: number): Promise<void> {
  let settled = 0;
  for (let frame = 0; frame < 600; frame++) {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    if (errors.length > 0) throw new Error(errors.join("\n"));
    const canPaint = view === "section" || (!loading && views?.viewport(view) !== undefined);
    settled = canPaint ? settled + 1 : 0;
    if (settled >= readyFrames) return;
  }
  throw new Error(`Renderer did not settle: ${view}`);
}

function mount(alternate: boolean): void {
  views?.dispose();
  views = undefined;
  surfaces = { stage: element("#stage"), flat: element("#flat"),
    globe: { surface: element("#globe"), marker: element("#marker") }, section: element("#section") };
  const appearance: TerrainAppearanceProvider = alternate ? {
    flat: meters => {
      counts.flat++;
      const defaults = defaultTerrainAppearance.flat(meters);
      return { overview: { ...defaults.overview, color: "#d03090" }, detail: { ...defaults.detail, color: "#d03090" } };
    },
    globe: (C, scale) => {
      counts.globe++;
      const defaults = defaultTerrainAppearance.globe(C, scale);
      defaults.dispose();
      const material = C.Material.fromType("Color", { color: C.Color.fromCssColorString("#d03090") });
      return { ...defaults, material, dispose: () => { material.destroy(); counts.materialDisposed++; },
        update: () => { counts.materialUpdates++; } };
    },
    section: { waterFill: "#d03090", waterStroke: "#ffffff", rockFill: "#201050", rockStroke: "#ff00ff" },
  } : defaultTerrainAppearance;
  const builtins = createViewFactories(appearance);
  views = mountViews(surfaces, terrain, {
    select: () => { counts.selected++; }, detailLimit: () => undefined, refreshSources: () => undefined,
    reportError: (_view, error) => errors.push(String(error)), viewportChanged: () => undefined,
  }, {
    ...builtins,
    globe: (target, marker, context) => builtins.globe(target, marker, { ...context, displayLoading: pending => {
      loading = pending;
      context.displayLoading(pending);
    } }),
    flat: (target, context) => {
      if (context.terrain !== terrain) throw new Error("Renderer replaced the scientific model.");
      const renderer = builtins.flat(target, { ...context, displayLoading: pending => {
        loading = pending;
        context.displayLoading(pending);
      } });
      const draw = renderer.draw.bind(renderer);
      const dispose = renderer.dispose.bind(renderer);
      renderer.draw = (water, point) => { counts.draw++; draw(water, point); };
      renderer.dispose = () => { counts.disposed++; dispose(); };
      return renderer;
    },
  });
  views.setSamples(Float64Array.of(-80, -65, -50, -35, -20, -5), Float32Array.of(0, -2000, -4000, -1500, -3000, 0));
}

async function field(visible: boolean): Promise<void> {
  views?.setField({ id: "shared-overlay", batch: visible ? {
    kind: "lines", generation: 1, positions: Float32Array.of(-70, 25, -10, 45),
  } : undefined, style: { colors: ["#ffffff", "#ffffff", "#ffffff"] } });
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

const scalarColors = ["#ffffff00", "#ffffff", "#ffffff"] as const;
async function scalar(mode?: "transparent" | "ranged" | "masked" | "zero" | "wide", expectUnchanged = false, updateView = true): Promise<void> {
  const values = Float32Array.of(1, 1, 1, 1000, 1, 1, 1, 0);
  if (mode === "zero") values.fill(0);
  views?.setField({ id: "scalar-overlay", batch: mode ? {
    kind: "scalar", generation: 1, bounds: [-180, -90, 180, 90], width: 4, height: 2, values,
    mask: new Uint8Array(8).fill(mode === "masked" ? 0 : 1), min: 0, max: mode === "masked" ? 0 : 1000,
    topology: { kind: "regular", crs: "EPSG:4326", width: 4, height: 2, affine: [-135, 45, 90, -90] },
  } : undefined, style: { opacity: 1, interpolation: "nearest", colorRange: mode === "wide" ? [0, 4] : [0, 1],
    colors: mode === "transparent" ? ["#ffffff00", "#ffffff00", "#ffffff00"] : scalarColors } });
  if (values[3] !== (mode === "zero" ? 0 : 1000) || values[7] !== 0) throw new Error("Rendering mutated scientific values.");
  if (updateView) views?.update(state, 500);
  // An initially invisible layer must have time to paint before equal pixels can pass.
  await waitForPaint(state.view, expectUnchanged ? 20 : 2);
}

function dispose() {
  views?.dispose();
  views = undefined;
  if (heights.some((value, index) => value !== [-4_000, -500, 500, 4_000, -3_000, -250, 250, 3_000][index])) {
    throw new Error("A renderer changed terrain samples.");
  }
  return { errors, counts, remainingMaps: surfaces.flat.querySelectorAll(".ol-viewport").length,
    remainingGlobes: surfaces.globe.surface.querySelectorAll("canvas").length };
}

// Test-only entry, compiled in memory by visualization-browser.ts and never shipped with the app.
export const visualizationCheck = { mount, show, field, scalar, dispose };
declare global { interface Window { visualizationCheck: typeof visualizationCheck } }
window.visualizationCheck = visualizationCheck;

import { FieldError, type FieldLayerStyle, type FieldSource, type OpenFieldResult, type ScientificFieldService } from "../fields/protocols.ts";
import type { ScenarioGrid, ScenarioInput, ScenarioService } from "./protocols.ts";
import { POWER_CLIMATOLOGY } from "../data/scientific-catalog.ts";

export interface ScenarioProfile {
  id: string;
  name: string;
  model: string;
  description: readonly string[];
  references: readonly { label: string; url: string }[];
  grid: ScenarioGrid;
  period: readonly [number, number];
  spinupYears: number;
  styles?: Readonly<Record<string, FieldLayerStyle>>;
  parameters: readonly { id: string; label: string; units: string; value: number; min?: number; step: number }[];
  sources: Readonly<Record<string, FieldSource>>;
  bindings: Readonly<Record<string, { source: string; variable: string; units: readonly string[];
    monthAxis?: string; resampling?: "linear" | "nearest" }>>;
}

export const scenarioProfiles: readonly ScenarioProfile[] = [{
  id: "seasonal-land-snow", name: "Seasonal land snow", model: "pdd-snow",
  description: ["A monthly climate scenario for ice-free land, using positive degree days for accumulation and melt.",
    "Uses a repeated climatological year, starting with zero snow water equivalent and one annual spin-up cycle. It is not a weather forecast.",
    "The melt factor, temperature variability and elevation lapse rate are explicit assumptions requiring regional assessment.",
    "This model excludes refreezing, liquid storage and snow-density changes. Glacier and ocean sea-ice dynamics are separate models."],
  references: [
    { label: "Calov & Greve (2005) · positive degree days", url: "https://doi.org/10.3189/172756505781829601" },
    { label: "NASA POWER climatology · 2001–2025", url: "https://www.arcgis.com/home/item.html?id=97423bcb014a4dbbbb30a89c65e9bbcf" },
    { label: "MERRA-2 orography and land fractions", url: "https://gs6101-gmao.gsfc.nasa.gov/gmao-products/merra-2/wmo-data-access_merra-2/" },
    { label: "Elevation lapse correction", url: "https://www.pism.io/docs/climate_forcing/atmosphere.html" },
  ],
  grid: { bounds: [-180, -90, 180, 90], width: 512, height: 256 }, period: POWER_CLIMATOLOGY.period, spinupYears: 1,
  styles: { swe: { colors: ["#eaf5ff00", "#eaf5ffff", "#ffffff"], colorRange: [0, 200] } },
  parameters: [
    { id: "melt_factor_snow", label: "Snow melt factor", units: "mm water/K/day", value: 3, min: 0.01, step: 0.01 },
    { id: "temperature_stddev", label: "Temperature deviation", units: "K", value: 5, min: 0, step: 0.1 },
    { id: "snow_temperature", label: "All-snow temperature", units: "C", value: 0, step: 0.1 },
    { id: "rain_temperature", label: "All-rain temperature", units: "C", value: 2, step: 0.1 },
    { id: "lapse_rate", label: "Elevation lapse rate", units: "K/km", value: 6.5, min: 0, step: 0.1 },
  ],
  sources: {
    terrain: { kind: "provider", id: "terrain-overview" },
    constants: { kind: "url", url: "https://geos-chem.s3.amazonaws.com/GEOS_0.5x0.625/MERRA2/2015/01/MERRA2.20150101.CN.05x0625.nc4" },
    climate: { kind: "provider", id: "power-climatology" },
  },
  bindings: {
    elevation: { source: "terrain", variable: "elevation", units: ["m"] },
    reference_elevation: { source: "constants", variable: "PHIS", units: ["m+2 s-2", "m2 s-2"] },
    land_fraction: { source: "constants", variable: "FRLAND", units: ["1"], resampling: "nearest" },
    temperature: { source: "climate", variable: "T2M", units: ["C"], monthAxis: "month" },
    precipitation: { source: "climate", variable: "PRECTOTCORR_SUM", units: ["mm"], monthAxis: "month" },
  },
}];

/** Retains static input handles; the forcing provider owns and releases each climate dataset. */
export async function openScenarioProfile(profile: ScenarioProfile, parameters: Readonly<Record<string, number>>,
  fields: ScientificFieldService, scenarios: ScenarioService, signal: AbortSignal) {
  const opened = new Map<string, OpenFieldResult>();
  let scenarioId: number | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= (async () => {
    try { if (scenarioId !== undefined) await scenarios.close(scenarioId); }
    finally { await Promise.all([...opened.values()].map(field => fields.close(field.fieldId))); opened.clear(); }
  })();
  try {
    const inputs: Record<string, ScenarioInput> = {};
    for (const [sourceId, source] of Object.entries(profile.sources)) {
      signal.throwIfAborted();
      const field = await fields.open(source, signal);
      opened.set(sourceId, field);
      signal.throwIfAborted();
      const bindings = Object.entries(profile.bindings).filter(([, binding]) => binding.source === sourceId);
      if (bindings.some(([, binding]) => !!binding.monthAxis) && bindings.some(([, binding]) => !binding.monthAxis)) {
        throw new FieldError("invalid-request", "A profile source cannot mix managed climate and borrowed static inputs.");
      }
      for (const [name, binding] of bindings) {
        const variable = field.metadata.variables.find(variable => variable.name === binding.variable || variable.id === binding.variable);
        if (!variable?.units || !binding.units.includes(variable.units)) {
          throw new FieldError("invalid-metadata", `Scenario source ${sourceId} must declare ${binding.variable} in ${binding.units.join(" or ")}.`);
        }
        if (binding.monthAxis) {
          const axis = variable.axes.find(axis => axis.name === binding.monthAxis);
          const coordinates = axis?.coordinates;
          if (source.kind === "file" || !coordinates || Array.from({ length: 12 }, (_, index) => index + 1)
            .some(month => coordinates.filter(value => value === month).length !== 1)) {
            throw new FieldError("invalid-metadata", "Climate forcing must explicitly identify each of the twelve calendar months.");
          }
          inputs[name] = { resampling: binding.resampling, forcing: { calendar: "gregorian", kind: "climatology", period: profile.period,
            frames: Array.from({ length: 12 }, (_, index) => ({ month: index + 1, source,
              selection: { variableId: variable.id, indices: { [binding.monthAxis!]: coordinates.indexOf(index + 1) } } })) } };
        } else inputs[name] = { field, selection: { variableId: variable.id }, resampling: binding.resampling };
      }
      if (bindings.some(([, binding]) => !!binding.monthAxis)) { await fields.close(field.fieldId); opened.delete(sourceId); }
    }
    if (Object.keys(inputs).length !== Object.keys(profile.bindings).length) throw new FieldError("invalid-request", "Profile bindings reference an unknown source.");
    const result = await scenarios.open({ grid: profile.grid, model: profile.model, parameters, inputs }, signal);
    scenarioId = result.scenarioId;
    signal.throwIfAborted();
    return { ...result, close };
  } catch (error) { await close(); throw error; }
}

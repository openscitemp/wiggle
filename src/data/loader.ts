import { ScientificFieldManager } from "../fields/open.ts";
import { FieldError, type ScientificFieldService } from "../fields/protocols.ts";
import { TerrainFieldDataset } from "../fields/terrain.ts";
import { openPowerClimatology } from "../fields/power-climatology.ts";
import { ScenarioManager } from "../scenarios/service.ts";
import { openSnow17 } from "../scenarios/snow17.ts";
import { openPddSnow } from "../scenarios/pdd.ts";
import type { ScenarioService } from "../scenarios/protocols.ts";
import type { ProgressReporter, TerrainHandle } from "./protocols.ts";
import { TerrainDataset, type TerrainDependencies } from "./terrain-dataset.ts";

/** Application-neutral data API. Opening fields never bootstraps terrain or a renderer. */
export interface DataLoader {
  readonly fields: ScientificFieldService;
  readonly scenarios: ScenarioService;
  loadTerrain(url: URL, signal?: AbortSignal, progress?: ProgressReporter): Promise<TerrainHandle>;
  dispose(): Promise<void>;
}

/** Runs in a worker, a nonvisual browser application, or a headless JavaScript process. */
export function createDataLoader(dependencies?: Partial<TerrainDependencies>): DataLoader {
  const lifetime = new AbortController();
  const terrains = new Set<TerrainDataset>();
  let terrain: TerrainDataset | undefined;
  const fields = new ScientificFieldManager({ "power-climatology": openPowerClimatology, "terrain-overview": () => {
    if (!terrain) return Promise.reject(new FieldError("invalid-request", "Terrain has not been loaded."));
    return Promise.resolve(new TerrainFieldDataset(terrain));
  } });
  const scenarios = new ScenarioManager(fields, { snow17: openSnow17, "pdd-snow": openPddSnow });
  const signalFor = (signal?: AbortSignal): AbortSignal => AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]);
  let disposal: Promise<void> | undefined;
  return {
    fields: {
      open: (source, signal) => fields.open(source, signalFor(signal)),
      read: (id, request, signal) => fields.read(id, request, signalFor(signal)),
      probe: (id, request, signal) => fields.probe(id, request, signalFor(signal)),
      close: id => fields.close(id),
    },
    scenarios: {
      open: (definition, signal) => scenarios.open(definition, signalFor(signal)),
      advance: (id, step, signal) => scenarios.advance(id, step, signalFor(signal)),
      reset: id => { lifetime.signal.throwIfAborted(); return scenarios.reset(id); },
      close: id => scenarios.close(id),
    },
    async loadTerrain(url, signal, progress) {
      const combined = signalFor(signal);
      combined.throwIfAborted();
      const loaded = await TerrainDataset.load(url, dependencies, progress, combined, closed => {
        terrains.delete(closed);
        if (terrain === closed) terrain = undefined;
      });
      if (combined.aborted) { loaded.close(); combined.throwIfAborted(); }
      terrains.add(loaded);
      terrain = loaded;
      return loaded;
    },
    dispose() {
      lifetime.abort(new DOMException("Data loader disposed.", "AbortError"));
      return disposal ??= scenarios.closeAll().finally(() => {
        fields.closeAll();
        for (const loaded of terrains) loaded.close();
        terrains.clear();
        terrain = undefined;
      });
    },
  };
}

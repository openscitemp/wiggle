/// <reference lib="webworker" />

import { TerrainDataset } from "./terrain-dataset.ts";
import { loadSnowDataset } from "./snow-dataset.ts";
import type { TemporalCoverageDataset } from "./protocols.ts";
import type { WorkerRequest, WorkerResponse } from "./worker-protocol.ts";

const scope = self as DedicatedWorkerGlobalScope;
const pending = new Map<number, AbortController>();
let terrain: TerrainDataset | undefined;
let snow: TemporalCoverageDataset | undefined;

scope.addEventListener("message", (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  if (request.operation === "cancel") {
    pending.get(request.id)?.abort();
    return;
  }
  const controller = new AbortController();
  pending.set(request.id, controller);
  void execute(request, controller);
});

async function execute(request: Exclude<WorkerRequest, { operation: "cancel" }>, controller: AbortController): Promise<void> {
  const progress = (percentage: number): void => post({ id: request.id, progress: percentage });
  try {
    if (request.operation === "load") {
      [terrain, snow] = await Promise.all([
        TerrainDataset.load(new URL(request.arguments[0]), undefined, progress),
        loadSnowDataset(new URL(request.arguments[1])),
      ]);
      const { info, heights, overview, sources, minWaterLevel, maxWaterLevel } = terrain;
      const result = {
        terrain: { info, heights: heights.slice(), overview, sources, minWaterLevel, maxWaterLevel },
        snow: { sources: [...snow.sources], times: snow.times },
      };
      post({ id: request.id, ok: true, result }, [result.terrain.heights.buffer]);
    } else if (request.operation === "sample") {
      if (!terrain) throw new Error("Terrain has not been loaded.");
      const result = await terrain.sample(request.arguments[0], controller.signal, progress);
      post({ id: request.id, ok: true, result }, [result.values.buffer, result.provenance.buffer]);
    } else if (request.operation === "match") {
      if (!terrain) throw new Error("Terrain has not been loaded.");
      const result = await terrain.match(request.arguments[0], controller.signal, progress);
      post({ id: request.id, ok: true, result });
    } else if (request.operation === "snowOverview") {
      if (!snow) throw new Error("Snow data has not been loaded.");
      const result = await snow.overview(request.arguments[0], controller.signal);
      post({ id: request.id, ok: true, result }, result ? [result.values.buffer] : []);
    } else if (request.operation === "snowAt") {
      if (!snow) throw new Error("Snow data has not been loaded.");
      const result = await snow.at(...request.arguments, controller.signal);
      post({ id: request.id, ok: true, result });
    } else if (request.operation === "setSourceEnabled") {
      if (!terrain) throw new Error("Terrain has not been loaded.");
      const result = await terrain.setSourceEnabled(...request.arguments);
      post({ id: request.id, ok: true, result });
    } else {
      if (!terrain) throw new Error("Terrain has not been loaded.");
      const result = await terrain.sourceStates();
      post({ id: request.id, ok: true, result });
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      post({ id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  } finally {
    pending.delete(request.id);
  }
}

function post(message: WorkerResponse, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
}

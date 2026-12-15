/// <reference lib="webworker" />

import type { TerrainDataset } from "./terrain-dataset.ts";
import type { WorkerRequest, WorkerResponse } from "./worker-protocol.ts";
import { FieldError, fieldBatchTransfer } from "../fields/protocols.ts";
import { createDataLoader } from "./loader.ts";

const scope = self as DedicatedWorkerGlobalScope;
const pending = new Map<number, AbortController>();
const terrains = new Map<number, TerrainDataset>();
let nextTerrainId = 0;
const loader = createDataLoader();
const { fields, scenarios } = loader;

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
  const progress = request.reportProgress === false ? undefined
    : (percentage: number): void => post({ id: request.id, progress: percentage });
  try {
    if (request.operation === "load") {
      const terrain = await loader.loadTerrain(new URL(request.arguments[0]), controller.signal, progress) as TerrainDataset;
      const terrainId = ++nextTerrainId;
      terrains.set(terrainId, terrain);
      const { info, heights, overview, sources, minWaterLevel, maxWaterLevel } = terrain;
      const result = { terrainId, info, heights: heights.slice(), overview, sources, minWaterLevel, maxWaterLevel };
      post({ id: request.id, ok: true, result }, [result.heights.buffer]);
    } else if (request.operation === "closeTerrain") {
      terrains.get(request.arguments[0])?.close();
      terrains.delete(request.arguments[0]);
      post({ id: request.id, ok: true, result: undefined });
    } else if (request.operation === "openScenario") {
      post({ id: request.id, ok: true, result: await scenarios.open(request.arguments[0], controller.signal) });
    } else if (request.operation === "advanceScenario") {
      const result = await scenarios.advance(request.arguments[0], request.arguments[1], controller.signal);
      post({ id: request.id, ok: true, result }, Object.values(result.outputs).flatMap(fieldBatchTransfer));
    } else if (request.operation === "resetScenario") {
      await scenarios.reset(request.arguments[0]);
      post({ id: request.id, ok: true, result: undefined });
    } else if (request.operation === "closeScenario") {
      await scenarios.close(request.arguments[0]);
      post({ id: request.id, ok: true, result: undefined });
    } else if (request.operation === "openField") {
      post({ id: request.id, ok: true, result: await fields.open(request.arguments[0], controller.signal) });
    } else if (request.operation === "probeField") {
      post({ id: request.id, ok: true, result: await fields.probe(request.arguments[0], request.arguments[1], controller.signal) });
    } else if (request.operation === "readField") {
      const result = await fields.read(request.arguments[0], request.arguments[1], controller.signal);
      post({ id: request.id, ok: true, result }, fieldBatchTransfer(result));
    } else if (request.operation === "closeField") {
      await fields.close(request.arguments[0]);
      post({ id: request.id, ok: true, result: undefined });
    } else if (request.operation === "sample" || request.operation === "sampleGrid") {
      const terrain = terrains.get(request.arguments[0]);
      if (!terrain) throw new Error("Unknown terrain dataset.");
      const result = request.operation === "sampleGrid"
        ? await terrain.sampleGrid(request.arguments[1], controller.signal, progress)
        : await terrain.sample(request.arguments[1], controller.signal, progress);
      post({ id: request.id, ok: true, result }, [result.values.buffer, result.provenance.buffer]);
    } else if (request.operation === "match") {
      const terrain = terrains.get(request.arguments[0]);
      if (!terrain) throw new Error("Unknown terrain dataset.");
      const result = await terrain.match(request.arguments[1], controller.signal, progress);
      post({ id: request.id, ok: true, result });
    } else if (request.operation === "setSourceEnabled") {
      const terrain = terrains.get(request.arguments[0]);
      if (!terrain) throw new Error("Unknown terrain dataset.");
      const result = await terrain.setSourceEnabled(request.arguments[1], request.arguments[2]);
      post({ id: request.id, ok: true, result });
    } else {
      const terrain = terrains.get(request.arguments[0]);
      if (!terrain) throw new Error("Unknown terrain dataset.");
      const result = await terrain.sourceStates();
      post({ id: request.id, ok: true, result });
    }
  } catch (error) {
    post({ id: request.id, ok: false, error: {
      code: controller.signal.aborted ? "cancelled" : error instanceof FieldError ? error.code : undefined,
      message: controller.signal.aborted ? "Worker request cancelled." : error instanceof Error ? error.message : String(error),
    } });
  } finally {
    pending.delete(request.id);
  }
}

function post(message: WorkerResponse, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
}

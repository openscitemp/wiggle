import { TerrainGrid } from "../domain/geo.ts";
import type {
  ElevationFrame, ElevationGridQuery, ElevationQuery, LoadTracker, SourceMetadata, SourceState, TerrainMatch, TerrainMatchRequest,
  TerrainModel, TerrainHandle, ProgressReporter,
} from "./protocols.ts";
import type { TerrainBootstrap, WorkerOperations, WorkerResponse } from "./worker-protocol.ts";
import {
  FieldError, type FieldReadRequest, type FieldSource, type ScientificFieldService,
} from "../fields/protocols.ts";
import type { ScenarioService } from "../scenarios/protocols.ts";
import type { DataLoader } from "./loader.ts";

interface PendingRequest {
  finish(error: Error | null, result?: unknown): void;
  progress(percentage: number): void;
}

class WorkerTerrain extends TerrainGrid implements TerrainModel {
  readonly maxWaterLevel: number;
  readonly minWaterLevel: number;
  readonly overview: SourceMetadata;
  readonly sources: SourceMetadata[];

  constructor(
    bootstrap: TerrainBootstrap,
    private readonly requestMatch: (request: TerrainMatchRequest, signal?: AbortSignal) => Promise<TerrainMatch | null>,
    private readonly requestSample: (query: ElevationQuery, signal?: AbortSignal) => Promise<ElevationFrame>,
    private readonly requestGrid: (query: ElevationGridQuery, signal?: AbortSignal, progress?: ProgressReporter) => Promise<ElevationFrame>,
    private readonly requestSetSourceEnabled: (sourceIndex: number, enabled: boolean) => Promise<SourceState[]>,
    private readonly requestSourceStates: () => Promise<SourceState[]>,
    private readonly requestClose: () => Promise<void>,
  ) {
    super(bootstrap.info, bootstrap.heights);
    this.overview = bootstrap.overview;
    this.sources = bootstrap.sources;
    this.minWaterLevel = bootstrap.minWaterLevel;
    this.maxWaterLevel = bootstrap.maxWaterLevel;
  }

  sample(query: ElevationQuery, signal?: AbortSignal): Promise<ElevationFrame> {
    return this.requestSample(query, signal);
  }

  sampleGrid(query: ElevationGridQuery, signal?: AbortSignal, progress?: ProgressReporter): Promise<ElevationFrame> {
    return this.requestGrid(query, signal, progress);
  }

  match(request: TerrainMatchRequest, signal?: AbortSignal): Promise<TerrainMatch | null> {
    return this.requestMatch(request, signal);
  }

  setSourceEnabled(sourceIndex: number, enabled: boolean): Promise<SourceState[]> {
    return this.requestSetSourceEnabled(sourceIndex, enabled);
  }

  sourceStates(): Promise<SourceState[]> {
    return this.requestSourceStates();
  }

  close(): Promise<void> { return this.requestClose(); }
}

export function createWorkerDataLoader(track?: LoadTracker): DataLoader {
  const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  const run: LoadTracker = track ?? (work => work(() => undefined));
  const pending = new Map<number, PendingRequest>();
  let nextId = 0;
  let failure: Error | undefined;

  worker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
    const response = event.data;
    const request = pending.get(response.id);
    if ("progress" in response) request?.progress(response.progress);
    else request?.finish(response.ok ? null : response.error.code
      ? new FieldError(response.error.code, response.error.message) : new Error(response.error.message),
    response.ok ? response.result : undefined);
  });
  const fail = (event: ErrorEvent): void => {
    failure = new Error(event.message || "The terrain worker stopped.");
    for (const request of pending.values()) request.finish(failure);
    worker.terminate();
  };
  worker.addEventListener("error", fail);
  worker.addEventListener("messageerror", () => fail(new ErrorEvent("error", { message: "Invalid worker response." })));

  function request<Operation extends keyof WorkerOperations>(
    operation: Operation,
    args: WorkerOperations[Operation]["arguments"],
    signal?: AbortSignal,
    transfer: Transferable[] = [],
    report?: ProgressReporter,
  ): Promise<WorkerOperations[Operation]["result"]> {
    return run(progress => new Promise((resolve, reject) => {
      if (failure || signal?.aborted) {
        reject(failure ?? (signal?.reason instanceof Error ? signal.reason : new Error("Terrain request cancelled.")));
        return;
      }
      const id = ++nextId;
      let settled = false;
      const abort = (): void => {
        signal?.removeEventListener("abort", abort);
        // A stateful advance may already have committed; its terminal response owns the clock.
        if (operation !== "advanceScenario") {
          settled = true;
          reject(signal?.reason instanceof Error ? signal.reason : new Error("Terrain request cancelled."));
        }
        worker.postMessage({ id, operation: "cancel" });
      };
      const finish = (error: Error | null, value?: unknown): void => {
        pending.delete(id);
        signal?.removeEventListener("abort", abort);
        if (settled) {
          if (!error && operation === "openField") {
            void request("closeField", [(value as WorkerOperations["openField"]["result"]).fieldId]).catch(() => undefined);
          } else if (!error && operation === "openScenario") {
            void request("closeScenario", [(value as WorkerOperations["openScenario"]["result"]).scenarioId]).catch(() => undefined);
          } else if (!error && operation === "load") {
            void request("closeTerrain", [(value as TerrainBootstrap).terrainId]).catch(() => undefined);
          }
          return;
        }
        settled = true;
        if (error) reject(error instanceof FieldError && error.code === "cancelled" && signal?.aborted
          ? signal.reason instanceof Error ? signal.reason : new Error("Terrain request cancelled.") : error);
        else resolve(value as WorkerOperations[Operation]["result"]);
      };
      pending.set(id, { finish, progress: percentage => { if (!settled) { progress(percentage); report?.(percentage); } } });
      signal?.addEventListener("abort", abort, { once: true });
      try { worker.postMessage({ id, operation, arguments: args, reportProgress: track !== undefined || report !== undefined }, transfer); }
      catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    }));
  }

  async function loadTerrain(manifestUrl: URL, signal?: AbortSignal, progress?: ProgressReporter): Promise<TerrainHandle> {
    const bootstrap = await request("load", [manifestUrl.href], signal, [], progress);
    return new WorkerTerrain(
      bootstrap,
      (match, signal) => request("match", [bootstrap.terrainId, match], signal),
      (query, signal) => request("sample", [bootstrap.terrainId, query], signal),
      (query, signal, progress) => request("sampleGrid", [bootstrap.terrainId, query], signal, [], progress),
      (sourceIndex, enabled) => request("setSourceEnabled", [bootstrap.terrainId, sourceIndex, enabled]),
      () => request("sourceStates", [bootstrap.terrainId]),
      () => request("closeTerrain", [bootstrap.terrainId]),
    );
  }
  const fields: ScientificFieldService = {
    close: fieldId => request("closeField", [fieldId]),
    open: (source: FieldSource, signal?: AbortSignal) => request("openField", [source], signal,
      source.kind === "file" ? [source.bytes] : []),
    probe: (fieldId, probe, signal) => request("probeField", [fieldId, probe], signal),
    read: (fieldId: number, fieldRequest: FieldReadRequest, signal?: AbortSignal) =>
      request("readField", [fieldId, fieldRequest], signal),
  };
  const scenarios: ScenarioService = {
    advance: (id, step, signal) => request("advanceScenario", [id, step], signal),
    close: id => request("closeScenario", [id]),
    open: (definition, signal) => request("openScenario", [definition], signal),
    reset: id => request("resetScenario", [id]),
  };
  return { fields, scenarios, loadTerrain, dispose() {
    failure ??= new DOMException("Data loader disposed.", "AbortError");
    for (const request of pending.values()) request.finish(failure);
    worker.terminate();
    return Promise.resolve();
  } };
}

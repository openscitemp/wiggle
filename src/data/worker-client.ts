import { TerrainGrid } from "../domain/geo.ts";
import type {
  ElevationFrame, ElevationQuery, LoadTracker, SourceMetadata, SourceState, TemporalCoverageDataset, TerrainMatch,
  TerrainMatchRequest, TerrainModel,
} from "./protocols.ts";
import type { TerrainBootstrap, WorkerOperations, WorkerResponse } from "./worker-protocol.ts";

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
    private readonly requestSetSourceEnabled: (sourceIndex: number, enabled: boolean) => Promise<SourceState[]>,
    private readonly requestSourceStates: () => Promise<SourceState[]>,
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

  match(request: TerrainMatchRequest, signal?: AbortSignal): Promise<TerrainMatch | null> {
    return this.requestMatch(request, signal);
  }

  setSourceEnabled(sourceIndex: number, enabled: boolean): Promise<SourceState[]> {
    return this.requestSetSourceEnabled(sourceIndex, enabled);
  }

  sourceStates(): Promise<SourceState[]> {
    return this.requestSourceStates();
  }
}

export interface WorkerData {
  snowObservations: TemporalCoverageDataset | null;
  snowObservationError: Error | null;
  terrain: TerrainModel;
}

export async function connectData(
  terrainManifestUrl: URL,
  snowObservationManifestUrl: URL,
  track: LoadTracker,
): Promise<WorkerData> {
  const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  const pending = new Map<number, PendingRequest>();
  let nextId = 0;
  let failure: Error | undefined;

  worker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
    const response = event.data;
    const request = pending.get(response.id);
    if ("progress" in response) request?.progress(response.progress);
    else request?.finish(response.ok ? null : new Error(response.error), response.ok ? response.result : undefined);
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
  ): Promise<WorkerOperations[Operation]["result"]> {
    return track(progress => new Promise((resolve, reject) => {
      if (failure || signal?.aborted) {
        reject(failure ?? (signal?.reason instanceof Error ? signal.reason : new Error("Data request cancelled.")));
        return;
      }
      const id = ++nextId;
      const abort = (): void => {
        worker.postMessage({ id, operation: "cancel" });
        finish(signal?.reason instanceof Error ? signal.reason : new Error("Data request cancelled."));
      };
      const finish = (error: Error | null, value?: unknown): void => {
        pending.delete(id);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(value as WorkerOperations[Operation]["result"]);
      };
      pending.set(id, { finish, progress });
      signal?.addEventListener("abort", abort, { once: true });
      worker.postMessage({ id, operation, arguments: args });
    }));
  }

  try {
    const [bootstrap, observationResult] = await Promise.all([
      request("loadTerrain", [terrainManifestUrl.href]),
      request("loadSnowObservations", [snowObservationManifestUrl.href]).then(
        value => ({ error: null, value }),
        (error: unknown) => ({ error: error instanceof Error ? error : new Error(String(error)), value: null }),
      ),
    ]);
    const terrain = new WorkerTerrain(
      bootstrap,
      (match, signal) => request("match", [match], signal),
      (query, signal) => request("sample", [query], signal),
      (sourceIndex, enabled) => request("setSourceEnabled", [sourceIndex, enabled]),
      () => request("sourceStates", []),
    );
    const snowObservations: TemporalCoverageDataset | null = observationResult.value && {
      ...observationResult.value,
      overview: (time, signal) => request("snowObservationOverview", [time], signal),
      at: (time, location, signal) => request("snowObservationAt", [time, location], signal),
    };
    return { terrain, snowObservations, snowObservationError: observationResult.error };
  } catch (error) {
    worker.terminate();
    throw error;
  }
}

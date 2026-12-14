import { duringLoad } from "./loading.js";
import { TerrainGrid } from "./terrain-grid.js?v=7";

export async function loadTerrain(url) {
  const worker = new Worker(new URL("./terrain-worker.js?v=10", import.meta.url), { type: "module" });
  const pending = new Map();
  let nextId = 0;
  let failure;

  worker.addEventListener("message", ({ data: { id, result, error } }) => {
    pending.get(id)?.(error ? new Error(error) : null, result);
  });
  const fail = (event) => {
    failure = new Error(event.message || "The terrain worker stopped.");
    for (const finish of pending.values()) finish(failure);
    worker.terminate();
  };
  worker.addEventListener("error", fail);
  worker.addEventListener("messageerror", fail);

  function request(operation, args, signal) {
    return duringLoad(() => new Promise((resolve, reject) => {
      if (failure || signal?.aborted) {
        reject(failure ?? signal.reason);
        return;
      }
      const id = ++nextId;
      function abort() {
        worker.postMessage({ id, operation: "cancel" });
        finish(signal.reason);
      }
      function finish(error, value) {
        pending.delete(id);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(value);
      }
      pending.set(id, finish);
      signal?.addEventListener("abort", abort, { once: true });
      try {
        worker.postMessage({ id, operation, args });
      } catch (error) {
        finish(error);
      }
    }));
  }

  const data = await request("load", [url.href]).catch((error) => {
    worker.terminate();
    throw error;
  });
  return Object.assign(new TerrainGrid(data.info, data.heights), data, {
    tile: (bounds, width, height, edges, signal) => request("tile", [bounds, width, height, edges], signal),
    inspect: (longitude, latitude) => request("inspect", [longitude, latitude]),
    profile: () => request("profile", []),
  });
}

import { Terrain } from "./terrain.js?v=10";

let terrain;
const pending = new Map();

self.addEventListener("message", async ({ data: { id, operation, args } }) => {
  if (operation === "cancel") {
    pending.get(id)?.abort();
    return;
  }

  const controller = new AbortController();
  pending.set(id, controller);
  let result;
  let transfer = [];
  try {
    switch (operation) {
      case "load": {
        terrain = await Terrain.load(args[0]);
        const { info, overview, sources, minWaterLevel, maxWaterLevel } = terrain;
        const heights = terrain.heights.slice();
        result = { info, overview, sources, minWaterLevel, maxWaterLevel, heights };
        transfer = [heights.buffer];
        break;
      }
      case "tile":
        result = await terrain.tile(...args, controller.signal);
        transfer = [result.buffer];
        break;
      case "inspect":
        result = await terrain.inspect(...args);
        break;
      case "profile":
        result = await terrain.profile();
        transfer = [result.longitudes.buffer, result.heights.buffer];
        break;
      default:
        throw new Error("Unknown terrain request.");
    }
    if (!controller.signal.aborted) self.postMessage({ id, result }, transfer);
  } catch (error) {
    if (!controller.signal.aborted) self.postMessage({ id, error: error.message });
  } finally {
    pending.delete(id);
  }
});

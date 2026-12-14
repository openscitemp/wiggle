import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright";
import type { WorkerOperations, WorkerResponse } from "../src/data/worker-protocol.ts";
import { scenarioForcingFixture } from "./scientific-fixtures.ts";
import reference from "./snow17-reference.json" with { type: "json" };

assert.equal(process.platform, "linux", "This RSS benchmark reads Linux /proc process counters.");
const root = resolve(import.meta.dirname, "../dist");
const workerFile = (await readdir(resolve(root, "assets"))).find(name => /^worker-.*\.js$/u.test(name));
assert.ok(workerFile, "Build the production worker before benchmarking.");
const server = createServer((request, response) => {
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  if (path === "/") {
    response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Scientific worker memory benchmark</title>");
    return;
  }
  const file = resolve(root, path.slice(1));
  if (!file.startsWith(root + sep)) { response.writeHead(404).end(); return; }
  void readFile(file).then(bytes => response.writeHead(200, {
    "content-type": extname(file) === ".wasm" ? "application/wasm" : "application/javascript",
  }).end(bytes), () => response.writeHead(404).end());
});
await new Promise<void>(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
const address = server.address() as AddressInfo;
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROME_PATH
  ? { executablePath: process.env.PLAYWRIGHT_CHROME_PATH } : undefined);
const page = await browser.newPage();
const cdp = await browser.newBrowserCDPSession();
let phase = "startup";
let stopped = false;
const samples: { phase: string; rss: number; highWater: number }[] = [];
async function sample(): Promise<void> {
  const current = phase;
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo") as { processInfo: { id: number; type: string }[] };
  const processes = await Promise.all(processInfo.filter(info => info.type === "renderer").map(async info => {
    const status = await readFile(`/proc/${info.id}/status`, "utf8").catch(() => "");
    return { rss: Number(/^VmRSS:\s+(\d+)/mu.exec(status)?.[1] ?? 0) * 1024,
      highWater: Number(/^VmHWM:\s+(\d+)/mu.exec(status)?.[1] ?? 0) * 1024 };
  }));
  samples.push({ phase: current, rss: processes.reduce((sum, process) => sum + process.rss, 0),
    highWater: processes.reduce((sum, process) => sum + process.highWater, 0) });
}
const sampling = (async () => {
  while (!stopped) {
    await sample();
    await new Promise(resolveTick => setTimeout(resolveTick, 50));
  }
})();

try {
  await page.goto(`http://127.0.0.1:${address.port}/`);
  const client = await page.evaluateHandle(url => {
    const worker = new Worker(url, { type: "module" });
    let nextId = 0;
    const pending = new Map<number, (error: Error | null, result?: unknown) => void>();
    worker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
      const response = event.data;
      if (!("progress" in response)) pending.get(response.id)?.(response.ok ? null : new Error(response.error.message),
        response.ok ? response.result : undefined);
    });
    worker.addEventListener("error", event => {
      for (const finish of pending.values()) finish(new Error(event.message));
    });
    function request<Operation extends keyof WorkerOperations>(operation: Operation,
      args: WorkerOperations[Operation]["arguments"], transfer: Transferable[] = []): Promise<WorkerOperations[Operation]["result"]> {
      return new Promise((resolveRequest, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => pending.get(id)?.(new Error("Scientific worker timeout")), 60_000);
        pending.set(id, (error, result) => {
          clearTimeout(timer);
          pending.delete(id);
          if (error) reject(error);
          else resolveRequest(result as WorkerOperations[Operation]["result"]);
        });
        worker.postMessage({ id, operation, arguments: args }, transfer);
      });
    }
    return { request, stop: () => worker.terminate() };
  }, `http://127.0.0.1:${address.port}/assets/${workerFile}`);

  for (let cycle = 0; cycle < 3; cycle++) {
    phase = `100-MiB-file-${cycle + 1}`;
    await client.evaluate(async ({ request }, { prefix, size }) => {
      const bytes = new Uint8Array(size);
      bytes.set(prefix);
      const opening = request("openField", [{ kind: "file", name: "100-MiB-forcing.nc", bytes: bytes.buffer }], [bytes.buffer]);
      if (bytes.byteLength !== 0) throw new Error("The uploaded buffer was copied instead of transferred.");
      const field = await opening;
      try {
        const variableId = field.metadata.variables.find(variable => variable.name === "temperature")?.id;
        const probe = await request("probeField", [field.fieldId, { longitude: 0, latitude: 50, variableId }]);
        if (probe.value !== -10) throw new Error("100 MiB native probe mismatch.");
        const tile = await request("readField", [field.fieldId, { bounds: [0, 50, 1, 51], width: 1024, height: 512, variableId }]);
        if (tile.kind !== "scalar" || tile.values.some(value => value !== -10)) throw new Error("100 MiB raster mismatch.");
      } finally { await request("closeField", [field.fieldId]); }
    }, { prefix: [...scenarioForcingFixture()], size: 100 * 1_024 * 1_024 });
    await sample();
  }

  phase = "89-MB-live-NetCDF";
  await client.evaluate(async ({ request }) => {
    const field = await request("openField", [{ kind: "url",
      url: "https://www.ncei.noaa.gov/data/oceans/woa/WOA18/DATA/nitrate/netcdf/all/1.00/woa18_all_n01_01.nc" }]);
    try {
      const variableId = field.metadata.variables.find(variable => variable.name === "n_an")?.id;
      const native = await request("probeField", [field.fieldId, { longitude: -64.5, latitude: 32.5, variableId }]);
      if (native.value === null || Math.abs(native.value - 0.4507778883) > 0.000001) throw new Error("Live native probe mismatch.");
      for (let index = 0; index < 3; index++) {
        const tile = await request("readField", [field.fieldId, { bounds: [-65.5 + index, 31.5, -63.5 + index, 33.5],
          width: 2047, height: 2047, variableId }]);
        if (tile.kind !== "scalar" || !tile.mask.includes(1)) throw new Error("Live raster has no valid data.");
        if (index === 0 && tile.values[Math.floor(tile.values.length / 2)] !== native.value) throw new Error("Live display/native misregistration.");
      }
    } finally { await request("closeField", [field.fieldId]); }
  });
  await sample();

  phase = "two-maximum-grid-scenarios";
  const names = ["scf", "mfmax", "mfmin", "uadj", "si", "nmf", "tipm", "mbase", "pxtemp", "plwhc", "daygm",
    ...Array.from({ length: 11 }, (_, index) => `adc${index + 1}`)];
  await client.evaluate(async ({ request }, { bytes, parameters }) => {
    const input = Uint8Array.from(bytes).buffer;
    const field = await request("openField", [{ kind: "file", name: "forcing.nc", bytes: input }], [input]);
    const ids: number[] = [];
    try {
      for (let index = 0; index < 2; index++) {
        const scenario = await request("openScenario", [{ model: "snow17", parameters,
          grid: { bounds: [0, 50, 1, 51], width: 512, height: 512 }, inputs: Object.fromEntries(field.metadata.variables.map(variable =>
            [variable.name, { field, selection: { variableId: variable.id }, resampling: variable.name === "land_mask" ? "nearest" : "linear" }])) }]);
        ids.push(scenario.scenarioId);
      }
      for (const id of ids) {
        const result = await request("advanceScenario", [id, { date: "2026-01-01T00:00:00Z", hours: 24 }]);
        if (result.date !== "2026-01-02T00:00:00Z" || result.outputs.swe.kind !== "scalar" || result.outputs.swe.values[0] !== 10
          || result.outputs.swe.width * result.outputs.swe.height !== 262_144) throw new Error("Maximum-grid scenario mismatch.");
      }
      await request("resetScenario", [ids[0]]);
    } finally {
      for (const id of ids) await request("closeScenario", [id]);
      await request("closeField", [field.fieldId]);
    }
  }, { bytes: [...scenarioForcingFixture()], parameters: Object.fromEntries(names.map((name, index) => [name, reference.parameters[index]])) });
  await sample();
  phase = "worker-terminated";
  await client.evaluate(({ stop }) => { stop(); });
  await new Promise(resolveTick => setTimeout(resolveTick, 1000));
  await sample();
  stopped = true;
  await sampling;
  assert.ok(samples.some(sample => sample.rss > 0), "Renderer RSS counters were unavailable.");
  const phases = [...new Set(samples.map(sample => sample.phase))].map(phase => {
    const selected = samples.filter(sample => sample.phase === phase);
    return { phase, sampledPeakRssMiB: Math.max(...selected.map(sample => sample.rss)) / 1_048_576,
      processHighWaterMiB: Math.max(...selected.map(sample => sample.highWater)) / 1_048_576,
      endRssMiB: selected.at(-1)!.rss / 1_048_576 };
  });
  console.log(JSON.stringify({ benchmark: "scientific-worker-memory", chromium: browser.version(), sampleIntervalMs: 50,
    scope: "Sum of renderer-process RSS; process high-water counters include earlier phases and shared mappings.", phases }));
} finally {
  stopped = true;
  await sampling;
  await browser.close();
  await new Promise<void>(resolveClose => server.close(() => resolveClose()));
}

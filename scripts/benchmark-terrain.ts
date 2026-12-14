import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { writeArrayBuffer } from "geotiff";
import { TerrainDataset } from "../src/data/terrain-dataset.ts";

const WIDTH = 512;
const HEIGHT = 256;
const WARMUP = 10;
const ITERATIONS = 60;

function raster(width: number, height: number): Buffer {
  const values = Float32Array.from({ length: width * height }, (_, index) => (index % 4_001) - 2_000);
  return Buffer.from(writeArrayBuffer(values, {
    width,
    height,
    GTRasterTypeGeoKey: 1,
    GeographicTypeGeoKey: 4326,
    ModelPixelScale: [360 / width, 180 / height, 0],
    ModelTiepoint: [0, 0, 0, -180, 90, 0],
  }));
}

const overview = raster(64, 32);
const detail = raster(1_024, 512);

function sendRange(response: ServerResponse, body: Buffer, range: string | undefined, contentType: string): void {
  const match = /^bytes=(\d+)-(\d*)$/u.exec(range ?? "");
  if (!match) {
    response.writeHead(200, {
      "accept-ranges": "bytes",
      "content-length": body.length,
      "content-type": contentType,
    }).end(body);
    return;
  }
  const start = Number(match[1]);
  const end = match[2] === "" ? body.length - 1 : Math.min(Number(match[2]), body.length - 1);
  response.writeHead(206, {
    "accept-ranges": "bytes",
    "content-length": end - start + 1,
    "content-range": `bytes ${start}-${end}/${body.length}`,
    "content-type": contentType,
  }).end(body.subarray(start, end + 1));
}

function manifest(): object {
  return {
    overview: {
      name: "Benchmark overview",
      citationUrl: "https://example.test/overview",
      surface: "Land and seafloor",
      arcSeconds: 20_250,
      probe: [0, 0],
      horizontalCrs: "EPSG:4326",
      verticalDatum: "EGM2008",
      units: "m",
      resolutionArcMinutes: 337.5,
      width: 64,
      height: 32,
      client: { type: "url", url: "./overview.tif" },
      adapter: { type: "geotiff" },
    },
    sources: [{
      name: "Benchmark detail",
      citationUrl: "https://example.test/detail",
      surface: "Land and seafloor",
      arcSeconds: 1_265.625,
      probe: [0, 0],
      client: { type: "url", url: "./detail.tif" },
      adapter: { type: "geotiff" },
    }],
  };
}

function respond(request: IncomingMessage, response: ServerResponse): void {
  const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
  if (pathname === "/manifest.json") {
    const body = Buffer.from(JSON.stringify(manifest()));
    sendRange(response, body, request.headers.range, "application/json");
  } else if (pathname === "/overview.tif") {
    sendRange(response, overview, request.headers.range, "image/tiff");
  } else if (pathname === "/detail.tif") {
    sendRange(response, detail, request.headers.range, "image/tiff");
  } else {
    response.writeHead(404).end();
  }
}

function percentile(sorted: readonly number[], fraction: number): number {
  return sorted[Math.ceil(sorted.length * fraction) - 1] ?? Number.NaN;
}

const server = createServer(respond);
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});

try {
  const { port } = server.address() as AddressInfo;
  const terrain = await TerrainDataset.load(new URL(`http://127.0.0.1:${port}/manifest.json`));
  const query = {
    longitudes: Float64Array.from({ length: WIDTH }, (_, index) => -45 + 90 * index / (WIDTH - 1)),
    latitudes: Float64Array.from({ length: HEIGHT }, (_, index) => 45 - 90 * index / (HEIGHT - 1)),
    spacingArcSeconds: 1_265.625,
  };
  const run = async (): Promise<number> => {
    const started = performance.now();
    const frame = await terrain.sample(query);
    const elapsed = performance.now() - started;
    assert.equal(frame.values.length, WIDTH * HEIGHT);
    assert.ok(frame.values.every(Number.isFinite));
    assert.ok(frame.provenance.every(value => value === 1));
    return elapsed;
  };

  const coldMs = await run();
  for (let index = 0; index < WARMUP; index++) await run();
  const samples: number[] = [];
  for (let index = 0; index < ITERATIONS; index++) samples.push(await run());
  samples.sort((first, second) => first - second);
  const p50Ms = percentile(samples, 0.5);
  const p95Ms = percentile(samples, 0.95);
  process.stdout.write(`${JSON.stringify({
    benchmark: "terrain-tile-to-ready",
    workload: { width: WIDTH, height: HEIGHT, cells: WIDTH * HEIGHT, warmup: WARMUP, iterations: ITERATIONS },
    runtime: process.version,
    coldMs,
    p50Ms,
    p95Ms,
    throughputCellsPerSecond: WIDTH * HEIGHT / (p50Ms / 1_000),
    minMs: samples[0],
    maxMs: samples.at(-1),
    samplesMs: samples,
  })}\n`);
} finally {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

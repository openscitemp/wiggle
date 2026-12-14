import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import initFieldglass from "@fieldglass/wasm/full";
import { parseManifest } from "../src/data/manifest.ts";
import type { RasterSourceDefinition } from "../src/data/protocols.ts";
import { createRasterAdapter } from "../src/data/geotiff-adapter.ts";
import { createSourceClientFactory } from "../src/data/source-clients.ts";
import { openField } from "../src/fields/open.ts";
import { MAX_LOCAL_FILE_BYTES } from "../src/fields/protocols.ts";
import { WORLD } from "../src/domain/geo.ts";

const ORIGIN = "https://openscitemp.github.io";
const manifest = parseManifest(JSON.parse(await readFile(
  new URL("../manifests/terrain.json", import.meta.url),
  "utf8",
)));

function assertCors(response: Response, label: string): void {
  const allowed = response.headers.get("access-control-allow-origin");
  assert.ok(allowed === "*" || allowed === ORIGIN, `${label} does not allow browser requests from ${ORIGIN}.`);
}

const corsFetch: typeof fetch = async (input, init) => {
  const headers = new Headers(init?.headers);
  headers.set("origin", ORIGIN);
  const response = await fetch(input, { ...init, headers });
  assert.ok(response.ok, `${response.url} returned HTTP ${response.status}.`);
  assertCors(response, response.url);
  return response;
};

async function probe(source: RasterSourceDefinition): Promise<void> {
  const client = createSourceClientFactory(corsFetch)(
    source.client,
    new URL("https://openscitemp.github.io/wiggle/manifests/terrain.json"),
  );
  const [longitude, latitude] = source.probe;
  const assets = await client.assetsFor({ bounds: [longitude, latitude, longitude, latitude] });
  const asset = assets[0];
  assert.ok(asset, `${source.name} did not publish an asset at its probe location.`);
  await Promise.all(assets.map(async asset => {
    const response = await corsFetch(asset.href, source.adapter.wholeFile === true
      ? { method: "HEAD" }
      : { headers: { range: "bytes=0-15" } });
    if (source.adapter.wholeFile !== true) {
      assert.equal(response.status, 206, `${source.name} does not support GeoTIFF byte ranges.`);
      assert.match(response.headers.get("content-range") ?? "", /^bytes 0-15\//u);
    }
    await response.body?.cancel();
  }));
  const adapter = createRasterAdapter(source.adapter);
  if (source === manifest.overview) await adapter.loadGrid(asset, { bounds: WORLD,
    width: manifest.overview.width, height: manifest.overview.height });
  const values = await adapter.sampleGrid?.(
    asset, Float64Array.of(longitude), Float64Array.of(latitude),
  );
  assert.ok(values, `${source.name} could not open its probe asset.`);
  assert.ok(Number.isFinite(values[0]), `${source.name} returned no elevation at its probe.`);
}

async function probeScientificRaster(): Promise<void> {
  const url = "https://www.ncei.noaa.gov/data/oceans/woa/WOA18/DATA/nitrate/netcdf/all/1.00/woa18_all_n01_01.nc";
  const signal = AbortSignal.timeout(60_000);
  const response = await corsFetch(url, { method: "HEAD", signal });
  const size = Number(response.headers.get("content-length"));
  assert.ok(size > 80 * 1_024 * 1_024 && size <= MAX_LOCAL_FILE_BYTES, "Expected a scientific input near the 100 MB limit.");
  await initFieldglass({ module_or_path: await readFile(new URL("../node_modules/@fieldglass/wasm/full/fieldglass_wasm_bg.wasm", import.meta.url)) });
  const dataset = await openField({ kind: "url", url }, signal);
  try {
    const variableId = dataset.metadata.variables.find(variable => variable.name === "n_an")?.id;
    assert.ok(variableId, "WOA18 nitrate variable is missing.");
    const native = await dataset.probe?.({ longitude: -64.5, latitude: 32.5, variableId }, signal);
    assert.ok(native?.value !== null && native?.value !== undefined && Math.abs(native.value - 0.4507778883) < 0.000001);
    const tile = await dataset.read({ bounds: [-65.5, 31.5, -63.5, 33.5], width: 3, height: 3, variableId }, 1, signal);
    assert.ok(tile.kind === "scalar" && tile.mask[4] === 1 && tile.values[4] === native.value,
      "Native source inspection and the co-registered display cell must agree.");
  } finally { dataset.close(); }
}

await Promise.all([manifest.overview, ...manifest.sources].map(probe));
await probeScientificRaster();
console.log(`Verified browser access and raster decoding for ${manifest.sources.length + 1} terrain sources and an 89 MB scientific NetCDF source.`);

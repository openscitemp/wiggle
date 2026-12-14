import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseManifest } from "../src/data/manifest.ts";
import type { RasterSourceDefinition } from "../src/data/protocols.ts";
import { createRasterAdapter } from "../src/data/geotiff-adapter.ts";
import { loadSnowObservations } from "../src/data/snow-dataset.ts";
import { createSourceClientFactory } from "../src/data/source-clients.ts";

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
  const sampler = await createRasterAdapter(source.adapter).samplerFor(
    asset,
    [longitude, latitude, longitude, latitude],
  );
  assert.ok(sampler, `${source.name} could not open its probe asset.`);
  assert.ok(Number.isFinite(sampler(longitude, latitude)), `${source.name} returned no elevation at its probe.`);
}

async function probeSnow(): Promise<void> {
  const manifestUrl = new URL("https://openscitemp.github.io/wiggle/manifests/snow-observations.json");
  const manifest = await readFile(new URL("../manifests/snow-observations.json", import.meta.url), "utf8");
  const fetcher: typeof fetch = (input, init) => (input instanceof Request ? input.url : input.toString()) === manifestUrl.href
    ? Promise.resolve(new Response(manifest))
    : corsFetch(input, init);
  const snow = await loadSnowObservations(manifestUrl, fetcher);
  const sites = [
    ["Saskatoon", -106.67, 52.13, 1, 0],
    ["Yakutsk", 129.73, 62.03, 1, 0],
    ["Valle Nevado", -70.26, -33.35, 0, 0],
    ["Mount Hutt", 171.54, -43.49, 0, 1],
    ["Greenland ice sheet", -43, 72, 1, 1],
    ["Antarctica", 0, -84, 1, 1],
  ] as const;
  for (const [time, expectedColumn] of [["2026-01-21", 3], ["2026-07-21", 4]] as const) {
    assert.ok(time);
    const coverage = await snow.overview(time);
    assert.ok(coverage, `${time} is missing.`);
    assert.equal(coverage.nativeArcSeconds, 72);
    for (const site of sites) {
      const [name, longitude, latitude] = site;
      assert.deepEqual(await snow.at(time, { longitude, latitude }),
        { status: "available", value: site[expectedColumn] }, `${name}, ${time}`);
    }
  }
  const latest = snow.times.at(-1);
  assert.ok(latest);
  assert.ok(await snow.overview(latest.key), `${latest.label} is missing.`);
  console.log(`Verified ${snow.sources.length} NOAA observation archives through ${latest.label}`
    + ` at ${sites.length} locations.`);
}

await Promise.all([
  ...[manifest.overview, ...manifest.sources].map(probe),
  probeSnow(),
]);
console.log(`Verified browser access and raster decoding for ${manifest.sources.length + 1} terrain sources.`);

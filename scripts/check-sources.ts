import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fromArrayBuffer } from "geotiff";
import { parseManifest, parseSnowManifest } from "../src/data/manifest.ts";
import type { RasterSourceDefinition } from "../src/data/protocols.ts";
import { createRasterAdapter } from "../src/data/geotiff-adapter.ts";
import { createSourceClientFactory } from "../src/data/source-clients.ts";

const ORIGIN = "https://openscitemp.github.io";
const manifest = parseManifest(JSON.parse(await readFile(
  new URL("../manifests/terrain.json", import.meta.url),
  "utf8",
)));
const snowManifest = parseSnowManifest(JSON.parse(await readFile(
  new URL("../manifests/snow.json", import.meta.url),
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

async function probeClimate(variable: string): Promise<void> {
  const url = new URL(`${snowManifest.source.serviceUrl}/exportImage`);
  url.searchParams.set("bbox", "-1,-1,1,1");
  url.searchParams.set("bboxSR", "4326");
  url.searchParams.set("imageSR", "4326");
  url.searchParams.set("adjustAspectRatio", "false");
  url.searchParams.set("size", "2,2");
  url.searchParams.set("format", "tiff");
  url.searchParams.set("pixelType", "F32");
  url.searchParams.set("mosaicRule", JSON.stringify({
    mosaicMethod: "esriMosaicCenter",
    multidimensionalDefinition: [{
      variableName: variable, dimensionName: "month", values: [1], isSlice: true,
    }],
    mosaicOperation: "MT_FIRST",
  }));
  url.searchParams.set("f", "image");
  const response = await corsFetch(url);
  const tiff = await fromArrayBuffer(await response.arrayBuffer());
  const image = await tiff.getImage();
  const values = await image.readRasters({ samples: [0], interleave: true });
  assert.ok(Array.from(values).every(Number.isFinite), `${variable} returned invalid climate values.`);
}

await Promise.all([
  ...[manifest.overview, ...manifest.sources].map(probe),
  probeClimate(snowManifest.source.temperatureVariable),
  probeClimate(snowManifest.source.precipitationVariable),
]);
console.log(`Verified browser access and raster decoding for ${manifest.sources.length + 1} terrain sources and `
  + `${snowManifest.source.name}.`);

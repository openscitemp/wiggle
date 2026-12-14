import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "vitest";
import { parseManifest } from "../src/data/manifest.ts";
import type {
  DataSourceClient, DataSourceDefinition, GeoTiffAdapterDefinition, RasterAdapter, RasterAsset, TerrainManifest,
} from "../src/data/protocols.ts";
import { createSourceClientFactory } from "../src/data/source-clients.ts";
import { TerrainDataset, type TerrainDependencies } from "../src/data/terrain-dataset.ts";

const productionManifest: unknown = JSON.parse(await readFile(
  new URL("../manifests/terrain.json", import.meta.url),
  "utf8",
));

function manifestWithSources(count: number): TerrainManifest {
  return {
    overview: {
      name: "Test overview",
      citationUrl: "https://example.test/overview",
      surface: "Land and seafloor",
      arcSeconds: 600,
      probe: [0, 0],
      horizontalCrs: "EPSG:4326",
      verticalDatum: "EGM2008",
      units: "m",
      resolutionArcMinutes: 180,
      width: 2,
      height: 1,
      client: { type: "url", bounds: [-180, -90, 180, 90], url: "overview.tif" },
      adapter: { type: "geotiff" },
    },
    sources: Array.from({ length: count }, (_, index) => ({
      name: `Detail ${index + 1}`,
      citationUrl: `https://example.test/${index + 1}`,
      arcSeconds: 1,
      probe: [0, 0] as [number, number],
      client: { type: "url" as const, bounds: [-180, -90, 180, 90] as const, url: `detail-${index + 1}.tif` },
      adapter: { type: "geotiff" as const },
    })),
  };
}

function fakeDependencies(manifest: TerrainManifest, valueAtSource: number): TerrainDependencies {
  const asset = (definition: DataSourceDefinition): RasterAsset => definition.type === "url"
    ? { bounds: definition.bounds, href: new URL(definition.url, "https://example.test/manifests/terrain.json").href }
    : { bounds: [-180, -90, 180, 90], href: "https://example.test/unexpected.tif" };
  const sourceClientFactory = (definition: DataSourceDefinition): DataSourceClient => ({
    assetsFor: () => Promise.resolve([asset(definition)]),
  });
  const adapterFactory = (_definition: GeoTiffAdapterDefinition): RasterAdapter => ({
    loadGrid: () => Promise.resolve(Float32Array.of(-100, 100)),
    samplerFor: raster => Promise.resolve(() => raster.href.endsWith(`detail-${valueAtSource}.tif`)
      ? valueAtSource : Number.NaN),
  });
  return {
    sourceClientFactory,
    adapterFactory,
    fetcher: () => Promise.resolve(new Response(JSON.stringify(manifest), {
      status: 200,
      headers: { "content-type": "application/json" },
    })),
  };
}

void test("the public terrain manifest is a valid global catalogue", () => {
  const manifest = parseManifest(productionManifest);
  const sources = [manifest.overview, ...manifest.sources];
  assert.equal(manifest.overview.width * manifest.overview.resolutionArcMinutes, 360 * 60);
  assert.equal(manifest.overview.height * manifest.overview.resolutionArcMinutes, 180 * 60);
  assert.ok(manifest.sources.some(source => source.name === "Copernicus GLO-30"));
  assert.ok(manifest.sources.every(source => source.client.type !== "s3" || source.client.endpoint.startsWith("https://")));
  assert.ok(sources.every(source => source.citationUrl.startsWith("https://doi.org/10.")),
    "every terrain item cites its canonical research paper by DOI");
});

void test("an S3 client discovers exact public tiles on demand and reuses the lookup", async () => {
  let requests = 0;
  const factory = createSourceClientFactory(request => {
    requests++;
    const prefix = new URL(request instanceof Request ? request.url : request).searchParams.get("prefix");
    return Promise.resolve(new Response(`<ListBucketResult><Contents><Key>${prefix}</Key></Contents></ListBucketResult>`));
  });
  const client = factory({
    type: "s3",
    endpoint: "https://example.test/raster/",
    key: "COP30/Copernicus_DSM_10_{lat}_00_{lon}_00_DEM.tif",
    tileSizeDegrees: 1,
    tileLatitude: "south",
  }, new URL("https://example.test/manifests/terrain.json"));
  const query = [Float64Array.of(-122.4), Float64Array.of(37.8)] as const;
  const first = await client.assetsFor(...query);
  const second = await client.assetsFor(...query);
  assert.equal(first[0]?.href, "https://example.test/raster/COP30/Copernicus_DSM_10_N37_00_W123_00_DEM.tif");
  assert.deepEqual(second, first);
  assert.equal(requests, 1);
});

void test("the standard sample protocol preserves provenance beyond 255 sources", async () => {
  const manifest = manifestWithSources(300);
  const terrain = await TerrainDataset.load(
    new URL("https://example.test/manifests/terrain.json"),
    fakeDependencies(manifest, 300),
  );
  const frame = await terrain.sample({
    longitudes: Float64Array.of(0),
    latitudes: Float64Array.of(0),
    spacingArcSeconds: 1,
  });
  assert.ok(frame.provenance instanceof Uint16Array);
  assert.equal(frame.provenance[0], 300);
  assert.equal(frame.values[0], 300);
});

void test("invalid sampling grids are rejected at the data-layer boundary", async () => {
  const manifest = manifestWithSources(0);
  const terrain = await TerrainDataset.load(
    new URL("https://example.test/manifests/terrain.json"),
    fakeDependencies(manifest, 0),
  );
  await assert.rejects(terrain.sample({
    longitudes: Float64Array.of(1, 0),
    latitudes: Float64Array.of(0),
    spacingArcSeconds: 1,
  }), /Longitudes must increase/u);
});

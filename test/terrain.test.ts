import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "vitest";
import { createRasterAdapterFactory } from "../src/data/geotiff-adapter.ts";
import { parseManifest } from "../src/data/manifest.ts";
import type {
  DataAdapterDefinition, DataSourceDefinition, RasterAdapter, RasterAsset, RasterSourceClient, SpatialAssetQuery,
  TerrainManifest,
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
  const asset = (definition: DataSourceDefinition): RasterAsset => {
    if (definition.type !== "url" || typeof definition.url !== "string") {
      return { bounds: [-180, -90, 180, 90], href: "https://example.test/unexpected.tif" };
    }
    return {
      bounds: [-180, -90, 180, 90],
      href: new URL(definition.url, "https://example.test/manifests/terrain.json").href,
    };
  };
  const sourceClientFactory = (definition: DataSourceDefinition): RasterSourceClient => ({
    assetsFor: () => Promise.resolve([asset(definition)]),
  });
  const adapterFactory = (_definition: DataAdapterDefinition): RasterAdapter => ({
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
  assert.ok(manifest.sources.every(source => source.client.type !== "s3"
    || (typeof source.client.endpoint === "string" && source.client.endpoint.startsWith("https://"))));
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
  const query: SpatialAssetQuery = { bounds: [-122.4, 37.8, -122.4, 37.8] };
  const first = await client.assetsFor(query);
  const second = await client.assetsFor(query);
  assert.equal(first[0]?.href, "https://example.test/raster/COP30/Copernicus_DSM_10_N37_00_W123_00_DEM.tif");
  assert.deepEqual(second, first);
  assert.equal(requests, 1);
});

void test("registered drivers validate their own configuration", () => {
  const baseUrl = new URL("https://example.test/manifests/terrain.json");
  assert.throws(
    () => createSourceClientFactory()({ type: "url", url: "terrain.tif" }, baseUrl),
    /url\.bounds must contain four finite coordinates/u,
  );
  assert.throws(
    () => createRasterAdapterFactory()({ type: "geotiff", wholeFile: "yes" }),
    /geotiff\.wholeFile must be a boolean/u,
  );
});

void test("new source clients and raster adapters register without changing the manifest parser", async () => {
  const manifest = manifestWithSources(1);
  manifest.overview.client = { type: "fixture-catalog", asset: "overview" };
  manifest.overview.adapter = { type: "fixture-raster" };
  const detail = manifest.sources[0];
  assert.ok(detail);
  detail.client = { type: "fixture-catalog", asset: "detail" };
  detail.adapter = { type: "fixture-raster" };
  const requests: unknown[] = [];
  const sourceClientFactory = createSourceClientFactory(fetch, [{
    type: "fixture-catalog",
    create: definition => {
      const asset = definition.asset;
      if (typeof asset !== "string") throw new Error("fixture-catalog.asset must be a string.");
      return {
        assetsFor: query => {
          requests.push(query);
          return Promise.resolve([{
            bounds: [-180, -90, 180, 90],
            href: `https://example.test/${asset}.bin`,
          }]);
        },
      };
    },
  }]);
  const adapterFactory = createRasterAdapterFactory([{
    type: "fixture-raster",
    create: () => ({
      loadGrid: () => Promise.resolve(Float32Array.of(-100, 100)),
      samplerFor: asset => Promise.resolve(() => asset.href.endsWith("/detail.bin") ? 42 : Number.NaN),
    }),
  }]);
  const terrain = await TerrainDataset.load(new URL("https://example.test/manifests/terrain.json"), {
    sourceClientFactory,
    adapterFactory,
    fetcher: () => Promise.resolve(new Response(JSON.stringify(manifest))),
  });
  const frame = await terrain.sample({
    longitudes: Float64Array.of(0),
    latitudes: Float64Array.of(0),
    spacingArcSeconds: 1,
  });
  assert.equal(frame.values[0], 42);
  assert.deepEqual(requests, [
    { bounds: [-180, -90, 180, 90] },
    { bounds: [0, 0, 0, 0] },
  ]);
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

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { writeArrayBuffer } from "geotiff";
import { test } from "vitest";
import { createRasterAdapterFactory } from "../src/data/geotiff-adapter.ts";
import { parseManifest } from "../src/data/manifest.ts";
import { splitBoundsAtAntimeridian, WORLD } from "../src/domain/geo.ts";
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

void test("terrain overview validation shares point and area pixel-edge extents", async () => {
  for (const mode of [1, 2]) {
    const bytes = writeArrayBuffer(Float32Array.of(-1000, 1000, -100, 100), {
      width: 2, height: 2, GTRasterTypeGeoKey: mode, GeographicTypeGeoKey: 4326,
      ModelPixelScale: [180, 90, 0], ModelTiepoint: [0, 0, 0, mode === 1 ? -180 : -90, mode === 1 ? 90 : 45, 0],
    });
    const adapter = createRasterAdapterFactory(() => Promise.resolve(new Response(bytes)))({ type: "geotiff", wholeFile: true });
    const asset = { href: "https://example.test/overview.tif" };
    assert.deepEqual([...(await adapter.loadGrid(asset, { bounds: WORLD, width: 2, height: 2 }))], [-1000, 1000, -100, 100]);
    assert.equal((await adapter.sampleGrid!(asset, Float64Array.of(-90), Float64Array.of(45)))[0], -1000);
  }
});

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
      client: { type: "url", url: "overview.tif" },
      adapter: { type: "geotiff" },
    },
    sources: Array.from({ length: count }, (_, index) => ({
      name: `Detail ${index + 1}`,
      citationUrl: `https://example.test/${index + 1}`,
      arcSeconds: 1,
      probe: [0, 0] as [number, number],
      client: { type: "url" as const, url: `detail-${index + 1}.tif` },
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
    firstAssetFor: () => Promise.resolve(asset(definition)),
  });
  const adapterFactory = (_definition: DataAdapterDefinition): RasterAdapter => ({
    covers: () => Promise.resolve(true),
    loadGrid: () => Promise.resolve(Float32Array.of(-100, 100)),
    samplerFor: raster => Promise.resolve(() => raster.href.endsWith(`detail-${valueAtSource}.tif`)
      ? valueAtSource : Number.NaN),
  });
  return {
    clock: Date.now,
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
  const detailResolutions = manifest.sources.map(source => source.arcSeconds);
  assert.equal(manifest.overview.width * manifest.overview.resolutionArcMinutes, 360 * 60);
  assert.equal(manifest.overview.height * manifest.overview.resolutionArcMinutes, 180 * 60);
  assert.ok(manifest.sources.some(source => source.name === "Copernicus GLO-30"));
  assert.deepEqual(detailResolutions, detailResolutions.toSorted((first, second) => first - second));
  assert.ok(detailResolutions.every(resolution => resolution < manifest.overview.arcSeconds));
  assert.ok(sources.every(source => source.client.bounds === undefined),
    "dataset references must not contain project coverage bounds");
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

void test("a STAC client resolves the current viewport to public mirrored assets", async () => {
  let requested: URL | undefined;
  const fetcher: typeof fetch = function (this: unknown, request) {
    assert.equal(this, undefined);
    requested = new URL(request instanceof Request ? request.url : request);
    return Promise.resolve(new Response(JSON.stringify({
      type: "FeatureCollection",
      numberMatched: 1,
      features: [{
        id: "Copernicus_DSM_COG_10_N46_00_E008_00_DEM",
        bbox: [7.999, 46, 9, 47],
        assets: { data: { href: "s3://upstream/tile.tif" } },
      }],
    })));
  };
  const factory = createSourceClientFactory(fetcher);
  const client = factory({
    type: "stac",
    endpoint: "https://catalog.example.test/v1/",
    collection: "global-dem",
    asset: "data",
    assetIdRemove: "_COG",
    assetTemplate: "https://mirror.example.test/{id}.tif",
  }, new URL("https://example.test/manifests/terrain.json"));
  const asset = await client.firstAssetFor({ bounds: [8, 46.5, 8, 46.5] });
  assert.equal(requested?.searchParams.get("collections"), "global-dem");
  assert.equal(requested?.searchParams.get("bbox"), "8,46.5,8.000000001,46.500000001");
  assert.equal(asset?.href,
    "https://mirror.example.test/Copernicus_DSM_10_N46_00_E008_00_DEM.tif");
  assert.deepEqual(asset?.bounds, [7.999, 46, 9, 47]);
});

void test("registered drivers validate their own configuration", () => {
  const baseUrl = new URL("https://example.test/manifests/terrain.json");
  assert.throws(
    () => createSourceClientFactory()({ type: "url" }, baseUrl),
    /url\.url must be a non-empty string/u,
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
        firstAssetFor: query => {
          requests.push(query);
          return Promise.resolve({ bounds: [-180, -90, 180, 90], href: `https://example.test/${asset}.bin` });
        },
      };
    },
  }]);
  const adapterFactory = createRasterAdapterFactory(fetch, [{
    type: "fixture-raster",
    create: () => ({
      covers: () => Promise.resolve(true),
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

void test("the injected transport reaches raster adapters", async () => {
  const manifest = manifestWithSources(0);
  const raster = writeArrayBuffer(Float32Array.of(-100, 100), {
    width: 2,
    height: 1,
    GTRasterTypeGeoKey: 1,
    GeographicTypeGeoKey: 4326,
    ModelPixelScale: [180, 180, 0],
    ModelTiepoint: [0, 0, 0, -180, 90, 0],
  });
  const requests: string[] = [];
  const ranges: string[] = [];
  const fetcher: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push(url.href);
    if (url.pathname.endsWith(".json")) return Promise.resolve(new Response(JSON.stringify(manifest)));
    const range = new Headers(init?.headers).get("range");
    assert.ok(range);
    ranges.push(range);
    const match = /^bytes=(\d+)-(\d+)$/u.exec(range);
    assert.ok(match);
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), raster.byteLength - 1);
    return Promise.resolve(new Response(raster.slice(start, end + 1), {
      status: 206,
      headers: { "content-range": `bytes ${start}-${end}/${raster.byteLength}` },
    }));
  };
  const progress: number[] = [];
  const terrain = await TerrainDataset.load(
    new URL("https://example.test/manifests/terrain.json"),
    { fetcher },
    percentage => progress.push(percentage),
  );
  assert.deepEqual(Array.from(terrain.heights), [-100, 100]);
  assert.deepEqual(progress, [33, 67, 100]);
  assert.equal(requests[0], "https://example.test/manifests/terrain.json");
  assert.ok(requests.slice(1).every(url => url === "https://example.test/manifests/overview.tif"));
  assert.ok(ranges.length > 0);
});

void test("terrain matching refuses detail finer than enabled data can provide", async () => {
  const manifest = manifestWithSources(1);
  const terrain = await TerrainDataset.load(
    new URL("https://example.test/manifests/terrain.json"),
    fakeDependencies(manifest, 1),
  );
  assert.deepEqual(await terrain.match({ bounds: [0, 0, 0, 0], spacingArcSeconds: 1 }), {
    resolutionArcSeconds: 1,
    sourceIndex: 1,
  });
  assert.equal(await terrain.match({ bounds: [0, 0, 0, 0], spacingArcSeconds: 0.5 }), null);
  await terrain.setSourceEnabled(1, false);
  assert.equal(await terrain.match({ bounds: [0, 0, 0, 0], spacingArcSeconds: 1 }), null);
  await assert.rejects(terrain.sample({
    longitudes: Float64Array.of(0),
    latitudes: Float64Array.of(0),
    spacingArcSeconds: 0.5,
  }), /No enabled terrain dataset can provide/u);
});

void test("failed sources back off while enabled fallback data remains usable", async () => {
  const manifest = manifestWithSources(2);
  let now = 0;
  let failedAttempts = 0;
  const sourceClientFactory = (definition: DataSourceDefinition): RasterSourceClient => {
    const href = typeof definition.url === "string" ? definition.url : "unknown.tif";
    const asset: RasterAsset = { bounds: [-180, -90, 180, 90], href };
    const load = (): Promise<readonly RasterAsset[]> => {
      if (href === "detail-1.tif") {
        failedAttempts++;
        return Promise.reject(new Error("temporarily unavailable"));
      }
      return Promise.resolve([asset]);
    };
    return {
      assetsFor: load,
      firstAssetFor: () => load().then(assets => assets[0]),
    };
  };
  const adapterFactory = (): RasterAdapter => ({
    covers: () => Promise.resolve(true),
    loadGrid: () => Promise.resolve(Float32Array.of(-100, 100)),
    samplerFor: () => Promise.resolve(() => 2),
  });
  const terrain = await TerrainDataset.load(new URL("https://example.test/manifests/terrain.json"), {
    clock: () => now,
    sourceClientFactory,
    adapterFactory,
    fetcher: () => Promise.resolve(new Response(JSON.stringify(manifest))),
  });
  const progress: number[] = [];
  assert.equal((await terrain.match(
    { bounds: [0, 0, 0, 0], spacingArcSeconds: 0 },
    undefined,
    percentage => progress.push(percentage),
  ))?.sourceIndex, 2);
  assert.deepEqual(progress, [50, 100]);
  assert.deepEqual((await terrain.sourceStates())[0], {
    sourceIndex: 1,
    enabled: true,
    failures: 1,
    retryAt: 1_000,
  });
  assert.equal((await terrain.match({ bounds: [0, 0, 0, 0], spacingArcSeconds: 0 }))?.sourceIndex, 2);
  assert.equal(failedAttempts, 1);
  now = 1_000;
  assert.equal((await terrain.match({ bounds: [0, 0, 0, 0], spacingArcSeconds: 0 }))?.sourceIndex, 2);
  assert.equal(failedAttempts, 2);
  await terrain.setSourceEnabled(1, false);
  assert.equal((await terrain.sourceStates())[0]?.enabled, false);
});

void test("the standard sample protocol preserves provenance beyond 1,000 sources", async () => {
  const manifest = manifestWithSources(1_001);
  const terrain = await TerrainDataset.load(
    new URL("https://example.test/manifests/terrain.json"),
    fakeDependencies(manifest, 1_001),
  );
  const frame = await terrain.sample({
    longitudes: Float64Array.of(0),
    latitudes: Float64Array.of(0),
    spacingArcSeconds: 1,
  });
  assert.ok(frame.provenance instanceof Uint16Array);
  assert.equal(frame.provenance[0], 1_001);
  assert.equal(frame.values[0], 1_001);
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

void test("a viewport crossing the antimeridian stays split around the current view", () => {
  assert.deepEqual(splitBoundsAtAntimeridian(170, -10, -175, 20), [
    [170, -10, 180, 20],
    [-180, -10, -175, 20],
  ]);
});

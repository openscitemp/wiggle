import assert from "node:assert/strict";
import { test } from "vitest";
import { loadSnowObservations } from "../src/data/snow-dataset.ts";
import { snowReading } from "../src/domain/snow.ts";
import { snowCatalog, snowFixture, snowJanuaryAsset, snowJulyAsset, snowManifest } from "./snow-fixture.ts";

void test("daily observations keep dates, north-to-south rows and missing classes distinct", async () => {
  const winter = await snowFixture(Int8Array.of(0, 1, 2, 100, 3, 1, 1, 110));
  const summer = await snowFixture(Uint8Array.of(0, 1, 1, 100, 3, 1, 2, 110));
  const revisedJulyAsset = snowJulyAsset.replace("v1r0", "v1r1");
  let januaryRequests = 0;
  let julyRequests = 0;
  const dataset = await loadSnowObservations(
    new URL("https://example.test/manifests/snow-observations.json"),
    input => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      if (path === "/manifests/snow-observations.json") return Promise.resolve(Response.json(snowManifest));
      if (path === "/snow/") {
        return Promise.resolve(new Response(`${snowCatalog}<a href="${revisedJulyAsset}">Revised July</a>`));
      }
      if (path.endsWith(snowJanuaryAsset)) {
        januaryRequests++;
        return Promise.resolve(new Response(new Uint8Array(winter)));
      }
      if (path.endsWith(revisedJulyAsset)) {
        julyRequests++;
        return Promise.resolve(julyRequests === 1 ? new Response(null, { status: 503 })
          : new Response(new Uint8Array(summer)));
      }
      throw new Error(`Unexpected request: ${path}`);
    },
  );
  const north = { longitude: 45, latitude: 45 };
  const south = { longitude: 45, latitude: -45 };
  const januaryTime = dataset.times[0]?.key;
  const julyTime = dataset.times[1]?.key;
  assert.equal(januaryTime, "2025-01-15");
  assert.equal(dataset.times[0]?.label, "January 15, 2025");
  assert.equal(julyTime, "2025-07-21");

  const january = await dataset.overview(januaryTime);
  assert.equal(january?.values[2], 1);
  assert.equal(january?.values[6], 0);
  assert.deepEqual(await dataset.at(januaryTime, north), { status: "available", value: 1 });
  assert.deepEqual(await dataset.at(januaryTime, south), { status: "available", value: 0 });
  assert.equal(januaryRequests, 1);
  assert.deepEqual(await dataset.at(januaryTime, { longitude: 180, latitude: -90 }), { status: "outside" });
  assert.equal(snowReading(await dataset.at(januaryTime, { longitude: 135, latitude: 45 })),
    "Land cover undetermined");

  await assert.rejects(dataset.overview(julyTime), /HTTP 503/u);
  await assert.rejects(dataset.overview("2025-10-05"), /outside the available source ranges/u);
  const july = await dataset.overview(julyTime);
  assert.match(july?.assetUrl ?? "", /v1r1/u);
  assert.equal(july?.values[2], 0);
  assert.equal(july?.values[6], 1);
  assert.deepEqual(await dataset.at(julyTime, north), { status: "available", value: 0 });
  assert.deepEqual(await dataset.at(julyTime, south), { status: "available", value: 1 });
  assert.equal(julyRequests, 2);
});

void test("a source series routes each time to its provider without changing the coverage contract", async () => {
  const raster = await snowFixture(Uint8Array.of(1, 2, 1, 2, 1, 2, 1, 2));
  const oldAsset = snowJanuaryAsset.replaceAll("2025", "2024");
  const manifest = {
    sources: [
      { ...snowManifest.sources[0], name: "Unavailable archive", year: 2023, catalogUrl: "../snow-2023/" },
      { ...snowManifest.sources[0], name: "Earlier observation archive", year: 2024, catalogUrl: "../snow-2024/" },
      snowManifest.sources[0],
    ],
  };
  const dataset = await loadSnowObservations(
    new URL("https://example.test/manifests/snow-observations.json"),
    input => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      if (path === "/manifests/snow-observations.json") return Promise.resolve(Response.json(manifest));
      if (path === "/snow-2023/") return Promise.resolve(new Response(null, { status: 503 }));
      if (path === "/snow-2024/") return Promise.resolve(new Response(`<a href="${oldAsset}">Old</a>`));
      if (path === "/snow/") return Promise.resolve(new Response(snowCatalog));
      if (path.endsWith(oldAsset) || path.endsWith(snowJanuaryAsset)) {
        return Promise.resolve(new Response(new Uint8Array(raster)));
      }
      throw new Error(`Unexpected request: ${path}`);
    },
  );

  assert.equal(dataset.times[0]?.key, "2024-01-15");
  assert.equal(dataset.times.at(-1)?.key, "2025-07-21");
  assert.equal(dataset.times.length, 3);
  assert.deepEqual(dataset.sources.map(source => source.name), ["Earlier observation archive", "Test AutoSnow"]);
  assert.equal((await dataset.overview("2024-01-15"))?.source.name, "Earlier observation archive");
  assert.equal((await dataset.overview("2025-01-15"))?.source.name, "Test AutoSnow");
});

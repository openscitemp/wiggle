import assert from "node:assert/strict";
import { test } from "vitest";
import { AutoSnowDataset } from "../src/data/snow-dataset.ts";
import { LAND_SNOW, snowObservationDate, snowReading } from "../src/domain/snow.ts";
import { snowCatalog, snowFixture, snowJanuaryAsset, snowJulyAsset, snowManifest } from "./snow-fixture.ts";

void test("daily observations keep dates, north-to-south rows and missing classes distinct", async () => {
  const winter = await snowFixture(Uint8Array.of(0, 1, LAND_SNOW, 100, 3, 1, 1, 110));
  const summer = await snowFixture(Uint8Array.of(0, 1, 1, 100, 3, 1, LAND_SNOW, 110));
  let januaryRequests = 0;
  let julyRequests = 0;
  const dataset = await AutoSnowDataset.load(new URL("https://example.test/manifests/snow.json"), input => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    if (path === "/manifests/snow.json") return Promise.resolve(Response.json(snowManifest));
    if (path === "/snow/") return Promise.resolve(new Response(snowCatalog));
    if (path.endsWith(snowJanuaryAsset)) {
      januaryRequests++;
      return Promise.resolve(new Response(new Uint8Array(winter)));
    }
    if (path.endsWith(snowJulyAsset)) {
      julyRequests++;
      return Promise.resolve(julyRequests === 1 ? new Response(null, { status: 503 })
        : new Response(new Uint8Array(summer)));
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  const north = { longitude: 45, latitude: 45 };
  const south = { longitude: 45, latitude: -45 };

  const january = await dataset.overview(15);
  assert.equal(january?.values[2], LAND_SNOW);
  assert.equal(january?.values[6], 1);
  assert.equal(await dataset.at(15, north), LAND_SNOW);
  assert.equal(await dataset.at(15, south), 1);
  assert.equal(januaryRequests, 1);
  assert.equal(await dataset.at(15, { longitude: 180, latitude: -90 }), 3);
  assert.equal(snowReading(await dataset.at(15, { longitude: 135, latitude: 45 })), "Land cover undetermined");

  await assert.rejects(dataset.overview(202), /HTTP 503/u);
  assert.equal(await dataset.overview(278), null);
  const july = await dataset.overview(202);
  assert.equal(july?.values[2], 1);
  assert.equal(july?.values[6], LAND_SNOW);
  assert.equal(await dataset.at(202, north), 1);
  assert.equal(await dataset.at(202, south), LAND_SNOW);
  assert.equal(julyRequests, 2);
  assert.equal(snowObservationDate(2025, 202).toISOString().slice(0, 10), "2025-07-21");
});
